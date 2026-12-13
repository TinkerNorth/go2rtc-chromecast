import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { extname, join, resolve as resolvePath } from 'node:path';
import type { Duplex } from 'node:stream';
import { expect, type Page, test } from '@playwright/test';

interface RecordedCastMessage {
    readonly message: unknown;
    readonly namespace: string;
    readonly senderId: string | undefined;
}

interface RecordedWsMessage {
    readonly message: unknown;
    readonly raw: string;
    readonly url: string;
}

interface WsServerStats {
    activeConnections: number;
    closedConnections: number;
    readonly messages: RecordedWsMessage[];
    totalConnections: number;
}

interface TestServerHandle {
    readonly close: () => Promise<void>;
    readonly httpBaseUrl: string;
    readonly receiverUrl: string;
    readonly setupUrl: string;
    readonly snapshotUrl: string;
    readonly wsBaseUrl: string;
    readonly wsStats: WsServerStats;
}

interface FallbackTraceSample {
    readonly mjpegVisible: boolean;
    readonly snapshotVisible: boolean;
    readonly statusTone: string;
    readonly videoVisible: boolean;
}

interface E2eCastBridge {
    readonly dispatchCustomMessage: (
        payload: unknown,
        senderId?: string
    ) => void;
    readonly emitReady: () => void;
    readonly emitShutdown: () => void;
    readonly getApplicationStates: () => readonly string[];
    readonly getSentMessages: () => readonly RecordedCastMessage[];
    readonly isStoppedApplication: () => boolean;
    readonly triggerLoadInterceptor: (
        request: Readonly<Record<string, unknown>>
    ) => unknown;
    readonly triggerStopInterceptor: (
        request?: Readonly<Record<string, unknown>>
    ) => unknown;
}

interface PageMonitors {
    readonly consoleErrors: string[];
    readonly externalRequests: string[];
    readonly pageErrors: string[];
}

interface DecodedWsFrame {
    readonly fin: boolean;
    readonly opcode: number;
    readonly payload: Buffer;
}

interface FrameParseResult {
    readonly frames: readonly DecodedWsFrame[];
    readonly remaining: Buffer;
}

declare global {
    interface Window {
        __fallbackTrace?: FallbackTraceSample[];
        __testCast?: E2eCastBridge;
        __xss?: boolean;
    }
}

const DIST_DIR = resolvePath(process.cwd(), 'dist');
const CAF_SDK_URL =
    'https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js';
const GO2RTC_NAMESPACE = 'urn:x-cast:com.tinkernorth.go2rtc';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME_TYPES: Readonly<Record<string, string>> = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
};

const TINY_JPEG_BYTES = Buffer.from(
    [
        '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS',
        'Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJ',
        'CQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy',
        'MjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAA',
        'AAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAA',
        'AAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCwAB//2Q=='
    ].join(''),
    'base64'
);

const CAF_BROWSER_STUB = `
(() => {
    const systemListeners = new Map();
    const customListeners = new Map();
    const interceptors = new Map();
    const sentMessages = [];
    const applicationStates = [];
    let stoppedApplication = false;

    const emitSystem = (type) => {
        for (const fn of [...(systemListeners.get(type) ?? [])]) {
            fn({ type });
        }
    };

    const playerManager = {
        setMessageInterceptor: (type, fn) => {
            if (fn === null) {
                interceptors.delete(type);
            } else {
                interceptors.set(type, fn);
            }
        }
    };

    const context = {
        addCustomMessageListener: (ns, fn) => {
            if (!customListeners.has(ns)) {
                customListeners.set(ns, new Set());
            }
            customListeners.get(ns).add(fn);
        },
        addEventListener: (type, fn) => {
            const types = Array.isArray(type) ? type : [type];
            for (const t of types) {
                if (!systemListeners.has(t)) {
                    systemListeners.set(t, new Set());
                }
                systemListeners.get(t).add(fn);
            }
        },
        getPlayerManager: () => playerManager,
        removeCustomMessageListener: (ns, fn) => {
            customListeners.get(ns)?.delete(fn);
        },
        removeEventListener: (type, fn) => {
            const types = Array.isArray(type) ? type : [type];
            for (const t of types) {
                systemListeners.get(t)?.delete(fn);
            }
        },
        sendCustomMessage: (namespace, senderId, message) => {
            sentMessages.push({ message, namespace, senderId });
        },
        setApplicationState: (statusText) => {
            applicationStates.push(String(statusText));
        },
        start: () => {
            emitSystem('ready');
            return context;
        },
        stop: () => {
            stoppedApplication = true;
        }
    };

    class CastReceiverOptions {}

    window.cast = {
        framework: {
            CastReceiverContext: { getInstance: () => context },
            CastReceiverOptions,
            messages: {
                MessageType: {
                    LOAD: 'LOAD',
                    STOP: 'STOP'
                }
            },
            system: {
                EventType: {
                    READY: 'ready',
                    SHUTDOWN: 'shutdown'
                },
                MessageType: {
                    JSON: 'JSON',
                    STRING: 'STRING'
                }
            }
        }
    };

    window.__testCast = {
        dispatchCustomMessage: (payload, senderId = 'ha-sender') => {
            const listeners = [
                ...(customListeners.get('${GO2RTC_NAMESPACE}') ?? [])
            ];
            for (const fn of listeners) {
                fn({ data: payload, senderId, type: 'message' });
            }
        },
        emitReady: () => {
            emitSystem('ready');
        },
        emitShutdown: () => {
            emitSystem('shutdown');
        },
        getApplicationStates: () => [...applicationStates],
        getSentMessages: () => [...sentMessages],
        isStoppedApplication: () => stoppedApplication,
        triggerLoadInterceptor: (request) => {
            const interceptor = interceptors.get('LOAD');
            return interceptor ? interceptor(request) : request;
        },
        triggerStopInterceptor: (request = { type: 'STOP' }) => {
            const interceptor = interceptors.get('STOP');
            return interceptor ? interceptor(request) : request;
        }
    };
})();
`;

