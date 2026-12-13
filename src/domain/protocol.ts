import { normalizeWebSocketUrl, validateHttpUrl } from './url';

export const GO2RTC_CAST_NAMESPACE = 'urn:x-cast:com.tinkernorth.go2rtc';

export const VALID_STREAM_MODES = [
    'mse',
    'webrtc',
    'webrtc/tcp',
    'mjpeg',
    'snapshot'
] as const;

export type StreamMode = (typeof VALID_STREAM_MODES)[number];

export type NonEmptyStreamModes = readonly [StreamMode, ...StreamMode[]];

export const DEFAULT_STREAM_MODES: NonEmptyStreamModes = Object.freeze([
    'mse',
    'mjpeg',
    'snapshot'
]);

export const DEFAULT_MEDIA = 'video,audio';

export type ReceiverPhase =
    'connecting' | 'error' | 'idle' | 'live' | 'reconnecting' | 'snapshot';

export interface PlayRequest {
    readonly autoCloseSec: number;
    readonly media: string;
    readonly modes: NonEmptyStreamModes;
    readonly muted: boolean;
    readonly ringId: string | null;
    readonly showStats: boolean;
    readonly snapshotUrl: string | null;
    readonly subtitle: string;
    readonly title: string;
    readonly wsUrl: string | null;
}

export type IncomingCommand =
    | {
          readonly request: PlayRequest;
          readonly type: 'PLAY';
      }
    | {
          readonly closeReceiver: boolean;
          readonly type: 'STOP';
      }
    | {
          readonly enabled: boolean | undefined;
          readonly type: 'TOGGLE_STATS';
      }
    | {
          readonly muted: boolean;
          readonly type: 'SET_MUTED';
      }
    | {
          readonly type: 'PING';
      };

export type ParsePlayResult =
    | {
          readonly ok: true;
          readonly request: PlayRequest;
      }
    | {
          readonly error: string;
          readonly ok: false;
      };

export type ParseCommandResult =
    | {
          readonly command: IncomingCommand;
          readonly ok: true;
      }
    | {
          readonly error: string;
          readonly ok: false;
      };

export interface OutgoingStatusMessage {
    readonly activeMode: StreamMode | null;
    readonly codec: string | null;
    readonly latencyMs: number | null;
    readonly phase: ReceiverPhase;
    readonly ringId: string | null;
    readonly title: string;
    readonly type: 'STATUS';
    readonly version: string;
}

export interface OutgoingErrorMessage {
    readonly message: string;
    readonly type: 'ERROR';
}

export type OutgoingBusMessage = OutgoingErrorMessage | OutgoingStatusMessage;

export interface CafLoadPayload {
    readonly contentId: string | null;
    readonly customData: unknown;
    readonly metadataImageUrl: string | null;
    readonly metadataSubtitle: string | null;
    readonly metadataTitle: string | null;
}

const VALID_MODE_SET = new Set<string>(VALID_STREAM_MODES);

/**
 * Narrow an unknown value to a non-null non-array plain object record.
 * @param value - Candidate value.
 * @returns True when value is a non-null plain object record.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Narrow an unknown value to a valid StreamMode literal.
 * @param value - Candidate mode value.
 * @returns True when value is a supported StreamMode.
 */
function isStreamMode(value: unknown): value is StreamMode {
    return typeof value === 'string' && VALID_MODE_SET.has(value);
}

/**
 * Read a trimmed string from an unknown value, returning null when absent or blank.
 * @param value - Candidate string value.
 * @returns Trimmed non-empty string or null.
 */
function readNonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }

    const trimmed = value.trim();

    return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalize an incoming stream mode list, deduplicating valid entries and falling back to defaults.
 * @param rawModes - Raw modes property from PLAY command.
 * @returns Deduplicated non-empty StreamMode list.
 */
function normalizeRequestedModes(rawModes: unknown): readonly StreamMode[] {
    if (!Array.isArray(rawModes)) {
        return DEFAULT_STREAM_MODES;
    }

    const unique: StreamMode[] = [];
    const seen = new Set<StreamMode>();

    for (const entry of rawModes) {
        if (isStreamMode(entry) && !seen.has(entry)) {
            seen.add(entry);
            unique.push(entry);
        }
    }

    return unique.length > 0 ? unique : DEFAULT_STREAM_MODES;
}

/**
 * Filter normalized stream modes to those executable with the available URLs.
 * @param requested - Requested StreamMode order.
 * @param hasWsUrl - True when a valid WebSocket URL is available.
 * @param hasSnapshotUrl - True when a valid HTTP(S) snapshot URL is available.
 * @returns Non-empty runnable mode tuple, or null when no mode can execute.
 */
function resolveRunnableModes(
    requested: readonly StreamMode[],
    hasWsUrl: boolean,
    hasSnapshotUrl: boolean
): NonEmptyStreamModes | null {
    const filtered = requested.filter((mode) =>
        mode === 'snapshot' ? hasSnapshotUrl : hasWsUrl
    );
    const first = filtered[0];

    if (first !== undefined) {
        return Object.freeze([first, ...filtered.slice(1)]);
    }

    if (hasSnapshotUrl) {
        return Object.freeze(['snapshot']);
    }

    return null;
}

/**
 * Normalize a non-negative auto-close duration in whole seconds.
 * @param raw - Candidate autoCloseSec value.
 * @returns Non-negative integer seconds (0 disables auto-close).
 */
function normalizeAutoCloseSec(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
        return 0;
    }

    return Math.floor(raw);
}

/**
 * Parse a PLAY command record into a validated PlayRequest.
 * @param record - Parsed PLAY payload object.
 * @returns ParsePlayResult with PlayRequest or validation error.
 */
