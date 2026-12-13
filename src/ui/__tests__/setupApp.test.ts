// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { WebSocketLike } from '../../stream/types';
import { mountSetupDom } from '../../test/domHelpers';
import {
    buildHaAutomationYaml,
    deriveGo2rtcWsUrl,
    HOSTED_APP_ID,
    mountSetupApp,
    RECEIVER_URL,
    runGo2rtcDiagnostic
} from '../setupApp';

/**
 * In-memory FakeWebSocket for testing setupApp live handshake diagnostics.
 */
class FakeDiagnosticWebSocket implements WebSocketLike {
    public binaryType: BinaryType = 'blob';
    public closed = false;
    public readyState = 0;
    public readonly sent: string[] = [];
    public readonly url: string;

    private readonly listeners = new Map<string, ((event: Event) => void)[]>();

    /**
     * Construct a FakeDiagnosticWebSocket.
     * @param url - Target WebSocket URL.
     */
    constructor(url: string) {
        this.url = url;
    }

    /**
     * Add event listener.
     * @param type - Event name.
     * @param listener - Callback.
     */
    public addEventListener(
        type: 'close' | 'error' | 'message' | 'open',
        listener: (event: Event) => void
    ): void {
        const bucket = this.listeners.get(type) ?? [];

        bucket.push(listener);
        this.listeners.set(type, bucket);
    }

    /**
     * Mark closed.
     */
    public close(): void {
        this.closed = true;
        this.readyState = 3;
    }

    /**
     * Record sent string.
     * @param data - Outgoing payload.
     */
    public send(data: string): void {
        this.sent.push(data);
    }

    /**
     * Emit open event.
     */
    public emitOpen(): void {
        this.readyState = 1;
        this.dispatch('open', new Event('open'));
    }

    /**
     * Emit message event.
     * @param data - Frame data.
     */
    public emitMessage(data: unknown): void {
        const event = new Event('message');

        Object.defineProperty(event, 'data', { value: data });
        this.dispatch('message', event);
    }

    /**
     * Emit error event.
     */
    public emitError(): void {
        this.dispatch('error', new Event('error'));
    }

    /**
     * Emit close event.
     */
    public emitClose(): void {
        this.readyState = 3;
        this.dispatch('close', new Event('close'));
    }

