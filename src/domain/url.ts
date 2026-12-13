const ALLOWED_HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_WS_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Validate and normalize an HTTP(S) URL string.
 * @param raw - Unknown candidate URL value.
 * @returns Normalized HTTP(S) URL string, or null when missing, malformed, or disallowed.
 */
export function validateHttpUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') {
        return null;
    }

    const trimmed = raw.trim();

    if (trimmed.length === 0) {
        return null;
    }

    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }

    if (!ALLOWED_HTTP_PROTOCOLS.has(parsed.protocol)) {
        return null;
    }

    return parsed.href;
}

/**
 * Validate and normalize a go2rtc WebSocket URL, upgrading http(s): schemes to ws(s):.
 * @param raw - Unknown candidate WebSocket or HTTP URL value.
 * @returns Normalized ws:// or wss:// URL string, or null when invalid or disallowed.
 */
export function normalizeWebSocketUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') {
        return null;
    }

    const trimmed = raw.trim();

    if (trimmed.length === 0) {
        return null;
    }

    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }

    if (!ALLOWED_WS_PROTOCOLS.has(parsed.protocol)) {
        return null;
    }

    if (parsed.protocol === 'http:') {
        parsed.protocol = 'ws:';
    } else if (parsed.protocol === 'https:') {
        parsed.protocol = 'wss:';
    }

    return parsed.href;
}

/**
 * Format an image URL into a safe CSS url("...") value restricted to http/https schemes.
 * @param url - Raw image URL or null.
 * @returns Escaped CSS url("...") value, or empty string when invalid or disallowed.
 */
export function formatSafeCssUrl(url: string | null): string {
    const validated = validateHttpUrl(url);

    if (!validated) {
        return '';
    }

    const escaped = validated.replaceAll('\\', '\\\\').replaceAll('"', '\\"');

    return `url("${escaped}")`;
}
