import type { StreamMode } from '../domain/protocol';
import { normalizeWebSocketUrl } from '../domain/url';
import { extractCodecLabelFromMime } from '../stream/mseBuffer';
import type { WebSocketLike } from '../stream/types';

export const HOSTED_APP_ID = '02028A0F';
export const RECEIVER_URL = 'https://go2rtc-cast.tinkernorth.com/';
export const DIAGNOSTIC_TIMEOUT_MS = 6_000;

const DIAGNOSTIC_CODECS = 'avc1.640029,avc1.64002A,avc1.640033,mp4a.40.2';

export interface SetupYamlConfig {
    readonly autoCloseSec: number;
    readonly cameraEntity: string;
    readonly cameraTitle: string;
    readonly go2rtcUrl: string;
    readonly mediaPlayerEntity: string;
    readonly muted: boolean;
    readonly preferredMode: StreamMode;
    readonly showStats: boolean;
    readonly streamName: string;
}

export interface DiagnosticResult {
    readonly codec: string | null;
    readonly elapsedMs: number;
    readonly message: string;
    readonly ok: boolean;
}

export interface DiagnosticDeps {
    readonly createWebSocket?: (url: string) => WebSocketLike;
    readonly nowMs?: () => number;
    readonly timeoutMs?: number;
}

export interface SetupAppDeps extends DiagnosticDeps {
    readonly copyText?: (value: string) => Promise<void>;
    readonly feedbackDurationMs?: number;
}

export interface SetupAppController {
    readonly dispose: () => void;
    readonly refreshYaml: () => string;
}

/**
 * Escape a string for safe inclusion inside single-quoted YAML scalars.
 * @param value - Raw text value.
 * @returns Single-quoted YAML scalar string.
 */
