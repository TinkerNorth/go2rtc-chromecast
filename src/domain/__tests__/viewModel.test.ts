import { describe, expect, test } from 'vitest';
import {
    DEFAULT_STREAM_MODES,
    type PlayRequest,
    type StreamMode
} from '../protocol';
import { reduceReceiver } from '../reducer';
import { createInitialState } from '../state';
import {
    deriveViewModel,
    formatAmbientClock,
    formatCountdownLabel,
    formatStatsText
} from '../viewModel';

/**
 * Create a baseline PlayRequest fixture.
 * @param overrides - Partial PlayRequest overrides.
 * @returns Frozen PlayRequest.
 */
function makeRequest(overrides: Partial<PlayRequest> = {}): PlayRequest {
    return Object.freeze({
        autoCloseSec: 75,
        media: 'video,audio',
        modes: DEFAULT_STREAM_MODES,
        muted: false,
        ringId: null,
        showStats: true,
        snapshotUrl: 'https://cam.example.com/snap.jpg',
        subtitle: 'Driveway',
        title: 'Gate Camera',
        wsUrl: 'wss://go2rtc.example.com/api/ws?src=gate',
        ...overrides
    });
}

describe('formatting helpers', () => {
    test('formats ambient clock with zero padding', () => {
        expect(formatAmbientClock(new Date(2026, 0, 1, 7, 5))).toBe('07:05');
        expect(formatAmbientClock(new Date(2026, 0, 1, 22, 49))).toBe('22:49');
    });

    test('formats countdown labels for seconds and minutes:seconds', () => {
        expect(formatCountdownLabel(-3)).toBe('0s');
        expect(formatCountdownLabel(45)).toBe('45s');
        expect(formatCountdownLabel(65)).toBe('1:05');
        expect(formatCountdownLabel(120)).toBe('2:00');
    });

    test('formats 6-line stats HUD for idle and every StreamMode', () => {
        expect(formatStatsText(createInitialState(), '1.0.0')).toBe(
            [
                'Mode: --',
                'Codec: --',
                'Resolution: --',
                'Latency / Buffer: -- / --',
                'Reconnects: 0',
                'Version: 1.0.0'
            ].join('\n')
        );

        const modes: readonly [StreamMode, string][] = [
            ['mse', 'MSE'],
            ['webrtc', 'WebRTC'],
            ['webrtc/tcp', 'WebRTC (TCP)'],
            ['mjpeg', 'MJPEG'],
            ['snapshot', 'Snapshot']
        ];

        for (const [mode, expectedLabel] of modes) {
            const started = reduceReceiver(
                createInitialState(),
                {
                    command: makeRequest({ modes: [mode] }),
                    type: 'PlayRequested'
                },
                1_000
            );
            const withTelemetry = reduceReceiver(
                started.state,
                {
                    generation: 1,
                    telemetry: {
                        bufferSec: 0.32,
                        codec: 'avc1.640029',
                        height: 1080,
                        latencyMs: 140,
                        width: 1920
                    },
                    type: 'TelemetryUpdated'
                },
                1_100
            );

            expect(formatStatsText(withTelemetry.state, '2.1.0')).toBe(
                [
                    `Mode: ${expectedLabel}`,
                    'Codec: avc1.640029',
                    'Resolution: 1920x1080',
                    'Latency / Buffer: 140 ms / 0.32 s',
                    'Reconnects: 0',
                    'Version: 2.1.0'
                ].join('\n')
            );
        }
    });
});

describe('deriveViewModel', () => {
    test('projects idle waiting state cleanly', () => {
        const vm = deriveViewModel(createInitialState(), '1.0.0');

        expect(vm).toStrictEqual({
            ambientClock: '',
            bodyClass: 'waiting',
            cameraSubtitle: '',
            cameraTitle: '',
            countdownLabel: '',
            countdownVisible: false,
            errorToast: '',
            errorToastVisible: false,
            hudVisible: false,
            mjpegVisible: false,
            snapshotUrl: null,
            snapshotVisible: false,
            stageVisible: false,
            statsText: '',
            statsVisible: false,
            statusBadgeLabel: '',
            statusBadgeTone: 'idle',
            videoVisible: false,
            waitingVisible: true
        });
    });

    test('projects instant snapshot handoff across connecting, live video, reconnecting, MJPEG, snapshot, and error', () => {
        const connecting = reduceReceiver(
            createInitialState(),
            { command: makeRequest(), type: 'PlayRequested' },
            1_000
        ).state;
        const vmConnecting = deriveViewModel(connecting, '1.0.0');

        expect(vmConnecting.bodyClass).toBe('active');
        expect(vmConnecting.stageVisible).toBe(true);
        expect(vmConnecting.snapshotVisible).toBe(true);
        expect(vmConnecting.videoVisible).toBe(false);
        expect(vmConnecting.statusBadgeLabel).toBe('CONNECTING');
        expect(vmConnecting.countdownLabel).toBe('1:15');
        expect(vmConnecting.statsVisible).toBe(true);
        expect(vmConnecting.statsText).toContain('Mode: MSE');

        const live = reduceReceiver(
            connecting,
            { generation: 1, mode: 'mse', type: 'StreamLive' },
            1_200
        ).state;
        const vmLive = deriveViewModel(live, '1.0.0');

        expect(vmLive.snapshotVisible).toBe(false);
        expect(vmLive.videoVisible).toBe(true);
        expect(vmLive.mjpegVisible).toBe(false);
        expect(vmLive.statusBadgeLabel).toBe('LIVE');

        const reconnectingMjpeg = reduceReceiver(
            live,
            { generation: 1, reason: 'dropped', type: 'StreamFailed' },
            2_000
        ).state;
        const vmReconnecting = deriveViewModel(reconnectingMjpeg, '1.0.0');

        expect(vmReconnecting.statusBadgeLabel).toBe('RECONNECTING');
        expect(vmReconnecting.snapshotVisible).toBe(true);
        expect(vmReconnecting.mjpegVisible).toBe(false);

        const liveMjpeg = reduceReceiver(
            reconnectingMjpeg,
            { generation: 1, mode: 'mjpeg', type: 'StreamLive' },
            2_300
        ).state;
        const vmMjpeg = deriveViewModel(liveMjpeg, '1.0.0');

        expect(vmMjpeg.mjpegVisible).toBe(true);
        expect(vmMjpeg.videoVisible).toBe(false);
        expect(vmMjpeg.snapshotVisible).toBe(false);

        const snapshotFallback = reduceReceiver(
            liveMjpeg,
            { generation: 1, reason: 'mjpeg failed', type: 'StreamFailed' },
            3_000
        ).state;
        const vmSnapshot = deriveViewModel(snapshotFallback, '1.0.0');

        expect(vmSnapshot.statusBadgeLabel).toBe('SNAPSHOT');
        expect(vmSnapshot.snapshotVisible).toBe(true);
        expect(vmSnapshot.videoVisible).toBe(false);

        const failed = reduceReceiver(
            snapshotFallback,
            { generation: 1, reason: 'Camera offline', type: 'StreamFailed' },
            4_000
        ).state;
        const vmError = deriveViewModel(failed, '1.0.0');

        expect(vmError.statusBadgeLabel).toBe('OFFLINE');
        expect(vmError.errorToast).toBe('Camera offline');
        expect(vmError.errorToastVisible).toBe(true);
    });
});