/**
 * Narrow an unknown value to a non-null non-array plain object record.
 * @param value - Candidate value to test.
 * @returns True when value is a plain object record.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Encode an unmasked server-to-client RFC 6455 WebSocket frame.
 * @param opcode - RFC 6455 frame opcode (0x1 text, 0x2 binary, 0x8 close, 0xa pong).
 * @param payload - Raw frame payload bytes.
 * @returns Complete RFC 6455 wire frame buffer.
 */
function encodeWebSocketFrame(opcode: number, payload: Buffer): Buffer {
    const firstByte = 0x80 | (opcode & 0x0f);
    let header: Buffer;

    if (payload.length < 126) {
        header = Buffer.from([firstByte, payload.length]);
    } else if (payload.length < 65_536) {
        header = Buffer.allocUnsafe(4);
        header[0] = firstByte;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = firstByte;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
    }

    return Buffer.concat([header, payload]);
}

/**
 * Decode zero or more complete RFC 6455 WebSocket frames from an accumulated byte buffer.
 * @param buffer - Accumulated inbound socket bytes.
 * @returns Decoded frames along with any trailing incomplete bytes.
 */
function decodeWebSocketFrames(buffer: Buffer): FrameParseResult {
    const frames: DecodedWsFrame[] = [];
    let cursor = 0;

    while (buffer.length - cursor >= 2) {
        const firstByte = buffer[cursor];
        const secondByte = buffer[cursor + 1];

        if (firstByte === undefined || secondByte === undefined) {
            break;
        }

        const fin = (firstByte & 0x80) !== 0;
        const opcode = firstByte & 0x0f;
        const masked = (secondByte & 0x80) !== 0;
        let headerLen = 2;
        let payloadLen = secondByte & 0x7f;

        if (payloadLen === 126) {
            if (buffer.length - cursor < 4) {
                break;
            }

            payloadLen = buffer.readUInt16BE(cursor + 2);
            headerLen = 4;
        } else if (payloadLen === 127) {
            if (buffer.length - cursor < 10) {
                break;
            }

            payloadLen = Number(buffer.readBigUInt64BE(cursor + 2));
            headerLen = 10;
        }

        const maskLen = masked ? 4 : 0;
        const totalLen = headerLen + maskLen + payloadLen;

        if (buffer.length - cursor < totalLen) {
            break;
        }

        const payload = Buffer.allocUnsafe(payloadLen);

        if (masked) {
            const maskStart = cursor + headerLen;
            const dataStart = maskStart + 4;

            for (let i = 0; i < payloadLen; i += 1) {
                payload[i] =
                    (buffer[dataStart + i] ?? 0) ^
                    (buffer[maskStart + (i & 3)] ?? 0);
            }
        } else {
            buffer.copy(payload, 0, cursor + headerLen, cursor + totalLen);
        }

        frames.push({ fin, opcode, payload });
        cursor += totalLen;
    }

    return {
        frames,
        remaining: cursor > 0 ? buffer.subarray(cursor) : buffer
    };
}

/**
 * Write an RFC 6455 frame to a Duplex socket if it is still open and writable.
 * @param socket - Target upgraded TCP socket.
 * @param opcode - RFC 6455 opcode.
 * @param payload - Payload bytes to transmit.
 */
function writeWsFrame(socket: Duplex, opcode: number, payload: Buffer): void {
    if (!socket.destroyed && socket.writable) {
        socket.write(encodeWebSocketFrame(opcode, payload));
    }
}