function parsePlayRecord(
    record: Readonly<Record<string, unknown>>
): ParsePlayResult {
    const wsUrl = normalizeWebSocketUrl(record['wsUrl']);
    const snapshotUrl = validateHttpUrl(record['snapshotUrl']);

    if (wsUrl === null && snapshotUrl === null) {
        return Object.freeze({
            error: 'PLAY requires a valid wsUrl or snapshotUrl',
            ok: false
        });
    }

    const requestedModes = normalizeRequestedModes(record['modes']);
    const runnableModes = resolveRunnableModes(
        requestedModes,
        wsUrl !== null,
        snapshotUrl !== null
    );

    if (runnableModes === null) {
        return Object.freeze({
            error: 'No playable stream modes for provided URLs',
            ok: false
        });
    }

    const rawMedia = readNonEmptyString(record['media']);
    const media = rawMedia ? rawMedia.toLowerCase() : DEFAULT_MEDIA;
    const muted =
        typeof record['muted'] === 'boolean' ? record['muted'] : false;
    const showStats =
        typeof record['showStats'] === 'boolean' ? record['showStats'] : false;
    const title = readNonEmptyString(record['title']) ?? '';
    const subtitle = readNonEmptyString(record['subtitle']) ?? '';
    const ringId = readNonEmptyString(record['ringId']);
    const autoCloseSec = normalizeAutoCloseSec(record['autoCloseSec']);

    return Object.freeze({
        ok: true,
        request: Object.freeze({
            autoCloseSec,
            media,
            modes: runnableModes,
            muted,
            ringId,
            showStats,
            snapshotUrl,
            subtitle,
            title,
            wsUrl
        })
    });
}

/**
 * Parse and validate an incoming custom Cast namespace command payload.
 * @param raw - Raw message payload delivered by CAF (object or JSON string).
 * @returns Discriminated ParseCommandResult.
 */
export function parseCustomCommand(raw: unknown): ParseCommandResult {
    let payload: unknown = raw;

    if (typeof raw === 'string') {
        try {
            payload = JSON.parse(raw);
        } catch {
            return Object.freeze({
                error: 'Invalid JSON payload',
                ok: false
            });
        }
    }

    if (!isRecord(payload)) {
        return Object.freeze({
            error: 'Command payload must be a JSON object',
            ok: false
        });
    }

    const commandType = payload['type'];

    switch (commandType) {
        case 'PLAY': {
            const parsedPlay = parsePlayRecord(payload);

            if (!parsedPlay.ok) {
                return parsedPlay;
            }

            return Object.freeze({
                command: Object.freeze({
                    request: parsedPlay.request,
                    type: 'PLAY'
                }),
                ok: true
            });
        }
        case 'STOP':
            return Object.freeze({
                command: Object.freeze({
                    closeReceiver: payload['closeReceiver'] !== false,
                    type: 'STOP'
                }),
                ok: true
            });
        case 'TOGGLE_STATS':
            return Object.freeze({
                command: Object.freeze({
                    enabled:
                        typeof payload['enabled'] === 'boolean'
                            ? payload['enabled']
                            : undefined,
                    type: 'TOGGLE_STATS'
                }),
                ok: true
            });
        case 'SET_MUTED': {
            if (typeof payload['muted'] !== 'boolean') {
                return Object.freeze({
                    error: 'SET_MUTED requires a boolean muted value',
                    ok: false
                });
            }

            return Object.freeze({
                command: Object.freeze({
                    muted: payload['muted'],
                    type: 'SET_MUTED'
                }),
                ok: true
            });
        }
        case 'PING':
            return Object.freeze({
                command: Object.freeze({
                    type: 'PING'
                }),
                ok: true
            });
        default:
            return Object.freeze({
                error: 'Unsupported command type',
                ok: false
            });
    }
}

/**
 * Check whether a string starts with ws:// or wss:// scheme.
 * @param value - Candidate URL string or null.
 * @returns True when trimmed value starts with ws:// or wss://.
 */
function isWebSocketScheme(value: string | null): boolean {
    if (!value) {
        return false;
    }

    const lower = value.trim().toLowerCase();

    return lower.startsWith('ws://') || lower.startsWith('wss://');
}

/**
 * Translate a standard CAF LOAD payload into a PLAY request when it targets go2rtc.
 * Returns null when the LOAD payload does not carry go2rtc customData or a ws(s):// contentId.
 * @param payload - Normalized fields extracted from CAF LoadRequestData.
 * @returns ParsePlayResult when intercepted as a go2rtc load, or null to leave untouched.
 */
export function parseCafLoadPayload(
    payload: CafLoadPayload
): ParsePlayResult | null {
    const custom = isRecord(payload.customData) ? payload.customData : null;
    const hasCustomStreamUrl =
        custom !== null &&
        (custom['wsUrl'] !== undefined || custom['snapshotUrl'] !== undefined);
    const hasWsContentId = isWebSocketScheme(payload.contentId);

    if (!hasCustomStreamUrl && !hasWsContentId) {
        return null;
    }

    const merged: Record<string, unknown> = {
        ...(custom ?? {}),
        type: 'PLAY'
    };

    if (merged['wsUrl'] === undefined && hasWsContentId) {
        merged['wsUrl'] = payload.contentId;
    }

    if (merged['snapshotUrl'] === undefined && payload.metadataImageUrl) {
        merged['snapshotUrl'] = payload.metadataImageUrl;
    }

    if (merged['title'] === undefined && payload.metadataTitle) {
        merged['title'] = payload.metadataTitle;
    }

    if (merged['subtitle'] === undefined && payload.metadataSubtitle) {
        merged['subtitle'] = payload.metadataSubtitle;
    }

    return parsePlayRecord(merged);
}
