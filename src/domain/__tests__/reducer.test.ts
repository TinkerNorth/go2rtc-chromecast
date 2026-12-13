import { describe, expect, test } from 'vitest';
import { DEFAULT_STREAM_MODES, type PlayRequest } from '../protocol';
import { reduceReceiver } from '../reducer';
import { buildStatusMessage, createInitialState } from '../state';

/**
 * Create a baseline PlayRequest fixture with optional overrides.
 * @param overrides - Partial PlayRequest fields.
 * @returns Frozen PlayRequest.
 */
function createPlayRequest(overrides: Partial<PlayRequest> = {}): PlayRequest {
    return Object.freeze({
        autoCloseSec: 0,
        media: 'video,audio',
        modes: DEFAULT_STREAM_MODES,
        muted: false,
        ringId: 'ring-1',
        showStats: false,
        snapshotUrl: 'https://cam.example.com/snap.jpg',
        subtitle: 'Person detected',
        title: 'Front Door',
        wsUrl: 'wss://go2rtc.example.com/api/ws?src=front',
        ...overrides
    });
}

describe('reduceReceiver', () => {
    test('creates initial idle state and builds STATUS messages', () => {
        const initial = createInitialState();

        expect(initial.phase).toBe('idle');
        expect(buildStatusMessage(initial, '1.2.3')).toStrictEqual({
            activeMode: null,
            codec: null,
            latencyMs: null,
            phase: 'idle',
            ringId: null,
            title: '',
            type: 'STATUS',
            version: '1.2.3'
        });
    });

    test('transitions to connecting on live PlayRequested and arms watchdog + auto-close', () => {
        const request = createPlayRequest({
            autoCloseSec: 30,
            muted: true,
            showStats: true
        });
        const next = reduceReceiver(
            createInitialState(),
            { command: request, type: 'PlayRequested' },
            1_000
        );

        expect(next.state.phase).toBe('connecting');
        expect(next.state.loadGeneration).toBe(1);
        expect(next.state.statsVisible).toBe(true);
        expect(next.state.session?.activeMode).toBe('mse');
        expect(next.state.session?.autoCloseRemainingSec).toBe(30);
        expect(next.effects).toStrictEqual([
            { type: 'StopStream' },
            { type: 'ClearWatchdog' },
            { type: 'StopAutoClose' },
            {
                generation: 1,
                media: 'video,audio',
                mode: 'mse',
                muted: true,
                snapshotUrl: 'https://cam.example.com/snap.jpg',
                type: 'StartStream',
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=front'
            },
            { generation: 1, type: 'ArmWatchdog' },
            { seconds: 30, type: 'StartAutoClose' },
            { type: 'BroadcastStatus' }
        ]);
    });

    test('starts directly in snapshot phase without arming watchdog when first mode is snapshot', () => {
        const request = createPlayRequest({
            modes: ['snapshot'],
            wsUrl: null
        });
        const next = reduceReceiver(
            createInitialState(),
            { command: request, type: 'PlayRequested' },
            1_000
        );

        expect(next.state.phase).toBe('snapshot');
        expect(
            next.effects.some((effect) => effect.type === 'ArmWatchdog')
        ).toBe(false);
        expect(
            next.effects.some((effect) => effect.type === 'StartAutoClose')
        ).toBe(false);

        const liveSnapshot = reduceReceiver(
            next.state,
            { generation: 1, mode: 'snapshot', type: 'StreamLive' },
            1_100
        );

        expect(liveSnapshot.state.phase).toBe('snapshot');
        expect(liveSnapshot.state.session?.liveFrameVisible).toBe(false);
        expect(liveSnapshot.effects).toStrictEqual([{ type: 'ClearWatchdog' }]);
    });

    test('transitions connecting -> live, updates telemetry, and ignores stale generations', () => {
        const started = reduceReceiver(
            createInitialState(),
            { command: createPlayRequest(), type: 'PlayRequested' },
            1_000
        );

        const staleLive = reduceReceiver(
            started.state,
            { generation: 99, mode: 'mse', type: 'StreamLive' },
            1_100
        );

        expect(staleLive.state).toBe(started.state);
        expect(staleLive.effects).toStrictEqual([]);

        const live = reduceReceiver(
            started.state,
            { generation: 1, mode: 'mse', type: 'StreamLive' },
            1_200
        );

        expect(live.state.phase).toBe('live');
        expect(live.state.session?.liveFrameVisible).toBe(true);
        expect(live.effects).toStrictEqual([
            { type: 'ClearWatchdog' },
            { type: 'BroadcastStatus' }
        ]);

        // Duplicate StreamLive should not re-broadcast STATUS
        const duplicateLive = reduceReceiver(
            live.state,
            { generation: 1, mode: 'mse', type: 'StreamLive' },
            1_300
        );

        expect(duplicateLive.effects).toStrictEqual([
            { type: 'ClearWatchdog' }
        ]);

        const withCodec = reduceReceiver(
            live.state,
            {
                generation: 1,
                telemetry: { codec: 'avc1.640029', latencyMs: 120 },
                type: 'TelemetryUpdated'
            },
            1_400
        );
        const withSize = reduceReceiver(
            withCodec.state,
            {
                generation: 1,
                telemetry: { bufferSec: 0.45, height: 1080, width: 1920 },
                type: 'TelemetryUpdated'
            },
            1_500
        );

        expect(withSize.state.telemetry).toStrictEqual({
            bufferSec: 0.45,
            codec: 'avc1.640029',
            height: 1080,
            latencyMs: 120,
            width: 1920
        });
        expect(buildStatusMessage(withSize.state, '2.0.0')).toStrictEqual({
            activeMode: 'mse',
            codec: 'avc1.640029',
            latencyMs: 120,
            phase: 'live',
            ringId: 'ring-1',
            title: 'Front Door',
            type: 'STATUS',
            version: '2.0.0'
        });

        const staleTelemetry = reduceReceiver(
            withSize.state,
            {
                generation: 2,
                telemetry: { codec: 'other' },
                type: 'TelemetryUpdated'
            },
            1_600
        );

        expect(staleTelemetry.state).toBe(withSize.state);
    });

    test('falls back surgically across mse -> mjpeg -> snapshot -> error on failure or watchdog', () => {
        const started = reduceReceiver(
            createInitialState(),
            { command: createPlayRequest(), type: 'PlayRequested' },
            1_000
        );

        // Stale failure ignored
        const staleFail = reduceReceiver(
            started.state,
            { generation: 0, reason: 'old', type: 'StreamFailed' },
            1_100
        );

        expect(staleFail.state).toBe(started.state);

        // Watchdog timeout advances mse -> mjpeg
        const toMjpeg = reduceReceiver(
            started.state,
            { generation: 1, type: 'WatchdogTimeout' },
            9_000
        );

        expect(toMjpeg.state.phase).toBe('reconnecting');
        expect(toMjpeg.state.session?.activeMode).toBe('mjpeg');
        expect(toMjpeg.state.session?.reconnectCount).toBe(1);
        expect(toMjpeg.effects.some((e) => e.type === 'ArmWatchdog')).toBe(
            true
        );

        // StreamFailed advances mjpeg -> snapshot (no watchdog armed)
        const toSnapshot = reduceReceiver(
            toMjpeg.state,
            { generation: 1, reason: 'MJPEG closed', type: 'StreamFailed' },
            10_000
        );

        expect(toSnapshot.state.phase).toBe('snapshot');
        expect(toSnapshot.state.session?.activeMode).toBe('snapshot');
        expect(toSnapshot.state.session?.reconnectCount).toBe(2);
        expect(toSnapshot.effects.some((e) => e.type === 'ArmWatchdog')).toBe(
            false
        );

        // Exhausted fallback enters error phase
        const toError = reduceReceiver(
            toSnapshot.state,
            {
                generation: 1,
                reason: 'Snapshot image failed to load',
                type: 'StreamFailed'
            },
            11_000
        );

        expect(toError.state.phase).toBe('error');
        expect(toError.state.errorMessage).toBe(
            'Snapshot image failed to load'
        );
        expect(toError.effects).toStrictEqual([
            { type: 'StopStream' },
            { type: 'ClearWatchdog' },
            { type: 'BroadcastStatus' },
            { type: 'ScheduleErrorDismiss' }
        ]);

        const dismissed = reduceReceiver(
            toError.state,
            { type: 'ErrorDismissed' },
            17_000
        );

        expect(dismissed.state.errorMessage).toBeNull();
    });

    test('handles SetMutedRequested, ToggleStatsRequested, PingRequested, and ClockUpdated', () => {
        const idleMuted = reduceReceiver(
            createInitialState(),
            { muted: true, type: 'SetMutedRequested' },
            1_000
        );

        expect(idleMuted.effects).toStrictEqual([]);

        const started = reduceReceiver(
            createInitialState(),
            { command: createPlayRequest(), type: 'PlayRequested' },
            1_000
        );
        const muted = reduceReceiver(
            started.state,
            { muted: true, type: 'SetMutedRequested' },
            1_100
        );

        expect(muted.state.session?.muted).toBe(true);
        expect(muted.effects).toStrictEqual([
            { muted: true, type: 'ApplyMuted' }
        ]);

        const toggledOn = reduceReceiver(
            muted.state,
            { enabled: undefined, type: 'ToggleStatsRequested' },
            1_200
        );

        expect(toggledOn.state.statsVisible).toBe(true);

        const forcedOff = reduceReceiver(
            toggledOn.state,
            { enabled: false, type: 'ToggleStatsRequested' },
            1_300
        );

        expect(forcedOff.state.statsVisible).toBe(false);

        const ping = reduceReceiver(
            forcedOff.state,
            { type: 'PingRequested' },
            1_400
        );

        expect(ping.effects).toStrictEqual([{ type: 'BroadcastStatus' }]);

        const clock = reduceReceiver(
            ping.state,
            { clockText: '14:30', type: 'ClockUpdated' },
            1_500
        );

        expect(clock.state.ambientClock).toBe('14:30');
    });

    test('handles AutoCloseTick countdown, StopRequested, and ShutdownRequested', () => {
        const idleTick = reduceReceiver(
            createInitialState(),
            { type: 'AutoCloseTick' },
            1_000
        );

        expect(idleTick.state.phase).toBe('idle');

        const started = reduceReceiver(
            createInitialState(),
            {
                command: createPlayRequest({ autoCloseSec: 2 }),
                type: 'PlayRequested'
            },
            1_000
        );
        const tick1 = reduceReceiver(
            started.state,
            { type: 'AutoCloseTick' },
            2_000
        );

        expect(tick1.state.session?.autoCloseRemainingSec).toBe(1);
        expect(tick1.effects).toStrictEqual([]);

        const tick2 = reduceReceiver(
            tick1.state,
            { type: 'AutoCloseTick' },
            3_000
        );

        expect(tick2.state.phase).toBe('idle');
        expect(tick2.state.session).toBeNull();
        expect(tick2.effects).toStrictEqual([
            { type: 'StopStream' },
            { type: 'ClearWatchdog' },
            { type: 'StopAutoClose' },
            { type: 'BroadcastStatus' },
            { type: 'StopApplication' }
        ]);

        const stopKeepOpen = reduceReceiver(
            started.state,
            { closeReceiver: false, type: 'StopRequested' },
            4_000
        );

        expect(stopKeepOpen.state.phase).toBe('idle');
        expect(
            stopKeepOpen.effects.some((e) => e.type === 'StopApplication')
        ).toBe(false);

        const stopAndClose = reduceReceiver(
            started.state,
            { closeReceiver: true, type: 'StopRequested' },
            5_000
        );

        expect(
            stopAndClose.effects.some((e) => e.type === 'StopApplication')
        ).toBe(true);

        const shutdown = reduceReceiver(
            started.state,
            { type: 'ShutdownRequested' },
            6_000
        );

        expect(shutdown.state.phase).toBe('idle');
        expect(shutdown.effects).toStrictEqual([
            { type: 'StopStream' },
            { type: 'ClearWatchdog' },
            { type: 'StopAutoClose' }
        ]);
    });
});