/**
 * Handle a parsed go2rtc JSON command received over the mock WebSocket endpoint.
 * @param socket - Connected RFC 6455 Duplex socket.
 * @param parsedUrl - Parsed HTTP upgrade request URL.
 * @param raw - Raw UTF-8 text frame content.
 * @param wsStats - Shared WebSocket server statistics object.
 */
function handleWsTextMessage(
    socket: Duplex,
    parsedUrl: URL,
    raw: string,
    wsStats: WsServerStats
): void {
    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        parsed = null;
    }

    wsStats.messages.push({
        message: parsed,
        raw,
        url: `${parsedUrl.pathname}${parsedUrl.search}`
    });

    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
        return;
    }

    const mode = parsedUrl.searchParams.get('mode');
    const msgType = parsed['type'];

    if (msgType === 'mjpeg') {
        writeWsFrame(socket, 0x2, TINY_JPEG_BYTES);

        return;
    }

    if (msgType === 'mse' && mode === 'fail-mse') {
        writeWsFrame(
            socket,
            0x1,
            Buffer.from(
                JSON.stringify({
                    type: 'error',
                    value: 'mse: unsupported'
                }),
                'utf8'
            )
        );

        return;
    }

    if (msgType === 'mse' && mode === 'diagnostic') {
        writeWsFrame(
            socket,
            0x1,
            Buffer.from(
                JSON.stringify({
                    type: 'mse',
                    value: 'video/mp4; codecs="avc1.640029,mp4a.40.2"'
                }),
                'utf8'
            )
        );
    }
}

/**
 * Perform an RFC 6455 WebSocket upgrade and bind frame decoding for /api/ws.
 * @param req - Incoming HTTP upgrade request.
 * @param socket - Raw network Duplex stream.
 * @param head - First packet of the upgraded stream, if already buffered.
 * @param activeSockets - Set tracking open upgraded sockets for clean server shutdown.
 * @param wsStats - Shared WebSocket statistics recorder.
 */
function handleWebSocketUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    activeSockets: Set<Duplex>,
    wsStats: WsServerStats
): void {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (parsedUrl.pathname !== '/api/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();

        return;
    }

    const wsKey = req.headers['sec-websocket-key'];

    if (typeof wsKey !== 'string' || wsKey.length === 0) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();

        return;
    }

    const accept = createHash('sha1')
        .update(`${wsKey}${WS_GUID}`)
        .digest('base64');

    socket.write(
        [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '',
            ''
        ].join('\r\n')
    );

    activeSockets.add(socket);
    wsStats.totalConnections += 1;
    wsStats.activeConnections += 1;

    let buffer: Buffer = Buffer.alloc(0);
    let closed = false;
    let pendingOpcode = 0;
    const fragments: Buffer[] = [];

    const markClosed = (): void => {
        if (closed) {
            return;
        }

        closed = true;
        activeSockets.delete(socket);
        wsStats.activeConnections = Math.max(0, wsStats.activeConnections - 1);
        wsStats.closedConnections += 1;
    };

    const consumeBytes = (chunk: Buffer): void => {
        if (chunk.length === 0) {
            return;
        }

        buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;

        const { frames, remaining } = decodeWebSocketFrames(buffer);

        buffer = remaining;

        for (const frame of frames) {
            if (frame.opcode === 0x8) {
                writeWsFrame(socket, 0x8, frame.payload.subarray(0, 2));
                socket.end();

                return;
            }

            if (frame.opcode === 0x9) {
                writeWsFrame(socket, 0xa, frame.payload);
                continue;
            }

            if (frame.opcode === 0xa) {
                continue;
            }

            if (frame.opcode !== 0x0) {
                pendingOpcode = frame.opcode;
                fragments.length = 0;
            }

            fragments.push(frame.payload);

            if (frame.fin) {
                const assembled =
                    fragments.length === 1
                        ? (fragments[0] ?? Buffer.alloc(0))
                        : Buffer.concat(fragments);

                fragments.length = 0;

                if (pendingOpcode === 0x1) {
                    handleWsTextMessage(
                        socket,
                        parsedUrl,
                        assembled.toString('utf8'),
                        wsStats
                    );
                }
            }
        }
    };

    socket.on('error', () => {
        socket.destroy();
    });
    socket.on('close', markClosed);
    socket.on('data', consumeBytes);

    if (head.length > 0) {
        consumeBytes(head);
    }
}

/**
 * Start an ephemeral 127.0.0.1 HTTP + RFC 6455 WebSocket server serving the compiled dist/ bundle.
 * @returns Running TestServerHandle with receiver/setup URLs and WebSocket telemetry.
 */