function quoteYaml(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Derive a normalized go2rtc WebSocket URL from either a base server URL or a full WS URL.
 * @param rawUrl - go2rtc server base URL or direct WebSocket stream URL.
 * @param streamName - Optional stream name appended as ?src=<streamName> when rawUrl has no /api/ws path.
 * @returns Normalized ws:// or wss:// URL, or null when invalid.
 */
export function deriveGo2rtcWsUrl(
    rawUrl: string,
    streamName: string
): string | null {
    const normalized = normalizeWebSocketUrl(rawUrl);

    if (!normalized) {
        return null;
    }

    const parsed = new URL(normalized);
    const trimmedStream = streamName.trim();

    if (
        !parsed.pathname.includes('/api/ws') &&
        !parsed.searchParams.has('src')
    ) {
        const basePath = parsed.pathname.replace(/\/+$/, '');

        parsed.pathname = `${basePath}/api/ws`;

        if (trimmedStream.length > 0) {
            parsed.searchParams.set('src', trimmedStream);
        }
    }

    return parsed.href;
}

/**
 * Build a fallback mode list starting with the selected preferred mode.
 * @param preferredMode - User-selected primary StreamMode.
 * @param hasSnapshot - Whether a valid snapshot URL is configured.
 * @returns Ordered deduplicated StreamMode array.
 */
function buildModeFallbackChain(
    preferredMode: StreamMode,
    hasSnapshot: boolean
): readonly StreamMode[] {
    const chain: StreamMode[] = [preferredMode];

    if (preferredMode !== 'mse' && preferredMode !== 'snapshot') {
        chain.push('mse');
    }

    if (preferredMode !== 'mjpeg' && preferredMode !== 'snapshot') {
        chain.push('mjpeg');
    }

    if (hasSnapshot && preferredMode !== 'snapshot') {
        chain.push('snapshot');
    }

    return chain;
}

/**
 * Generate a ready-to-paste Home Assistant go2rtc_cast.cast automation YAML snippet.
 * @param config - User form configuration values.
 * @returns Formatted YAML snippet string matching custom_components/go2rtc_cast/services.yaml.
 */
export function buildHaAutomationYaml(config: SetupYamlConfig): string {
    const entityId =
        config.mediaPlayerEntity.trim() || 'media_player.living_room_tv';
    const title = config.cameraTitle.trim() || 'Front Door';
    const streamName = config.streamName.trim() || 'front_door';
    const streamSlug = streamName.toLowerCase().replaceAll(/[^a-z0-9_]/g, '_');
    const cameraEntity = config.cameraEntity.trim();
    const modes = buildModeFallbackChain(
        config.preferredMode,
        cameraEntity.length > 0
    );
    const autoCloseSec =
        Number.isFinite(config.autoCloseSec) && config.autoCloseSec > 0
            ? Math.floor(config.autoCloseSec)
            : 0;
    const lines = [
        `alias: ${quoteYaml(`Cast ${title} to TV`)}`,
        'triggers:',
        '  - trigger: state',
        `    entity_id: binary_sensor.${streamSlug}_motion`,
        '    to: "on"',
        'actions:',
        '  - action: go2rtc_cast.cast',
        '    data:',
        `      entity_id: ${quoteYaml(entityId)}`,
        `      stream: ${quoteYaml(streamName)}`
    ];

    if (cameraEntity.length > 0) {
        lines.push(`      camera: ${quoteYaml(cameraEntity)}`);
    }

    lines.push(`      title: ${quoteYaml(title)}`);
    lines.push(`      modes: ${quoteYaml(modes.join(','))}`);
    lines.push(`      auto_close_sec: ${autoCloseSec}`);
    lines.push(`      muted: ${config.muted ? 'true' : 'false'}`);
    lines.push(`      show_stats: ${config.showStats ? 'true' : 'false'}`);
    lines.push('      only_if_idle: true');
    lines.push('mode: restart');

    return `${lines.join('\n')}\n`;
}

/**
 * Narrow an unknown value to a plain object record.
 * @param value - Candidate value.
 * @returns True when value is a non-null non-array object.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Run a zero-storage, live in-browser go2rtc WebSocket MSE handshake diagnostic test.
 * @param rawWsUrl - User-entered ws://, wss://, http://, or https:// go2rtc stream URL.
 * @param deps - Optional WebSocket factory, clock, and timeout overrides.
 * @returns Promise resolving to a structured DiagnosticResult.
 */
export function runGo2rtcDiagnostic(
    rawWsUrl: string,
    deps: DiagnosticDeps = {}
): Promise<DiagnosticResult> {
    const normalized = normalizeWebSocketUrl(rawWsUrl);

    if (!normalized) {
        return Promise.resolve(
            Object.freeze({
                codec: null,
                elapsedMs: 0,
                message:
                    'Invalid URL. Provide a ws://, wss://, http://, or https:// go2rtc endpoint.',
                ok: false
            })
        );
    }

    const createWs =
        deps.createWebSocket ??
        ((url: string): WebSocketLike => new WebSocket(url));
    const nowMs = deps.nowMs ?? ((): number => Date.now());
    const timeoutMs = deps.timeoutMs ?? DIAGNOSTIC_TIMEOUT_MS;
    const startedAtMs = nowMs();

    return new Promise<DiagnosticResult>((resolve) => {
        let settled = false;
        let ws: WebSocketLike | null = null;
        const timer = setTimeout(() => {
            finish({
                codec: null,
                elapsedMs: Math.max(0, nowMs() - startedAtMs),
                message: `Timed out after ${timeoutMs} ms waiting for go2rtc handshake.`,
                ok: false
            });
        }, timeoutMs);

        const finish = (result: DiagnosticResult): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            ws?.close();
            resolve(Object.freeze(result));
        };

        try {
            ws = createWs(normalized);
            ws.binaryType = 'arraybuffer';
        } catch {
            finish({
                codec: null,
                elapsedMs: Math.max(0, nowMs() - startedAtMs),
                message: 'Browser blocked WebSocket connection to this URL.',
                ok: false
            });

            return;
        }

        const socket = ws;

        socket.addEventListener('open', () => {
            socket.send(
                JSON.stringify({
                    type: 'mse',
                    value: DIAGNOSTIC_CODECS
                })
            );
        });

        socket.addEventListener('message', (event) => {
            const data: unknown = Reflect.get(event, 'data');
            const elapsedMs = Math.max(0, nowMs() - startedAtMs);

            if (typeof data !== 'string') {
                finish({
                    codec: null,
                    elapsedMs,
                    message: `Received binary media frame in ${elapsedMs} ms.`,
                    ok: true
                });

                return;
            }

            let parsed: unknown;

            try {
                parsed = JSON.parse(data);
            } catch {
                return;
            }

            if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
                return;
            }

            if (
                parsed['type'] === 'mse' &&
                typeof parsed['value'] === 'string'
            ) {
                const codec = extractCodecLabelFromMime(parsed['value']);

                finish({
                    codec,
                    elapsedMs,
                    message: `Connected in ${elapsedMs} ms • Negotiated MSE codec: ${codec}`,
                    ok: true
                });

                return;
            }

            if (parsed['type'] === 'error') {
                const errorText =
                    typeof parsed['value'] === 'string' &&
                    parsed['value'].length > 0
                        ? parsed['value']
                        : 'go2rtc rejected the stream handshake';

                finish({
                    codec: null,
                    elapsedMs,
                    message: `go2rtc error (${elapsedMs} ms): ${errorText}`,
                    ok: false
                });
            }
        });

        socket.addEventListener('error', () => {
            finish({
                codec: null,
                elapsedMs: Math.max(0, nowMs() - startedAtMs),
                message:
                    'WebSocket handshake failed. Check TLS certificate, CORS/origin, and network reachability.',
                ok: false
            });
        });

        socket.addEventListener('close', () => {
            finish({
                codec: null,
                elapsedMs: Math.max(0, nowMs() - startedAtMs),
                message: 'WebSocket closed before go2rtc returned a codec.',
                ok: false
            });
        });
    });
}

