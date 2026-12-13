// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GO2RTC_CAST_NAMESPACE } from '../../domain/protocol';
import { mountReceiverDom } from '../../test/domHelpers';
import { FakeCastRuntime } from '../../test/fakeCastRuntime';
import { FakeStreamEngine } from '../../test/fakeStreamEngine';
import { createDomRenderer } from '../../ui/renderer';
import {
    AUTO_CLOSE_TICK_MS,
    CLOCK_REFRESH_MS,
    createReceiver,
    ERROR_TOAST_DISMISS_MS,
    STREAM_WATCHDOG_MS
} from '../receiver';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('createReceiver end-to-end integration', () => {
    test('boots ambient clock, handles PLAY -> instant snapshot -> live MSE -> telemetry -> PING -> STOP', () => {
        vi.useFakeTimers();
        mountReceiverDom(document);

        let now = new Date(2026, 4, 15, 9, 30, 0).getTime();
        const castRuntime = new FakeCastRuntime();
        const renderer = createDomRenderer(document);
        const streamEngine = new FakeStreamEngine();
        const receiver = createReceiver({
            castRuntime,
            clientVersion: '1.4.0',
            nowMs: () => now,
            renderer,
            streamEngine
        });

        receiver.start();
        // Idempotent second start()
        receiver.start();

        expect(castRuntime.started).toBe(true);
        expect(castRuntime.customListenerCount()).toBe(1);
        expect(castRuntime.systemSubscriberCount()).toBe(1);
        expect(castRuntime.hasInterceptors()).toBe(true);
        expect(document.querySelector('#waiting-clock')?.textContent).toBe(
            '09:30'
        );

        // Ambient clock ticks periodically
        now = new Date(2026, 4, 15, 9, 31, 0).getTime();
        vi.advanceTimersByTime(CLOCK_REFRESH_MS);
        expect(document.querySelector('#waiting-clock')?.textContent).toBe(
            '09:31'
        );

        // CAF READY re-renders cleanly
        castRuntime.emitReady();

        // Send PLAY with snapshot + wsUrl
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            ringId: 'doorbell-7',
            showStats: false,
            snapshotUrl: 'https://cam.example.com/front.jpg',
            subtitle: 'Doorbell pressed',
            title: 'Front Door',
            type: 'PLAY',
            wsUrl: 'https://go2rtc.example.com/api/ws?src=front_door'
        });

        expect(receiver.getState().phase).toBe('connecting');
        expect(streamEngine.startCalls).toHaveLength(1);
        expect(streamEngine.startCalls[0]?.options).toStrictEqual({
            media: 'video,audio',
            mode: 'mse',
            muted: false,
            snapshotUrl: 'https://cam.example.com/front.jpg',
            wsUrl: 'wss://go2rtc.example.com/api/ws?src=front_door'
        });
        expect(
            document
                .querySelector('#snapshot-layer')
                ?.classList.contains('isVisible')
        ).toBe(true);
        expect(
            document
                .querySelector('#live-video')
                ?.classList.contains('isVisible')
        ).toBe(false);
        expect(document.querySelector('#status-badge')?.textContent).toBe(
            'CONNECTING'
        );
        expect(castRuntime.applicationStates.at(-1)).toBe('Front Door');

        // Engine emits telemetry and goes live -> smooth snapshot-to-live handoff
        streamEngine.emitTelemetry({
            bufferSec: 0.25,
            codec: 'avc1.640029, mp4a.40.2',
            height: 1080,
            latencyMs: 135,
            width: 1920
        });
        streamEngine.emitLive('mse');

        expect(receiver.getState().phase).toBe('live');
        expect(
            document
                .querySelector('#snapshot-layer')
                ?.classList.contains('isVisible')
        ).toBe(false);
        expect(
            document
                .querySelector('#live-video')
                ?.classList.contains('isVisible')
        ).toBe(true);
        expect(document.querySelector('#status-badge')?.textContent).toBe(
            'LIVE'
        );

        // TOGGLE_STATS displays 6-line live telemetry HUD
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            type: 'TOGGLE_STATS'
        });

        const statsText =
            document.querySelector('#stats-overlay')?.textContent ?? '';

        expect(statsText.split('\n')).toStrictEqual([
            'Mode: MSE',
            'Codec: avc1.640029, mp4a.40.2',
            'Resolution: 1920x1080',
            'Latency / Buffer: 135 ms / 0.25 s',
            'Reconnects: 0',
            'Version: 1.4.0'
        ]);

        // SET_MUTED propagates to stream engine
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            muted: true,
            type: 'SET_MUTED'
        });
        expect(streamEngine.mutedCalls).toStrictEqual([true]);

        // PING returns exact STATUS contract
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            type: 'PING'
        });
        expect(castRuntime.sentMessages.at(-1)).toStrictEqual({
            message: {
                activeMode: 'mse',
                codec: 'avc1.640029, mp4a.40.2',
                latencyMs: 135,
                phase: 'live',
                ringId: 'doorbell-7',
                title: 'Front Door',
                type: 'STATUS',
                version: '1.4.0'
            },
            namespace: GO2RTC_CAST_NAMESPACE
        });

        // STOP with closeReceiver: false returns to waiting without stopping app
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            closeReceiver: false,
            type: 'STOP'
        });
        expect(receiver.getState().phase).toBe('idle');
        expect(castRuntime.stopApplicationCalls).toBe(0);
        expect(castRuntime.applicationStates.at(-1)).toBe('Ready to cast');

        // STOP with default closeReceiver calls stopApplication()
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            type: 'STOP'
        });
        expect(castRuntime.stopApplicationCalls).toBe(1);

        receiver.dispose();
    });

    test('triggers 8s watchdog fallback across mse -> mjpeg -> snapshot -> error with toast dismiss', () => {
        vi.useFakeTimers();
        mountReceiverDom(document);

        const castRuntime = new FakeCastRuntime();
        const renderer = createDomRenderer(document);
        const streamEngine = new FakeStreamEngine();
        const receiver = createReceiver({
            castRuntime,
            clientVersion: '1.0.0',
            renderer,
            streamEngine
        });

        receiver.start();

        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            snapshotUrl: 'https://cam.example.com/yard.jpg',
            title: 'Backyard',
            type: 'PLAY',
            wsUrl: 'wss://go2rtc.example.com/api/ws?src=yard'
        });

        // 8s timeout falls back mse -> mjpeg
        vi.advanceTimersByTime(STREAM_WATCHDOG_MS);
        expect(receiver.getState().phase).toBe('reconnecting');
        expect(streamEngine.startCalls.at(-1)?.options.mode).toBe('mjpeg');

        // MJPEG failure falls back to snapshot
        streamEngine.emitFailed('MJPEG closed');
        expect(receiver.getState().phase).toBe('snapshot');
        expect(streamEngine.startCalls.at(-1)?.options.mode).toBe('snapshot');

        // Snapshot failure enters error phase and auto-dismisses toast after 6s
        streamEngine.emitFailed('Snapshot 404');
        expect(receiver.getState().phase).toBe('error');
        expect(document.querySelector('#error-toast')?.textContent).toBe(
            'Snapshot 404'
        );

        vi.advanceTimersByTime(ERROR_TOAST_DISMISS_MS);
        expect(
            document.querySelector('#error-toast')?.classList.contains('d-none')
        ).toBe(true);

        // Trigger a second error and dispose while errorDismissTimer is still pending
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            modes: ['snapshot'],
            snapshotUrl: 'https://cam.example.com/yard2.jpg',
            title: 'Backyard 2',
            type: 'PLAY'
        });
        streamEngine.emitFailed('Snapshot 500');
        receiver.dispose();
    });

    test('disposes cleanly even when start() was never called', () => {
        mountReceiverDom(document);

        const receiver = createReceiver({
            castRuntime: new FakeCastRuntime(),
            clientVersion: '1.0.0',
            renderer: createDomRenderer(document),
            streamEngine: new FakeStreamEngine()
        });

        receiver.dispose();
        expect(receiver.getState().phase).toBe('idle');
    });

    test('handles rapid camera switch single-flight generation, autoCloseSec countdown, CAF LOAD/STOP, invalid commands, and SHUTDOWN', () => {
        vi.useFakeTimers();
        mountReceiverDom(document);

        const castRuntime = new FakeCastRuntime();
        const renderer = createDomRenderer(document);
        const streamEngine = new FakeStreamEngine();
        const receiver = createReceiver({
            castRuntime,
            clientVersion: '1.0.0',
            renderer,
            streamEngine
        });

        receiver.start();

        // Invalid custom namespace payload emits ERROR
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, '{bad-json');
        expect(castRuntime.sentMessages.at(-1)).toStrictEqual({
            message: { message: 'Invalid JSON payload', type: 'ERROR' },
            namespace: GO2RTC_CAST_NAMESPACE
        });

        // Non-go2rtc CAF LOAD returns false (untouched)
        expect(
            castRuntime.triggerLoadInterceptor({
                contentId: 'https://media.example.com/movie.mp4',
                customData: undefined,
                metadataImageUrl: null,
                metadataSubtitle: null,
                metadataTitle: 'Movie'
            })
        ).toBe(false);

        // Invalid go2rtc CAF LOAD returns true (suppressed) and emits ERROR
        expect(
            castRuntime.triggerLoadInterceptor({
                contentId: null,
                customData: { wsUrl: 'javascript:alert(1)' },
                metadataImageUrl: null,
                metadataSubtitle: null,
                metadataTitle: null
            })
        ).toBe(true);
        expect(castRuntime.sentMessages.at(-1)?.message.type).toBe('ERROR');

        // Valid CAF LOAD with ws:// contentId starts camera A
        expect(
            castRuntime.triggerLoadInterceptor({
                contentId: 'wss://go2rtc.example.com/api/ws?src=cam_a',
                customData: undefined,
                metadataImageUrl: null,
                metadataSubtitle: null,
                metadataTitle: 'Camera A'
            })
        ).toBe(true);

        const camACallbacks = streamEngine.startCalls[0]?.callbacks;

        // Rapid switch to camera B with autoCloseSec = 2
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            autoCloseSec: 2,
            title: 'Camera B',
            type: 'PLAY',
            wsUrl: 'wss://go2rtc.example.com/api/ws?src=cam_b'
        });

        // Late failure from Camera A is ignored cleanly
        camACallbacks?.onFailed('Cam A late disconnect');
        expect(receiver.getState().session?.request.title).toBe('Camera B');
        expect(receiver.getState().phase).toBe('connecting');

        // Auto-close ticks down 2 -> 1 -> 0 and stops application
        expect(document.querySelector('#countdown-badge')?.textContent).toBe(
            '2s'
        );
        vi.advanceTimersByTime(AUTO_CLOSE_TICK_MS);
        expect(document.querySelector('#countdown-badge')?.textContent).toBe(
            '1s'
        );
        vi.advanceTimersByTime(AUTO_CLOSE_TICK_MS);
        expect(receiver.getState().phase).toBe('idle');
        expect(castRuntime.stopApplicationCalls).toBe(1);

        // CAF STOP interceptor stops active playback cleanly
        castRuntime.receiveCustomMessage(GO2RTC_CAST_NAMESPACE, {
            title: 'Camera C',
            type: 'PLAY',
            wsUrl: 'wss://go2rtc.example.com/api/ws?src=cam_c'
        });
        castRuntime.triggerStopInterceptor();
        expect(receiver.getState().phase).toBe('idle');

        // CAF SHUTDOWN event tears down all listeners, interceptors, and timers cleanly
        castRuntime.emitShutdown();
        expect(castRuntime.customListenerCount()).toBe(0);
        expect(castRuntime.systemSubscriberCount()).toBe(0);
        expect(castRuntime.hasInterceptors()).toBe(false);

        // Further dispatches, start, shutdown, dispose after shutdown are idempotent no-ops
        receiver.dispatch({ type: 'PingRequested' });
        receiver.start();
        receiver.shutdown();
        receiver.dispose();
    });

    test('pagehide/beforeunload shutdown() disposes once cleanly', () => {
        mountReceiverDom(document);

        const castRuntime = new FakeCastRuntime();
        const renderer = createDomRenderer(document);
        const streamEngine = new FakeStreamEngine();
        const receiver = createReceiver({
            castRuntime,
            clientVersion: '1.0.0',
            renderer,
            streamEngine
        });

        receiver.start();
        receiver.shutdown();
        receiver.shutdown();

        expect(castRuntime.customListenerCount()).toBe(0);
        expect(castRuntime.systemSubscriberCount()).toBe(0);
        expect(castRuntime.hasInterceptors()).toBe(false);
    });
});