async function startTestServer(): Promise<TestServerHandle> {
    const activeSockets = new Set<Duplex>();
    const wsStats: WsServerStats = {
        activeConnections: 0,
        closedConnections: 0,
        messages: [],
        totalConnections: 0
    };

    const server: Server = createServer((req, res) => {
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const { pathname } = parsedUrl;

        if (pathname === '/' || pathname === '/index.html') {
            const html = readFileSync(
                join(DIST_DIR, 'index.html'),
                'utf8'
            ).replace(CAF_SDK_URL, '/caf-stub.js');

            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8'
            });
            res.end(html);

            return;
        }

        if (pathname === '/setup.html') {
            const html = readFileSync(join(DIST_DIR, 'setup.html'), 'utf8');

            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8'
            });
            res.end(html);

            return;
        }

        if (pathname === '/caf-stub.js') {
            res.writeHead(200, {
                'Content-Type': 'application/javascript; charset=utf-8'
            });
            res.end(CAF_BROWSER_STUB);

            return;
        }

        if (pathname === '/snapshot.jpg') {
            res.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
                'Content-Type': 'image/jpeg'
            });
            res.end(TINY_JPEG_BYTES);

            return;
        }

        const relPath = pathname.replace(/^\/+/, '');
        const fullPath = resolvePath(DIST_DIR, relPath);

        if (!fullPath.startsWith(`${DIST_DIR}/`)) {
            res.writeHead(404);
            res.end('Not found');

            return;
        }

        try {
            const bytes = readFileSync(fullPath);
            const ext = extname(fullPath);

            res.writeHead(200, {
                'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream'
            });
            res.end(bytes);
        } catch {
            res.writeHead(404);
            res.end('Not found');
        }
    });

    server.on('upgrade', (req, socket, head) => {
        handleWebSocketUpgrade(req, socket, head, activeSockets, wsStats);
    });

    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve();
        });
    });

    const address = server.address();

    if (!address || typeof address === 'string') {
        throw new Error('Failed to bind E2E HTTP/WebSocket server');
    }

    const httpBaseUrl = `http://127.0.0.1:${address.port}`;
    const wsBaseUrl = `ws://127.0.0.1:${address.port}/api/ws`;

    return {
        close: (): Promise<void> =>
            new Promise<void>((resolve) => {
                for (const socket of activeSockets) {
                    socket.destroy();
                }

                activeSockets.clear();
                server.closeAllConnections();
                server.close(() => {
                    resolve();
                });
            }),
        httpBaseUrl,
        receiverUrl: `${httpBaseUrl}/`,
        setupUrl: `${httpBaseUrl}/setup.html`,
        snapshotUrl: `${httpBaseUrl}/snapshot.jpg`,
        wsBaseUrl,
        wsStats
    };
}

/**
 * Attach console error, uncaught page error, and external network request monitors to a Playwright Page.
 * @param page - Playwright Page instance under test.
 * @returns Live PageMonitors collections.
 */
function attachPageMonitors(page: Page): PageMonitors {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
        }
    });

    page.on('pageerror', (error) => {
        pageErrors.push(error.message);
    });

    page.on('request', (req) => {
        const reqUrl = req.url();

        if (
            !reqUrl.startsWith('http://127.0.0.1:') &&
            !reqUrl.startsWith('ws://127.0.0.1:') &&
            !reqUrl.startsWith('blob:') &&
            !reqUrl.startsWith('data:')
        ) {
            externalRequests.push(reqUrl);
        }
    });

    return {
        consoleErrors,
        externalRequests,
        pageErrors
    };
}

test('waiting screen renders cleanly with zero external requests and zero console or page errors', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });
        await page.waitForFunction(() => {
            const logo = document.getElementById('waiting-logo');

            return (
                logo instanceof HTMLImageElement &&
                logo.complete &&
                logo.naturalWidth > 0
            );
        });

        const state = await page.evaluate(() => {
            const logo = document.getElementById('waiting-logo');
            const waiting = document.getElementById('waiting-screen');
            const stage = document.getElementById('stage');
            const hud = document.getElementById('hud-top');
            const clock = document.getElementById('waiting-clock');

            window.__testCast?.emitReady();

            return {
                bodyClass: document.body.className,
                clockText: clock?.textContent ?? '',
                hudHidden: hud?.classList.contains('d-none') ?? false,
                logoWidth:
                    logo instanceof HTMLImageElement ? logo.naturalWidth : 0,
                stageHidden: stage?.classList.contains('d-none') ?? false,
                waitingHidden: waiting?.classList.contains('d-none') ?? true,
                waitingTitle:
                    document.querySelector('.waitingTitle')?.textContent ?? ''
            };
        });

        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
        expect(state.bodyClass).toBe('waiting');
        expect(state.waitingHidden).toBe(false);
        expect(state.stageHidden).toBe(true);
        expect(state.hudHidden).toBe(true);
        expect(state.clockText).toMatch(/^\d{2}:\d{2}$/);
        expect(state.waitingTitle).toBe('go2rtc Cast');
        expect(state.logoWidth).toBeGreaterThan(0);
    } finally {
        await server.close();
    }
});