/**
 * Resolve a required HTMLElement by selector or throw ReferenceError.
 * @param doc - Target Document.
 * @param selector - CSS selector string.
 * @returns Matched HTMLElement.
 */
function requireElement(doc: Document, selector: string): HTMLElement {
    const element = doc.querySelector<HTMLElement>(selector);

    if (!element) {
        throw new ReferenceError(`Missing required setup element: ${selector}`);
    }

    return element;
}

/**
 * Resolve a required HTMLElement matching a concrete DOM constructor or throw.
 * @param doc - Target Document.
 * @param selector - CSS selector string.
 * @param ctor - Expected HTMLElement subclass constructor.
 * @returns Matched element instance.
 */
function requireTypedElement<T extends HTMLElement>(
    doc: Document,
    selector: string,
    ctor: abstract new (...args: never[]) => T
): T {
    const element = doc.querySelector(selector);

    if (!(element instanceof ctor)) {
        throw new ReferenceError(`Missing required setup element: ${selector}`);
    }

    return element;
}

/**
 * Narrow a string select value to a valid StreamMode with safe mse default.
 * @param raw - Select element value.
 * @returns Valid StreamMode.
 */
function readPreferredMode(raw: string): StreamMode {
    switch (raw) {
        case 'webrtc':
        case 'webrtc/tcp':
        case 'mjpeg':
        case 'snapshot':
            return raw;
        default:
            return 'mse';
    }
}

/**
 * Copy text using the browser Clipboard API.
 * @param value - Text string to copy.
 */
async function defaultCopyText(value: string): Promise<void> {
    await navigator.clipboard.writeText(value);
}

/**
 * Mount the interactive zero-storage companion setup page controller onto a Document.
 * @param doc - Browser or Happy DOM Document.
 * @param deps - Optional clipboard, WebSocket, and timing overrides for unit tests.
 * @returns Frozen SetupAppController with dispose().
 */