    /**
     * Dispatch event to listeners.
     * @param type - Event type.
     * @param event - Event object.
     */
    private dispatch(type: string, event: Event): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

/**
 * Flush pending microtasks.
 * @returns Promise resolved after two microtask turns.
 */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('setupApp pure helpers', () => {
    test('deriveGo2rtcWsUrl upgrades http/https, appends /api/ws, and preserves existing WS paths', () => {
        expect(
            deriveGo2rtcWsUrl('https://go2rtc.example.com/', 'front_door')
        ).toBe('wss://go2rtc.example.com/api/ws?src=front_door');
        expect(deriveGo2rtcWsUrl('http://go2rtc.example.com:1984', '')).toBe(
            'ws://go2rtc.example.com:1984/api/ws'
        );
        expect(
            deriveGo2rtcWsUrl(
                'wss://go2rtc.example.com/api/ws?src=garage&token=token-1',
                'ignored'
            )
        ).toBe('wss://go2rtc.example.com/api/ws?src=garage&token=token-1');
        expect(deriveGo2rtcWsUrl('javascript:alert(1)', 'front')).toBeNull();
    });

    test('buildHaAutomationYaml generates safe single-quoted modern HA YAML matching go2rtc_cast.cast', () => {
        const yaml = buildHaAutomationYaml({
            autoCloseSec: 45,
            cameraEntity: 'camera.front_door',
            cameraTitle: "Owner's Front Door",
            go2rtcUrl: 'https://go2rtc.example.com',
            mediaPlayerEntity: 'media_player.living_room_tv',
            muted: true,
            preferredMode: 'webrtc',
            showStats: true,
            streamName: 'Front-Door'
        });

        expect(yaml).toContain("alias: 'Cast Owner''s Front Door to TV'");
        expect(yaml).toContain('triggers:\n  - trigger: state');
        expect(yaml).toContain('entity_id: binary_sensor.front_door_motion');
        expect(yaml).toContain('actions:\n  - action: go2rtc_cast.cast');
        expect(yaml).toContain("entity_id: 'media_player.living_room_tv'");
        expect(yaml).toContain("stream: 'Front-Door'");
        expect(yaml).toContain("camera: 'camera.front_door'");
        expect(yaml).toContain("modes: 'webrtc,mse,mjpeg,snapshot'");
        expect(yaml).toContain('auto_close_sec: 45');
        expect(yaml).toContain('muted: true');
        expect(yaml).toContain('show_stats: true');
        expect(yaml).toContain('only_if_idle: true');

        // Fallbacks when inputs are blank and snapshot mode selected
        const fallbackYaml = buildHaAutomationYaml({
            autoCloseSec: -10,
            cameraEntity: '   ',
            cameraTitle: '   ',
            go2rtcUrl: 'not-a-url',
            mediaPlayerEntity: '',
            muted: false,
            preferredMode: 'snapshot',
            showStats: false,
            streamName: ''
        });

        expect(fallbackYaml).toContain(
            "entity_id: 'media_player.living_room_tv'"
        );
        expect(fallbackYaml).toContain("stream: 'front_door'");
        expect(fallbackYaml).not.toContain('camera:');
        expect(fallbackYaml).toContain("modes: 'snapshot'");
        expect(fallbackYaml).toContain('auto_close_sec: 0');
        expect(fallbackYaml).toContain('muted: false');
    });
});

describe('runGo2rtcDiagnostic', () => {
    test('rejects invalid URLs immediately without opening a WebSocket', async () => {
        const result = await runGo2rtcDiagnostic('ftp://invalid.example.com');

        expect(result.ok).toBe(false);
        expect(result.codec).toBeNull();
        expect(result.message).toContain('Invalid URL');
    });

    test('succeeds on MSE codec reply and on binary frame reply', async () => {
        const sockets: FakeDiagnosticWebSocket[] = [];
        let now = 1_000;

        const promise = runGo2rtcDiagnostic(
            'https://go2rtc.example.com/api/ws?src=front',
            {
                createWebSocket: (url) => {
                    const ws = new FakeDiagnosticWebSocket(url);

                    sockets.push(ws);

                    return ws;
                },
                nowMs: () => now
            }
        );

        const ws = sockets[0];

        ws?.emitOpen();
        expect(ws?.sent[0]).toContain('"type":"mse"');

        // Non-matching / invalid JSON messages are ignored cleanly
        ws?.emitMessage('not-json');
        ws?.emitMessage(JSON.stringify({ nope: true }));
        ws?.emitMessage(JSON.stringify({ type: 'other', value: 'ignored' }));

        now = 1_125;
        ws?.emitMessage(
            JSON.stringify({
                type: 'mse',
                value: 'video/mp4; codecs="avc1.640029,mp4a.40.2"'
            })
        );

        const result = await promise;

        expect(result).toStrictEqual({
            codec: 'avc1.640029, mp4a.40.2',
            elapsedMs: 125,
            message:
                'Connected in 125 ms • Negotiated MSE codec: avc1.640029, mp4a.40.2',
            ok: true
        });
        expect(ws?.closed).toBe(true);

        // Duplicate close after finish is ignored
        ws?.emitClose();

        // Binary frame response also resolves ok
        const binaryPromise = runGo2rtcDiagnostic(
            'wss://go2rtc.example.com/api/ws?src=bin',
            {
                createWebSocket: (url) => {
                    const sock = new FakeDiagnosticWebSocket(url);

                    sockets.push(sock);

                    return sock;
                },
                nowMs: () => 2_000
            }
        );

        sockets[1]?.emitMessage(new ArrayBuffer(8));

        const binaryResult = await binaryPromise;

        expect(binaryResult.ok).toBe(true);
        expect(binaryResult.message).toContain('Received binary media frame');
    });

    test('handles go2rtc errors, socket error/close, timeout, constructor throw, and default WebSocket', async () => {
        vi.useFakeTimers();

        const sockets: FakeDiagnosticWebSocket[] = [];
        const makeWs = (url: string): WebSocketLike => {
            const ws = new FakeDiagnosticWebSocket(url);

            sockets.push(ws);

            return ws;
        };

        // go2rtc JSON error (explicit and blank fallback)
        const err1 = runGo2rtcDiagnostic('wss://go2rtc.example.com/api/ws', {
            createWebSocket: makeWs
        });

        sockets[0]?.emitMessage(
            JSON.stringify({ type: 'error', value: 'stream not found' })
        );
        expect((await err1).message).toContain('stream not found');

        const err2 = runGo2rtcDiagnostic('wss://go2rtc.example.com/api/ws', {
            createWebSocket: makeWs
        });

        sockets[1]?.emitMessage(JSON.stringify({ type: 'error', value: '' }));
        expect((await err2).message).toContain(
            'go2rtc rejected the stream handshake'
        );

        // WebSocket error event
        const err3 = runGo2rtcDiagnostic('wss://go2rtc.example.com/api/ws', {
            createWebSocket: makeWs
        });

        sockets[2]?.emitError();
        expect((await err3).ok).toBe(false);

        // WebSocket close before reply
        const err4 = runGo2rtcDiagnostic('wss://go2rtc.example.com/api/ws', {
            createWebSocket: makeWs
        });

        sockets[3]?.emitClose();
        expect((await err4).message).toContain('closed before go2rtc');

        // Timeout
        const err5 = runGo2rtcDiagnostic('wss://go2rtc.example.com/api/ws', {
            createWebSocket: makeWs,
            timeoutMs: 1_500
        });

        vi.advanceTimersByTime(1_500);
        expect((await err5).message).toContain('Timed out after 1500 ms');

        // Constructor throw (mixed content / blocked)
        const err6 = await runGo2rtcDiagnostic(
            'wss://go2rtc.example.com/api/ws',
            {
                createWebSocket: () => {
                    throw new Error('SecurityError');
                }
            }
        );

        expect(err6.ok).toBe(false);
        expect(err6.message).toContain('Browser blocked WebSocket');

        // Default global WebSocket fallback
        const globalSockets: FakeDiagnosticWebSocket[] = [];

        class MockGlobalWs extends FakeDiagnosticWebSocket {
            /**
             * Construct MockGlobalWs and record it.
             * @param url - Socket URL.
             */
            constructor(url: string) {
                super(url);
                globalSockets.push(this);
            }
        }

        vi.stubGlobal('WebSocket', MockGlobalWs);

        const defaultWsPromise = runGo2rtcDiagnostic(
            'wss://go2rtc.example.com/api/ws?src=default'
        );

        globalSockets[0]?.emitClose();
        expect((await defaultWsPromise).ok).toBe(false);
    });
});

describe('mountSetupApp', () => {
    test('throws on missing or wrong-tag DOM elements', () => {
        document.body.replaceChildren();
        expect(() => mountSetupApp(document)).toThrow(ReferenceError);

        mountSetupDom(document);

        const btn = document.querySelector('#copy-receiver-url-btn');
        const wrong = document.createElement('div');

        wrong.id = 'copy-receiver-url-btn';
        btn?.replaceWith(wrong);
        expect(() => mountSetupApp(document)).toThrow(ReferenceError);
    });

    test('updates YAML live, handles clipboard copy success/failure, runs diagnostic, and disposes cleanly', async () => {
        vi.useFakeTimers();
        mountSetupDom(document);

        const copied: string[] = [];
        const sockets: FakeDiagnosticWebSocket[] = [];
        let shouldRejectCopy = false;

        const controller = mountSetupApp(document, {
            copyText: (value) => {
                if (shouldRejectCopy) {
                    return Promise.reject(new Error('Denied'));
                }

                copied.push(value);

                return Promise.resolve();
            },
            createWebSocket: (url) => {
                const ws = new FakeDiagnosticWebSocket(url);

                sockets.push(ws);

                return ws;
            },
            feedbackDurationMs: 500
        });

        expect(document.querySelector('#hosted-app-id')?.textContent).toBe(
            HOSTED_APP_ID
        );
        expect(document.querySelector('#receiver-url')?.textContent).toBe(
            RECEIVER_URL
        );
        expect(document.querySelector('#yaml-output')?.textContent).toContain(
            'go2rtc_cast.cast'
        );

        // Input updates regenerate YAML and sync diagnostic URL while untouched
        const titleInput = document.querySelector<HTMLInputElement>(
            '#input-camera-title'
        );
        const modeSelect =
            document.querySelector<HTMLSelectElement>('#input-mode');
        const go2rtcInput =
            document.querySelector<HTMLInputElement>('#input-go2rtc-url');
        const diagnosticInput =
            document.querySelector<HTMLInputElement>('#diagnostic-ws-url');

        if (titleInput && modeSelect && go2rtcInput && diagnosticInput) {
            titleInput.value = 'Backyard';
            titleInput.dispatchEvent(new Event('input'));
            modeSelect.value = 'webrtc/tcp';
            modeSelect.dispatchEvent(new Event('change'));
            go2rtcInput.value = 'https://video.example.com';
            go2rtcInput.dispatchEvent(new Event('input'));

            expect(
                document.querySelector('#yaml-output')?.textContent
            ).toContain('Backyard');
            expect(
                document.querySelector('#yaml-output')?.textContent
            ).toContain("modes: 'webrtc/tcp,mse,mjpeg,snapshot'");
            expect(diagnosticInput.value).toBe(
                'wss://video.example.com/api/ws?src=front_door'
            );

            // Editing diagnostic URL marks it dirty so form updates don't overwrite it
            diagnosticInput.value = 'wss://custom.example.com/api/ws?src=test';
            diagnosticInput.dispatchEvent(new Event('input'));

            // Invalid go2rtc URL leaves derived null path covered
            go2rtcInput.value = 'invalid-url';
            go2rtcInput.dispatchEvent(new Event('input'));
            expect(diagnosticInput.value).toBe(
                'wss://custom.example.com/api/ws?src=test'
            );
        }

        // Copy Hosted Cast App ID succeeds and clears feedback after duration
        const copyAppIdBtn =
            document.querySelector<HTMLButtonElement>('#copy-app-id-btn');
        const copyAppIdStatus = document.querySelector('#copy-app-id-status');

        copyAppIdBtn?.click();
        await flushMicrotasks();
        expect(copied[0]).toBe(HOSTED_APP_ID);
        expect(copyAppIdStatus?.textContent).toBe('Copied');
        vi.advanceTimersByTime(500);
        expect(copyAppIdStatus?.textContent).toBe('');

        // Copy Receiver URL succeeds and clears feedback after duration
        const copyUrlBtn = document.querySelector<HTMLButtonElement>(
            '#copy-receiver-url-btn'
        );
        const copyUrlStatus = document.querySelector(
            '#copy-receiver-url-status'
        );

        copyUrlBtn?.click();
        await flushMicrotasks();
        expect(copied[1]).toBe(RECEIVER_URL);
        expect(copyUrlStatus?.textContent).toBe('Copied');
        vi.advanceTimersByTime(500);
        expect(copyUrlStatus?.textContent).toBe('');

        // Copy YAML failure shows fallback message
        shouldRejectCopy = true;

        const copyYamlBtn =
            document.querySelector<HTMLButtonElement>('#copy-yaml-btn');
        const copyYamlStatus = document.querySelector('#copy-yaml-status');

        copyYamlBtn?.click();
        await flushMicrotasks();
        expect(copyYamlStatus?.textContent).toBe('Copy unavailable');

        // Run diagnostic success & error flows
        const runBtn = document.querySelector<HTMLButtonElement>(
            '#run-diagnostic-btn'
        );
        const resultEl = document.querySelector('#diagnostic-result');

        runBtn?.click();
        expect(runBtn?.disabled).toBe(true);
        expect(resultEl?.getAttribute('data-status')).toBe('running');

        sockets[0]?.emitMessage(
            JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1"' })
        );
        await flushMicrotasks();
        expect(runBtn?.disabled).toBe(false);
        expect(resultEl?.getAttribute('data-status')).toBe('ok');

        // Second run fails
        runBtn?.click();
        sockets[1]?.emitError();
        await flushMicrotasks();
        expect(resultEl?.getAttribute('data-status')).toBe('error');

        // Third run interrupted by dispose() mid-flight & clipboard interrupted by dispose()
        const pendingCopy: {
            reject: ((err: Error) => void) | null;
            resolve: (() => void) | null;
        } = {
            reject: null,
            resolve: null
        };

        runBtn?.click();
        controller.dispose();
        // Idempotent second dispose()
        controller.dispose();
        sockets[2]?.emitError();
        await flushMicrotasks();

        // Cover default navigator.clipboard path & dispose before copy settles
        mountSetupDom(document);

        const writeText = vi.fn<() => Promise<void>>(
            () =>
                new Promise<void>((resolve, reject) => {
                    pendingCopy.resolve = resolve;
                    pendingCopy.reject = reject;
                })
        );

        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText }
        });

        const controller2 = mountSetupApp(document);

        document
            .querySelector<HTMLButtonElement>('#copy-receiver-url-btn')
            ?.click();
        controller2.dispose();
        pendingCopy.resolve?.();
        await flushMicrotasks();
        expect(writeText).toHaveBeenCalledWith(RECEIVER_URL);

        mountSetupDom(document);

        const controller3 = mountSetupApp(document, {
            copyText: () =>
                new Promise<void>((_resolve, reject) => {
                    pendingCopy.reject = reject;
                })
        });

        document.querySelector<HTMLButtonElement>('#copy-yaml-btn')?.click();
        controller3.dispose();
        pendingCopy.reject?.(new Error('Disposed'));
        await flushMicrotasks();
    });

    test('covers mode select values and invalid go2rtc URL sync when clean', () => {
        mountSetupDom(document);

        const go2rtcInput =
            document.querySelector<HTMLInputElement>('#input-go2rtc-url');
        const modeSelect =
            document.querySelector<HTMLSelectElement>('#input-mode');

        const controller = mountSetupApp(document);

        if (go2rtcInput && modeSelect) {
            for (const mode of ['webrtc', 'mjpeg', 'snapshot']) {
                modeSelect.value = mode;
                modeSelect.dispatchEvent(new Event('change'));
                expect(controller.refreshYaml()).toContain(`modes: '${mode}`);
            }

            go2rtcInput.value = 'not-a-valid-url';

            const badOption = document.createElement('option');

            badOption.value = 'unknown';
            modeSelect.appendChild(badOption);
            modeSelect.value = 'unknown';
        }

        const yaml = controller.refreshYaml();

        expect(yaml).toContain("modes: 'mse,mjpeg,snapshot'");
        controller.dispose();
    });
});