test('PLAY renders title, subtitle, live MJPEG frame, LIVE badge, hides waiting screen, and PING replies with STATUS', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        await page.evaluate(
            ({ snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mjpeg', 'snapshot'],
                    ringId: 'ring-front-door',
                    snapshotUrl,
                    subtitle: 'Person detected',
                    title: 'Front Door',
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=front_door`
            }
        );

        await page.waitForFunction(() => {
            const badge = document.getElementById('status-badge');
            const mjpeg = document.getElementById('mjpeg-view');
            const snapshot = document.getElementById('snapshot-layer');

            return (
                badge?.getAttribute('data-tone') === 'live' &&
                mjpeg instanceof HTMLImageElement &&
                mjpeg.classList.contains('isVisible') &&
                mjpeg.naturalWidth > 0 &&
                snapshot instanceof HTMLImageElement &&
                snapshot.naturalWidth > 0
            );
        });

        const liveState = await page.evaluate(() => {
            const mjpeg = document.getElementById('mjpeg-view');
            const snapshot = document.getElementById('snapshot-layer');
            const badge = document.getElementById('status-badge');
            const waiting = document.getElementById('waiting-screen');
            const subtitle = document.getElementById('camera-subtitle');

            return {
                badgeText: badge?.textContent ?? '',
                badgeTone: badge?.getAttribute('data-tone') ?? '',
                bodyClass: document.body.className,
                mjpegHeight:
                    mjpeg instanceof HTMLImageElement ? mjpeg.naturalHeight : 0,
                mjpegWidth:
                    mjpeg instanceof HTMLImageElement ? mjpeg.naturalWidth : 0,
                sentBeforePing:
                    window.__testCast?.getSentMessages().length ?? 0,
                snapshotWidth:
                    snapshot instanceof HTMLImageElement
                        ? snapshot.naturalWidth
                        : 0,
                subtitleHidden: subtitle?.classList.contains('d-none') ?? true,
                subtitleText: subtitle?.textContent ?? '',
                titleText:
                    document.getElementById('camera-title')?.textContent ?? '',
                waitingHidden: waiting?.classList.contains('d-none') ?? false
            };
        });

        expect(liveState.bodyClass).toBe('active');
        expect(liveState.waitingHidden).toBe(true);
        expect(liveState.titleText).toBe('Front Door');
        expect(liveState.subtitleHidden).toBe(false);
        expect(liveState.subtitleText).toBe('Person detected');
        expect(liveState.badgeTone).toBe('live');
        expect(liveState.badgeText).toBe('LIVE');
        expect(liveState.mjpegWidth).toBeGreaterThan(0);
        expect(liveState.mjpegHeight).toBeGreaterThan(0);
        expect(liveState.snapshotWidth).toBeGreaterThan(0);

        const pingReplies = await page.evaluate((beforeCount: number) => {
            window.__testCast?.dispatchCustomMessage({ type: 'PING' });

            return (window.__testCast?.getSentMessages() ?? []).slice(
                beforeCount
            );
        }, liveState.sentBeforePing);

        expect(pingReplies).toHaveLength(1);
        expect(pingReplies[0]?.namespace).toBe(GO2RTC_NAMESPACE);
        expect(pingReplies[0]?.message).toMatchObject({
            activeMode: 'mjpeg',
            phase: 'live',
            ringId: 'ring-front-door',
            title: 'Front Door',
            type: 'STATUS'
        });

        expect(
            server.wsStats.messages.some(
                (entry) =>
                    isRecord(entry.message) && entry.message['type'] === 'mjpeg'
            )
        ).toBe(true);
        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('surgical fallback degrades MSE to MJPEG seamlessly while keeping snapshot visible without a black screen', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        await page.evaluate(() => {
            const trace: FallbackTraceSample[] = [];

            window.__fallbackTrace = trace;

            const recordSample = (): void => {
                const stage = document.getElementById('stage');

                if (!stage || stage.classList.contains('d-none')) {
                    return;
                }

                const snapshot = document.getElementById('snapshot-layer');
                const mjpeg = document.getElementById('mjpeg-view');
                const video = document.getElementById('live-video');
                const badge = document.getElementById('status-badge');

                trace.push({
                    mjpegVisible:
                        mjpeg?.classList.contains('isVisible') ?? false,
                    snapshotVisible:
                        snapshot?.classList.contains('isVisible') ?? false,
                    statusTone: badge?.getAttribute('data-tone') ?? '',
                    videoVisible:
                        video?.classList.contains('isVisible') ?? false
                });
            };

            const observer = new MutationObserver(() => {
                recordSample();
            });

            for (const id of [
                'stage',
                'snapshot-layer',
                'mjpeg-view',
                'live-video',
                'status-badge'
            ]) {
                const el = document.getElementById(id);

                if (el) {
                    observer.observe(el, {
                        attributeFilter: ['class', 'data-tone'],
                        attributes: true
                    });
                }
            }
        });

        await page.evaluate(
            ({ snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mse', 'mjpeg', 'snapshot'],
                    ringId: 'ring-fallback',
                    snapshotUrl,
                    subtitle: 'Fallback check',
                    title: 'Driveway',
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?mode=fail-mse&src=driveway`
            }
        );

        await page.waitForFunction(() => {
            const badge = document.getElementById('status-badge');
            const mjpeg = document.getElementById('mjpeg-view');
            const snapshot = document.getElementById('snapshot-layer');

            return (
                badge?.getAttribute('data-tone') === 'live' &&
                mjpeg instanceof HTMLImageElement &&
                mjpeg.classList.contains('isVisible') &&
                mjpeg.naturalWidth > 0 &&
                snapshot instanceof HTMLImageElement &&
                snapshot.naturalWidth > 0
            );
        });

        await expect.poll(() => server.wsStats.activeConnections).toBe(1);
        await expect.poll(() => server.wsStats.closedConnections).toBe(1);

        const result = await page.evaluate(() => ({
            badgeText:
                document.getElementById('status-badge')?.textContent ?? '',
            sentMessages: window.__testCast?.getSentMessages() ?? [],
            trace: window.__fallbackTrace ?? []
        }));

        expect(result.badgeText).toBe('LIVE');
        expect(
            server.wsStats.messages.some(
                (entry) =>
                    isRecord(entry.message) && entry.message['type'] === 'mse'
            )
        ).toBe(true);
        expect(
            server.wsStats.messages.some(
                (entry) =>
                    isRecord(entry.message) && entry.message['type'] === 'mjpeg'
            )
        ).toBe(true);
        expect(
            result.trace.some(
                (sample) =>
                    sample.statusTone === 'connecting' && sample.snapshotVisible
            )
        ).toBe(true);
        expect(
            result.trace.some(
                (sample) =>
                    sample.statusTone === 'reconnecting' &&
                    sample.snapshotVisible
            )
        ).toBe(true);
        expect(
            result.trace.some(
                (sample) => sample.statusTone === 'live' && sample.mjpegVisible
            )
        ).toBe(true);
        expect(
            result.trace.every(
                (sample) =>
                    sample.snapshotVisible ||
                    sample.mjpegVisible ||
                    sample.videoVisible
            )
        ).toBe(true);

        const latestStatus = result.sentMessages.at(-1);

        expect(latestStatus?.namespace).toBe(GO2RTC_NAMESPACE);
        expect(latestStatus?.message).toMatchObject({
            activeMode: 'mjpeg',
            phase: 'live',
            ringId: 'ring-fallback',
            title: 'Driveway',
            type: 'STATUS'
        });

        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('rapid camera switch cleanly closes the first WebSocket and switches stream without leaked connections', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        await page.evaluate(
            ({ snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mjpeg', 'snapshot'],
                    ringId: 'ring-1',
                    snapshotUrl,
                    subtitle: 'Ring event',
                    title: 'Front Door',
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=front_door`
            }
        );

        await page.waitForFunction(
            () =>
                document.getElementById('camera-title')?.textContent ===
                    'Front Door' &&
                document
                    .getElementById('status-badge')
                    ?.getAttribute('data-tone') === 'live'
        );

        await expect.poll(() => server.wsStats.activeConnections).toBe(1);

        await page.evaluate(
            ({ snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mjpeg', 'snapshot'],
                    ringId: 'ring-2',
                    snapshotUrl,
                    subtitle: 'Motion detected',
                    title: 'Garage',
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=garage`
            }
        );

        await page.waitForFunction(() => {
            const title = document.getElementById('camera-title')?.textContent;
            const badge = document.getElementById('status-badge');
            const mjpeg = document.getElementById('mjpeg-view');

            return (
                title === 'Garage' &&
                badge?.getAttribute('data-tone') === 'live' &&
                mjpeg instanceof HTMLImageElement &&
                mjpeg.naturalWidth > 0
            );
        });

        await expect.poll(() => server.wsStats.totalConnections).toBe(2);
        await expect.poll(() => server.wsStats.closedConnections).toBe(1);
        await expect.poll(() => server.wsStats.activeConnections).toBe(1);

        const switchState = await page.evaluate(() => {
            const before = window.__testCast?.getSentMessages().length ?? 0;

            window.__testCast?.dispatchCustomMessage({ type: 'PING' });

            return {
                latestStatus: window.__testCast?.getSentMessages()[before],
                subtitle:
                    document.getElementById('camera-subtitle')?.textContent ??
                    '',
                title:
                    document.getElementById('camera-title')?.textContent ?? ''
            };
        });

        expect(switchState.title).toBe('Garage');
        expect(switchState.subtitle).toBe('Motion detected');
        expect(switchState.latestStatus?.message).toMatchObject({
            activeMode: 'mjpeg',
            phase: 'live',
            ringId: 'ring-2',
            title: 'Garage',
            type: 'STATUS'
        });
        expect(
            server.wsStats.messages.some((entry) =>
                entry.url.includes('src=front_door')
            )
        ).toBe(true);
        expect(
            server.wsStats.messages.some((entry) =>
                entry.url.includes('src=garage')
            )
        ).toBe(true);
        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('TOGGLE_STATS displays the 6-line overlay and STOP closes the WebSocket and triggers stopApplication()', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        await page.evaluate(
            ({ snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mjpeg', 'snapshot'],
                    ringId: 'ring-stats',
                    snapshotUrl,
                    title: 'Patio',
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=patio`
            }
        );

        await page.waitForFunction(
            () =>
                document
                    .getElementById('status-badge')
                    ?.getAttribute('data-tone') === 'live'
        );

        await expect.poll(() => server.wsStats.activeConnections).toBe(1);

        const statsCheck = await page.evaluate(() => {
            const overlay = document.getElementById('stats-overlay');
            const hiddenBefore = overlay?.classList.contains('d-none') ?? false;

            window.__testCast?.dispatchCustomMessage({ type: 'TOGGLE_STATS' });

            return {
                hiddenAfter: overlay?.classList.contains('d-none') ?? true,
                hiddenBefore,
                text: overlay?.textContent ?? ''
            };
        });

        const statsLines = statsCheck.text.split('\n');

        expect(statsCheck.hiddenBefore).toBe(true);
        expect(statsCheck.hiddenAfter).toBe(false);
        expect(statsLines).toHaveLength(6);
        expect(statsLines[0]).toBe('Mode: MJPEG');
        expect(statsLines[1]).toBe('Codec: MJPEG');
        expect(statsLines[2]).toBe('Resolution: 1x1');
        expect(statsLines[3]).toMatch(/^Latency \/ Buffer: \d+ ms \/ --$/);
        expect(statsLines[4]).toBe('Reconnects: 0');
        expect(statsLines[5]).toMatch(/^Version: \S+/);

        const afterStop = await page.evaluate(() => {
            window.__testCast?.dispatchCustomMessage({ type: 'STOP' });

            return {
                bodyClass: document.body.className,
                stoppedApplication:
                    window.__testCast?.isStoppedApplication() ?? false,
                waitingHidden:
                    document
                        .getElementById('waiting-screen')
                        ?.classList.contains('d-none') ?? true
            };
        });

        expect(afterStop.stoppedApplication).toBe(true);
        expect(afterStop.bodyClass).toBe('waiting');
        expect(afterStop.waitingHidden).toBe(false);

        await expect.poll(() => server.wsStats.activeConnections).toBe(0);
        await expect.poll(() => server.wsStats.closedConnections).toBe(1);

        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('CAF LOAD interceptor starts playback and Cast SHUTDOWN cleanly closes active WebSockets', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        const interceptorReturn = await page.evaluate(
            ({ snapshotUrl, wsUrl }) =>
                window.__testCast?.triggerLoadInterceptor({
                    media: {
                        contentId: wsUrl,
                        customData: {
                            modes: ['mjpeg', 'snapshot'],
                            ringId: 'ring-shutdown'
                        },
                        metadata: {
                            images: [{ url: snapshotUrl }],
                            subtitle: 'Via CAF LOAD',
                            title: 'Backyard'
                        }
                    }
                }),
            {
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=backyard`
            }
        );

        expect(interceptorReturn).toBeNull();

        await page.waitForFunction(
            () =>
                document.getElementById('camera-title')?.textContent ===
                    'Backyard' &&
                document
                    .getElementById('status-badge')
                    ?.getAttribute('data-tone') === 'live'
        );

        await expect.poll(() => server.wsStats.activeConnections).toBe(1);

        await page.evaluate(() => {
            window.__testCast?.emitShutdown();
        });

        await expect.poll(() => server.wsStats.activeConnections).toBe(0);
        await expect.poll(() => server.wsStats.closedConnections).toBe(1);

        const afterShutdown = await page.evaluate(() => ({
            bodyClass: document.body.className,
            waitingHidden:
                document
                    .getElementById('waiting-screen')
                    ?.classList.contains('d-none') ?? true
        }));

        expect(afterShutdown.bodyClass).toBe('waiting');
        expect(afterShutdown.waitingHidden).toBe(false);
        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('XSS payloads in PLAY title and subtitle render safely as plain text without script execution', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);
    const xssPayload = '<img src=x onerror="window.__xss=true">';

    try {
        await page.goto(server.receiverUrl, { waitUntil: 'networkidle' });

        await page.evaluate(
            ({ payload, snapshotUrl, wsUrl }) => {
                window.__testCast?.dispatchCustomMessage({
                    modes: ['mjpeg', 'snapshot'],
                    snapshotUrl,
                    subtitle: payload,
                    title: payload,
                    type: 'PLAY',
                    wsUrl
                });
            },
            {
                payload: xssPayload,
                snapshotUrl: server.snapshotUrl,
                wsUrl: `${server.wsBaseUrl}?src=xss_check`
            }
        );

        await page.waitForFunction(
            () =>
                document
                    .getElementById('status-badge')
                    ?.getAttribute('data-tone') === 'live'
        );

        const xssCheck = await page.evaluate(() => ({
            subtitleHtmlImages: document.querySelectorAll(
                '#camera-subtitle img'
            ).length,
            subtitleText:
                document.getElementById('camera-subtitle')?.textContent ?? '',
            titleHtmlImages:
                document.querySelectorAll('#camera-title img').length,
            titleText:
                document.getElementById('camera-title')?.textContent ?? '',
            xssGlobal: window.__xss
        }));

        expect(xssCheck.xssGlobal).toBeUndefined();
        expect(xssCheck.titleText).toBe(xssPayload);
        expect(xssCheck.subtitleText).toBe(xssPayload);
        expect(xssCheck.titleHtmlImages).toBe(0);
        expect(xssCheck.subtitleHtmlImages).toBe(0);
        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});

test('setup.html makes zero external requests, updates go2rtc_cast.cast YAML dynamically, and completes WS diagnostic with data-status=ok', async ({
    page
}) => {
    const server = await startTestServer();
    const monitors = attachPageMonitors(page);

    try {
        await page.goto(server.setupUrl, { waitUntil: 'networkidle' });

        expect(monitors.externalRequests).toStrictEqual([]);

        await expect(page.locator('#hosted-app-id')).toHaveText('02028A0F');
        await expect(page.locator('#hacs-install-link')).toHaveAttribute(
            'href',
            'https://my.home-assistant.io/redirect/hacs_repository/?owner=TinkerNorth&repository=go2rtc-chromecast&category=integration'
        );
        await expect(page.locator('#ha-config-flow-link')).toHaveAttribute(
            'href',
            'https://my.home-assistant.io/redirect/config_flow_start/?domain=go2rtc_cast'
        );

        const initialYaml =
            (await page.locator('#yaml-output').textContent()) ?? '';

        expect(initialYaml).toContain('action: go2rtc_cast.cast');
        expect(initialYaml).toContain(
            "entity_id: 'media_player.living_room_tv'"
        );
        expect(initialYaml).toContain("stream: 'front_door'");

        await page.fill('#input-media-player', 'media_player.office_tv');
        await page.fill('#input-camera-title', 'Side Gate');
        await page.fill('#input-stream-name', 'side_gate');
        await page.fill('#input-auto-close', '60');
        await page.check('#input-muted');
        await page.check('#input-show-stats');

        const updatedYaml =
            (await page.locator('#yaml-output').textContent()) ?? '';

        expect(updatedYaml).toContain('action: go2rtc_cast.cast');
        expect(updatedYaml).toContain("entity_id: 'media_player.office_tv'");
        expect(updatedYaml).toContain("stream: 'side_gate'");
        expect(updatedYaml).toContain("title: 'Side Gate'");
        expect(updatedYaml).toContain('auto_close_sec: 60');
        expect(updatedYaml).toContain('muted: true');
        expect(updatedYaml).toContain('show_stats: true');

        await page.fill(
            '#diagnostic-ws-url',
            `${server.wsBaseUrl}?mode=diagnostic&src=side_gate`
        );
        await page.click('#run-diagnostic-btn');

        const diagnosticResult = page.locator('#diagnostic-result');

        await expect(diagnosticResult).toHaveAttribute('data-status', 'ok');

        const diagnosticText = (await diagnosticResult.textContent()) ?? '';

        expect(diagnosticText).toContain('Connected in');
        expect(diagnosticText).toContain('avc1.640029, mp4a.40.2');

        await expect.poll(() => server.wsStats.activeConnections).toBe(0);
        await expect.poll(() => server.wsStats.closedConnections).toBe(1);

        expect(monitors.externalRequests).toStrictEqual([]);
        expect(monitors.consoleErrors).toStrictEqual([]);
        expect(monitors.pageErrors).toStrictEqual([]);
    } finally {
        await server.close();
    }
});