export function mountSetupApp(
    doc: Document,
    deps: SetupAppDeps = {}
): SetupAppController {
    const copyText = deps.copyText ?? defaultCopyText;
    const feedbackDurationMs = deps.feedbackDurationMs ?? 2_000;
    const hostedAppIdEl = requireElement(doc, '#hosted-app-id');
    const copyAppIdBtn = requireTypedElement(
        doc,
        '#copy-app-id-btn',
        HTMLButtonElement
    );
    const copyAppIdStatus = requireElement(doc, '#copy-app-id-status');
    const receiverUrlEl = requireElement(doc, '#receiver-url');
    const copyReceiverUrlBtn = requireTypedElement(
        doc,
        '#copy-receiver-url-btn',
        HTMLButtonElement
    );
    const copyReceiverUrlStatus = requireElement(
        doc,
        '#copy-receiver-url-status'
    );
    const mediaPlayerInput = requireTypedElement(
        doc,
        '#input-media-player',
        HTMLInputElement
    );
    const cameraTitleInput = requireTypedElement(
        doc,
        '#input-camera-title',
        HTMLInputElement
    );
    const streamNameInput = requireTypedElement(
        doc,
        '#input-stream-name',
        HTMLInputElement
    );
    const go2rtcUrlInput = requireTypedElement(
        doc,
        '#input-go2rtc-url',
        HTMLInputElement
    );
    const cameraEntityInput = requireTypedElement(
        doc,
        '#input-camera-entity',
        HTMLInputElement
    );
    const modeSelect = requireTypedElement(
        doc,
        '#input-mode',
        HTMLSelectElement
    );
    const autoCloseInput = requireTypedElement(
        doc,
        '#input-auto-close',
        HTMLInputElement
    );
    const mutedInput = requireTypedElement(
        doc,
        '#input-muted',
        HTMLInputElement
    );
    const showStatsInput = requireTypedElement(
        doc,
        '#input-show-stats',
        HTMLInputElement
    );
    const yamlOutput = requireElement(doc, '#yaml-output');
    const copyYamlBtn = requireTypedElement(
        doc,
        '#copy-yaml-btn',
        HTMLButtonElement
    );
    const copyYamlStatus = requireElement(doc, '#copy-yaml-status');
    const diagnosticUrlInput = requireTypedElement(
        doc,
        '#diagnostic-ws-url',
        HTMLInputElement
    );
    const runDiagnosticBtn = requireTypedElement(
        doc,
        '#run-diagnostic-btn',
        HTMLButtonElement
    );
    const diagnosticResult = requireElement(doc, '#diagnostic-result');

    const cleanups: (() => void)[] = [];
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let diagnosticDirty = false;
    let disposed = false;
    let latestYaml = '';

    hostedAppIdEl.textContent = HOSTED_APP_ID;
    receiverUrlEl.textContent = RECEIVER_URL;

    const addListener = (
        target: EventTarget,
        type: string,
        listener: EventListener
    ): void => {
        target.addEventListener(type, listener);
        cleanups.push((): void => {
            target.removeEventListener(type, listener);
        });
    };

    const flashStatus = (target: HTMLElement, text: string): void => {
        target.textContent = text;

        const timer = setTimeout(() => {
            timers.delete(timer);
            target.textContent = '';
        }, feedbackDurationMs);

        timers.add(timer);
    };

    const refreshYaml = (): string => {
        const config: SetupYamlConfig = {
            autoCloseSec: Number(autoCloseInput.value),
            cameraEntity: cameraEntityInput.value,
            cameraTitle: cameraTitleInput.value,
            go2rtcUrl: go2rtcUrlInput.value,
            mediaPlayerEntity: mediaPlayerInput.value,
            muted: mutedInput.checked,
            preferredMode: readPreferredMode(modeSelect.value),
            showStats: showStatsInput.checked,
            streamName: streamNameInput.value
        };
        const yaml = buildHaAutomationYaml(config);

        latestYaml = yaml;
        yamlOutput.textContent = yaml;

        if (!diagnosticDirty) {
            const derived = deriveGo2rtcWsUrl(
                config.go2rtcUrl,
                config.streamName
            );

            if (derived) {
                diagnosticUrlInput.value = derived;
            }
        }

        return yaml;
    };

    const handleCopy = (value: string, statusEl: HTMLElement): void => {
        void (async (): Promise<void> => {
            try {
                await copyText(value);

                if (!disposed) {
                    flashStatus(statusEl, 'Copied');
                }
            } catch {
                if (!disposed) {
                    flashStatus(statusEl, 'Copy unavailable');
                }
            }
        })();
    };

    const formControls: readonly EventTarget[] = [
        mediaPlayerInput,
        cameraTitleInput,
        streamNameInput,
        go2rtcUrlInput,
        cameraEntityInput,
        modeSelect,
        autoCloseInput,
        mutedInput,
        showStatsInput
    ];

    for (const control of formControls) {
        addListener(control, 'input', () => {
            refreshYaml();
        });
        addListener(control, 'change', () => {
            refreshYaml();
        });
    }

    addListener(diagnosticUrlInput, 'input', () => {
        diagnosticDirty = true;
    });

    addListener(copyAppIdBtn, 'click', () => {
        handleCopy(HOSTED_APP_ID, copyAppIdStatus);
    });

    addListener(copyReceiverUrlBtn, 'click', () => {
        handleCopy(RECEIVER_URL, copyReceiverUrlStatus);
    });

    addListener(copyYamlBtn, 'click', () => {
        handleCopy(latestYaml, copyYamlStatus);
    });

    addListener(runDiagnosticBtn, 'click', () => {
        void (async (): Promise<void> => {
            runDiagnosticBtn.disabled = true;
            diagnosticResult.setAttribute('data-status', 'running');
            diagnosticResult.textContent =
                'Connecting to go2rtc WebSocket endpoint...';

            const result = await runGo2rtcDiagnostic(
                diagnosticUrlInput.value,
                deps
            );

            if (disposed) {
                return;
            }

            runDiagnosticBtn.disabled = false;
            diagnosticResult.setAttribute(
                'data-status',
                result.ok ? 'ok' : 'error'
            );
            diagnosticResult.textContent = result.message;
        })();
    });

    refreshYaml();

    return Object.freeze({
        dispose: (): void => {
            if (disposed) {
                return;
            }

            disposed = true;

            for (const timer of timers) {
                clearTimeout(timer);
            }

            timers.clear();

            for (const cleanup of [...cleanups].reverse()) {
                cleanup();
            }

            cleanups.length = 0;
        },
        refreshYaml
    });
}
