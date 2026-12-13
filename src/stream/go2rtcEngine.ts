import {
    computeMseLiveAdjustment,
    extractCodecLabelFromMime,
    MseStagingQueue,
    selectSupportedMseCodecs
} from './mseBuffer';
import type {
    Go2rtcBrowserApis,
    IceCandidateLike,
    MediaSourceHandle,
    MediaSourceLike,
    MediaStreamLike,
    PeerConnectionLike,
    SourceBufferLike,
    StreamEngineCallbacks,
    StreamEnginePort,
    StreamMediaElements,
    StreamStartOptions,
    WebSocketLike
} from './types';

const WS_OPEN_STATE = 1;

const WEBRTC_CONFIG: RTCConfiguration = {
    bundlePolicy: 'max-bundle',
    iceServers: [
        {
            urls: [
                'stun:stun.cloudflare.com:3478',
                'stun:stun.l.google.com:19302'
            ]
        }
    ]
};

interface MediaSourceConstructorLike {
    isTypeSupported: (mimeType: string) => boolean;
    new (): MediaSourceLike;
}

/**
 * Narrow an unknown global property to a MediaSource-compatible constructor.
 * @param candidate - Global constructor candidate.
 * @returns True when candidate is a constructor with static isTypeSupported.
 */
function isMediaSourceConstructor(
    candidate: unknown
): candidate is MediaSourceConstructorLike {
    if (typeof candidate !== 'function') {
        return false;
    }

    const isTypeSupported: unknown = Reflect.get(candidate, 'isTypeSupported');

    return typeof isTypeSupported === 'function';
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
 * Parse a JSON string delivered over a go2rtc WebSocket into a typed message object.
 * @param raw - Raw string frame from WebSocket message event.
 * @returns Parsed record with type and optional string value, or null on invalid JSON.
 */
function parseGo2rtcJson(
    raw: string
): { readonly type: string; readonly value: string } | null {
    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }

    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
        return null;
    }

    const value = typeof parsed['value'] === 'string' ? parsed['value'] : '';

    return {
        type: parsed['type'],
        value
    };
}

/**
 * Extract normalized media codec names from a WebRTC SDP answer.
 * @param sdp - Remote SDP answer string.
 * @returns Comma-separated codec names (for example "H264, OPUS") or null when none detected.
 */
export function extractWebRtcCodecsFromSdp(sdp: string): string | null {
    const matches = sdp.matchAll(
        /a=rtpmap:\d+\s+(H265|H264|VP9|VP8|AV1|opus|PCMU|PCMA|MPEG4-GENERIC)\/\d+/gi
    );
    const seen = new Set<string>();
    const codecs: string[] = [];

    for (const match of matches) {
        const name = match[1]?.toUpperCase();

        if (name && !seen.has(name)) {
            seen.add(name);
            codecs.push(name);
        }
    }

    return codecs.length > 0 ? codecs.join(', ') : null;
}

/**
 * Determine whether an RTCIceCandidate uses UDP transport.
 * @param candidate - Browser RTCIceCandidate object.
 * @returns True when the candidate uses UDP.
 */
function isUdpCandidate(candidate: IceCandidateLike): boolean {
    if (candidate.protocol?.toLowerCase() === 'udp') {
        return true;
    }

    return (
        typeof candidate.candidate === 'string' &&
        candidate.candidate.toLowerCase().includes(' udp ')
    );
}

/**
 * Return true when a video.play() rejection is a benign AbortError from rapid source/track updates.
 * @param error - Unknown rejection value from HTMLMediaElement.play().
 * @returns True when error is an AbortError.
 */
function isAbortPlayError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'name') === 'AbortError'
    );
}

/**
 * Attempt to play an HTMLVideoElement, automatically retrying muted when autoplay is blocked.
 * Ignores benign AbortError rejections and never mutates video state after the attempt is superseded.
 * @param video - Target video element.
 * @param isCurrentAttempt - Guard returning true while the owning stream attempt is still active.
 */
async function safePlayVideo(
    video: HTMLVideoElement,
    isCurrentAttempt: () => boolean
): Promise<void> {
    try {
        await video.play();
    } catch (error: unknown) {
        if (!isCurrentAttempt() || isAbortPlayError(error) || video.muted) {
            return;
        }

        video.muted = true;

        try {
            await video.play();
        } catch {
            return;
        }
    }
}

/**
 * Assign srcObject on an HTMLVideoElement without type assertions.
 * @param video - Target video element.
 * @param source - MediaProvider, ManagedMediaSource, or null.
 */
function setVideoSrcObject(
    video: HTMLVideoElement,
    source: MediaProvider | MediaSourceLike | null
): void {
    Reflect.set(video, 'srcObject', source);
}

/**
 * Return a positive dimension value or null when zero/unavailable.
 * @param value - Measured media dimension in pixels.
 * @returns Positive pixel count or null.
 */
function positiveOrNull(value: number): number | null {
    return value > 0 ? value : null;
}

/**
 * Send a JSON-encoded command object over an open WebSocket.
 * @param ws - Active WebSocketLike instance.
 * @param payload - Serializable command payload.
 */
function sendWsJson(
    ws: WebSocketLike,
    payload: Readonly<Record<string, string>>
): void {
    if (ws.readyState === WS_OPEN_STATE) {
        ws.send(JSON.stringify(payload));
    }
}

/**
 * Create default browser API adapters preferring ManagedMediaSource when available.
 * @returns Frozen Go2rtcBrowserApis backed by standard browser globals.
 */
export function createDefaultBrowserApis(): Go2rtcBrowserApis {
    return Object.freeze({
        createMediaSource: (): MediaSourceHandle | null => {
            const managedCtor: unknown = Reflect.get(
                globalThis,
                'ManagedMediaSource'
            );

            if (isMediaSourceConstructor(managedCtor)) {
                return Object.freeze({
                    isManaged: true,
                    isTypeSupported: (mimeType: string): boolean =>
                        managedCtor.isTypeSupported(mimeType),
                    mediaSource: new managedCtor()
                });
            }

            const standardCtor: unknown = Reflect.get(
                globalThis,
                'MediaSource'
            );

            if (isMediaSourceConstructor(standardCtor)) {
                return Object.freeze({
                    isManaged: false,
                    isTypeSupported: (mimeType: string): boolean =>
                        standardCtor.isTypeSupported(mimeType),
                    mediaSource: new standardCtor()
                });
            }

            return null;
        },
        createMediaStream: (): MediaProvider & MediaStreamLike =>
            new MediaStream(),
        createObjectUrl: (object: Blob | MediaSourceLike): string =>
            URL.createObjectURL(object as Blob | MediaSource),
        createPeerConnection: (
            config: RTCConfiguration
        ): PeerConnectionLike | null => {
            if (typeof RTCPeerConnection !== 'function') {
                return null;
            }

            return new RTCPeerConnection(config);
        },
        createWebSocket: (url: string): WebSocketLike => new WebSocket(url),
        nowMs: (): number => Date.now(),
        revokeObjectUrl: (url: string): void => {
            URL.revokeObjectURL(url);
        }
    });
}

/**
 * Create the zero-dependency go2rtc streaming engine supporting MSE, WebRTC, WebRTC/TCP, MJPEG, and Snapshot.
 * @param elements - Target HTMLVideoElement and HTMLImageElements for live, MJPEG, and snapshot layers.
 * @param overrides - Optional partial Go2rtcBrowserApis overrides for deterministic unit testing.
 * @returns Frozen StreamEnginePort.
 */
export function createGo2rtcEngine(
    elements: StreamMediaElements,
    overrides?: Partial<Go2rtcBrowserApis>
): StreamEnginePort {
    const apis: Go2rtcBrowserApis = Object.freeze({
        ...createDefaultBrowserApis(),
        ...overrides
    });

    let activeAttemptId = 0;
    let activeMjpegUrl: string | null = null;
    let activeMseUrl: string | null = null;
    let activePc: PeerConnectionLike | null = null;
    let activeWs: WebSocketLike | null = null;
    let cleanupListeners: (() => void)[] = [];
    let pendingMjpegUrl: string | null = null;

    /**
     * Revoke any active MSE and MJPEG object URLs cleanly.
     */
    function revokeAllObjectUrls(): void {
        if (activeMseUrl !== null) {
            apis.revokeObjectUrl(activeMseUrl);
            activeMseUrl = null;
        }

        if (activeMjpegUrl !== null) {
            apis.revokeObjectUrl(activeMjpegUrl);
            activeMjpegUrl = null;
        }

        if (pendingMjpegUrl !== null) {
            apis.revokeObjectUrl(pendingMjpegUrl);
            pendingMjpegUrl = null;
        }
    }

    /**
     * Immediately stop and release every active socket, peer connection, listener, and object URL.
     */
    function stop(): void {
        activeAttemptId += 1;

        for (const cleanup of cleanupListeners) {
            cleanup();
        }

        cleanupListeners = [];

        if (activeWs !== null) {
            const ws = activeWs;

            activeWs = null;
            ws.close();
        }

        if (activePc !== null) {
            const pc = activePc;

            activePc = null;

            for (const receiver of pc.getReceivers()) {
                receiver.track?.stop();
            }

            pc.close();
        }

        revokeAllObjectUrls();

        elements.video.pause();
        elements.video.playbackRate = 1;
        setVideoSrcObject(elements.video, null);
        elements.video.removeAttribute('src');
        elements.video.load();
        elements.mjpegImg.removeAttribute('src');
    }

    /**
     * Register a DOM event listener that is automatically removed on stop().
     * @param target - DOM EventTarget.
     * @param type - Event type name.
     * @param listener - Callback listener.
     */
    function addManagedListener(
        target: EventTarget,
        type: string,
        listener: EventListener
    ): void {
        target.addEventListener(type, listener);
        cleanupListeners.push((): void => {
            target.removeEventListener(type, listener);
        });
    }

    /**
     * Start MSE low-latency fMP4 streaming over go2rtc WebSocket.
     * @param attemptId - Monotonic attempt guard.
     * @param options - Stream start parameters.
     * @param callbacks - Lifecycle and telemetry callbacks.
     */
    function startMse(
        attemptId: number,
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ): void {
        const wsUrl = options.wsUrl;

        if (!wsUrl) {
            callbacks.onFailed('Missing WebSocket URL for MSE stream');

            return;
        }

        const msHandle = apis.createMediaSource();

        if (!msHandle) {
            callbacks.onFailed('MediaSource API is not supported');

            return;
        }

        const codecs = selectSupportedMseCodecs(
            options.media,
            msHandle.isTypeSupported
        );

        if (codecs.length === 0) {
            callbacks.onFailed('No supported Chromecast MSE codecs available');

            return;
        }

        const stagingQueue = new MseStagingQueue();
        const { mediaSource } = msHandle;
        let failed = false;
        let firstPlayReported = false;
        let lastOp: 'append' | 'remove' = 'append';
        let sourceBuffer: SourceBufferLike | null = null;
        const startedAtMs = apis.nowMs();

        const failOnce = (reason: string): void => {
            if (failed || attemptId !== activeAttemptId) {
                return;
            }

            failed = true;
            callbacks.onFailed(reason);
        };

        elements.video.muted = options.muted;
        addManagedListener(elements.video, 'playing', () => {
            if (!firstPlayReported) {
                firstPlayReported = true;
                callbacks.onTelemetry({
                    height: positiveOrNull(elements.video.videoHeight),
                    latencyMs: Math.max(0, apis.nowMs() - startedAtMs),
                    width: positiveOrNull(elements.video.videoWidth)
                });
            } else {
                callbacks.onTelemetry({
                    height: positiveOrNull(elements.video.videoHeight),
                    width: positiveOrNull(elements.video.videoWidth)
                });
            }

            callbacks.onLive('mse');
        });
        addManagedListener(elements.video, 'error', () => {
            failOnce('Video element playback error');
        });

        const ws = apis.createWebSocket(wsUrl);

        ws.binaryType = 'arraybuffer';
        activeWs = ws;

        ws.addEventListener('open', () => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            mediaSource.addEventListener(
                'sourceopen',
                () => {
                    if (attemptId !== activeAttemptId) {
                        return;
                    }

                    if (activeMseUrl !== null) {
                        apis.revokeObjectUrl(activeMseUrl);
                        activeMseUrl = null;
                    }

                    sendWsJson(ws, { type: 'mse', value: codecs });
                },
                { once: true }
            );

            if (msHandle.isManaged) {
                Reflect.set(elements.video, 'disableRemotePlayback', true);
                setVideoSrcObject(elements.video, mediaSource);
            } else {
                activeMseUrl = apis.createObjectUrl(mediaSource);
                setVideoSrcObject(elements.video, null);
                elements.video.src = activeMseUrl;
            }

            void safePlayVideo(
                elements.video,
                () => attemptId === activeAttemptId
            );
        });

        ws.addEventListener('message', (event) => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            const data: unknown = Reflect.get(event, 'data');

            if (typeof data === 'string') {
                const msg = parseGo2rtcJson(data);

                if (!msg) {
                    return;
                }

                if (msg.type === 'error') {
                    failOnce(msg.value || 'go2rtc MSE stream error');

                    return;
                }

                if (msg.type !== 'mse' || msg.value.length === 0) {
                    return;
                }

                callbacks.onTelemetry({
                    codec: extractCodecLabelFromMime(msg.value)
                });

                try {
                    const sb = mediaSource.addSourceBuffer(msg.value);

                    sb.mode = 'segments';
                    sourceBuffer = sb;

                    sb.addEventListener('error', () => {
                        failOnce('MSE SourceBuffer error');
                    });

                    sb.addEventListener('updateend', () => {
                        if (attemptId !== activeAttemptId || sb.updating) {
                            return;
                        }

                        const queued = stagingQueue.drain();

                        if (queued !== null) {
                            try {
                                lastOp = 'append';
                                sb.appendBuffer(queued);

                                return;
                            } catch {
                                failOnce('MSE SourceBuffer append failed');

                                return;
                            }
                        }

                        if (lastOp !== 'append') {
                            return;
                        }

                        if (sb.buffered.length === 0) {
                            return;
                        }

                        const start = sb.buffered.start(0);
                        const end = sb.buffered.end(sb.buffered.length - 1);
                        const adjustment = computeMseLiveAdjustment(
                            start,
                            end,
                            elements.video.currentTime
                        );

                        if (adjustment.removeRange !== null) {
                            try {
                                lastOp = 'remove';
                                sb.remove(
                                    adjustment.removeRange[0],
                                    adjustment.removeRange[1]
                                );
                            } catch {
                                lastOp = 'append';
                            }
                        }

                        if (
                            adjustment.seekableRange !== null &&
                            mediaSource.readyState === 'open' &&
                            typeof mediaSource.setLiveSeekableRange ===
                                'function'
                        ) {
                            try {
                                mediaSource.setLiveSeekableRange(
                                    adjustment.seekableRange[0],
                                    adjustment.seekableRange[1]
                                );
                            } catch {
                                // Ignore devices that reject live seekable range updates.
                            }
                        }

                        if (adjustment.nextCurrentTime !== null) {
                            elements.video.currentTime =
                                adjustment.nextCurrentTime;
                        }

                        if (
                            elements.video.playbackRate !==
                            adjustment.playbackRate
                        ) {
                            elements.video.playbackRate =
                                adjustment.playbackRate;
                        }

                        callbacks.onTelemetry({
                            bufferSec: Number(adjustment.gapSec.toFixed(2)),
                            height: positiveOrNull(elements.video.videoHeight),
                            latencyMs: Math.round(adjustment.gapSec * 1000),
                            width: positiveOrNull(elements.video.videoWidth)
                        });
                    });
                } catch {
                    failOnce('Failed to initialize MSE SourceBuffer');
                }

                return;
            }

            if (data instanceof ArrayBuffer && sourceBuffer !== null) {
                if (sourceBuffer.updating || !stagingQueue.isEmpty) {
                    stagingQueue.enqueue(data);
                } else {
                    try {
                        lastOp = 'append';
                        sourceBuffer.appendBuffer(data);
                    } catch {
                        failOnce('MSE appendBuffer failed');
                    }
                }
            }
        });

        ws.addEventListener('error', () => {
            failOnce('MSE WebSocket error');
        });

        ws.addEventListener('close', () => {
            failOnce('MSE WebSocket closed');
        });
    }

    /**
     * Start WebRTC (UDP or TCP-only) streaming over go2rtc WebSocket signaling.
     * @param attemptId - Monotonic attempt guard.
     * @param options - Stream start parameters.
     * @param callbacks - Lifecycle and telemetry callbacks.
     */
    function startWebRtc(
        attemptId: number,
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ): void {
        const wsUrl = options.wsUrl;

        if (!wsUrl) {
            callbacks.onFailed('Missing WebSocket URL for WebRTC stream');

            return;
        }

        const pc = apis.createPeerConnection(WEBRTC_CONFIG);

        if (!pc) {
            callbacks.onFailed('WebRTC is not supported');

            return;
        }

        const tcpOnly = options.mode === 'webrtc/tcp';
        const mode = tcpOnly ? 'webrtc/tcp' : 'webrtc';
        const normalizedMedia = options.media.toLowerCase();
        const pendingCandidates: string[] = [];
        const startedAtMs = apis.nowMs();
        let failed = false;
        let firstPlayReported = false;
        let pcConnected = false;
        let remoteDescriptionSet = false;
        let remoteStream: (MediaProvider & MediaStreamLike) | null = null;

        activePc = pc;

        const failOnce = (reason: string): void => {
            if (failed || attemptId !== activeAttemptId) {
                return;
            }

            failed = true;
            callbacks.onFailed(reason);
        };

        const addRemoteCandidate = (candidate: string): void => {
            void (async (): Promise<void> => {
                try {
                    await pc.addIceCandidate({
                        candidate,
                        sdpMid: '0'
                    });
                } catch {
                    // Non-fatal ICE candidate mismatch.
                }
            })();
        };

        for (const kind of ['video', 'audio'] as const) {
            if (normalizedMedia.includes(kind)) {
                pc.addTransceiver(kind, { direction: 'recvonly' });
            }
        }

        elements.video.muted = options.muted;
        addManagedListener(elements.video, 'playing', () => {
            if (!firstPlayReported) {
                firstPlayReported = true;
                callbacks.onTelemetry({
                    height: positiveOrNull(elements.video.videoHeight),
                    latencyMs: Math.max(0, apis.nowMs() - startedAtMs),
                    width: positiveOrNull(elements.video.videoWidth)
                });
            } else {
                callbacks.onTelemetry({
                    height: positiveOrNull(elements.video.videoHeight),
                    width: positiveOrNull(elements.video.videoWidth)
                });
            }

            callbacks.onLive(mode);
        });
        addManagedListener(elements.video, 'error', () => {
            failOnce('Video element playback error');
        });

        const ws = apis.createWebSocket(wsUrl);

        ws.binaryType = 'arraybuffer';
        activeWs = ws;

        pc.addEventListener('icecandidate', (event) => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            const candidate: unknown = Reflect.get(event, 'candidate');

            if (isRecord(candidate)) {
                const candidateLike = candidate as IceCandidateLike;

                if (tcpOnly && isUdpCandidate(candidateLike)) {
                    return;
                }

                sendWsJson(ws, {
                    type: 'webrtc/candidate',
                    value: candidateLike.candidate ?? ''
                });

                return;
            }

            sendWsJson(ws, { type: 'webrtc/candidate', value: '' });
        });

        pc.addEventListener('track', (event) => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            const track: unknown = Reflect.get(event, 'track');

            if (track && typeof track === 'object') {
                if (remoteStream === null) {
                    remoteStream = apis.createMediaStream();
                    setVideoSrcObject(elements.video, remoteStream);
                }

                remoteStream.addTrack(track as MediaStreamTrack);
                void safePlayVideo(
                    elements.video,
                    () => attemptId === activeAttemptId
                );
            }
        });

        pc.addEventListener('connectionstatechange', () => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            if (pc.connectionState === 'connected') {
                pcConnected = true;

                return;
            }

            if (
                pc.connectionState === 'failed' ||
                pc.connectionState === 'disconnected'
            ) {
                failOnce(`WebRTC connection ${pc.connectionState}`);
            }
        });

        ws.addEventListener('open', () => {
            void (async (): Promise<void> => {
                try {
                    const offer = await pc.createOffer();

                    if (attemptId !== activeAttemptId) {
                        return;
                    }

                    await pc.setLocalDescription(offer);

                    if (attemptId !== activeAttemptId) {
                        return;
                    }

                    sendWsJson(ws, {
                        type: 'webrtc/offer',
                        value: offer.sdp ?? ''
                    });
                } catch {
                    failOnce('Failed to negotiate WebRTC offer');
                }
            })();
        });

        ws.addEventListener('message', (event) => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            const data: unknown = Reflect.get(event, 'data');

            if (typeof data !== 'string') {
                return;
            }

            const msg = parseGo2rtcJson(data);

            if (!msg) {
                return;
            }

            if (msg.type === 'webrtc/answer') {
                const codec = extractWebRtcCodecsFromSdp(msg.value);

                if (codec !== null) {
                    callbacks.onTelemetry({ codec });
                }

                void (async (): Promise<void> => {
                    try {
                        await pc.setRemoteDescription({
                            sdp: msg.value,
                            type: 'answer'
                        });

                        if (attemptId !== activeAttemptId) {
                            return;
                        }

                        remoteDescriptionSet = true;

                        for (const candidate of pendingCandidates.splice(0)) {
                            addRemoteCandidate(candidate);
                        }
                    } catch {
                        failOnce('Failed to apply WebRTC answer');
                    }
                })();

                return;
            }

            if (msg.type === 'webrtc/candidate') {
                if (tcpOnly && msg.value.toLowerCase().includes(' udp ')) {
                    return;
                }

                if (!remoteDescriptionSet) {
                    pendingCandidates.push(msg.value);

                    return;
                }

                addRemoteCandidate(msg.value);

                return;
            }

            if (msg.type === 'error') {
                failOnce(msg.value || 'go2rtc WebRTC error');
            }
        });

        ws.addEventListener('error', () => {
            if (!pcConnected) {
                failOnce('WebRTC signaling WebSocket error');
            }
        });

        ws.addEventListener('close', () => {
            if (!pcConnected) {
                failOnce('WebRTC signaling WebSocket closed');
            }
        });
    }

    /**
     * Start MJPEG streaming over go2rtc WebSocket using blob Object URLs with clean revocation.
     * @param attemptId - Monotonic attempt guard.
     * @param options - Stream start parameters.
     * @param callbacks - Lifecycle and telemetry callbacks.
     */
    function startMjpeg(
        attemptId: number,
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ): void {
        const wsUrl = options.wsUrl;

        if (!wsUrl) {
            callbacks.onFailed('Missing WebSocket URL for MJPEG stream');

            return;
        }

        const startedAtMs = apis.nowMs();
        let failed = false;
        let firstFrameRendered = false;

        const failOnce = (reason: string): void => {
            if (failed || attemptId !== activeAttemptId) {
                return;
            }

            failed = true;
            callbacks.onFailed(reason);
        };

        addManagedListener(elements.mjpegImg, 'load', () => {
            if (pendingMjpegUrl !== null) {
                if (activeMjpegUrl !== null) {
                    apis.revokeObjectUrl(activeMjpegUrl);
                }

                activeMjpegUrl = pendingMjpegUrl;
                pendingMjpegUrl = null;
            }

            if (!firstFrameRendered) {
                firstFrameRendered = true;
                callbacks.onTelemetry({
                    height: positiveOrNull(elements.mjpegImg.naturalHeight),
                    latencyMs: Math.max(0, apis.nowMs() - startedAtMs),
                    width: positiveOrNull(elements.mjpegImg.naturalWidth)
                });
                callbacks.onLive('mjpeg');

                return;
            }

            callbacks.onTelemetry({
                height: positiveOrNull(elements.mjpegImg.naturalHeight),
                width: positiveOrNull(elements.mjpegImg.naturalWidth)
            });
        });

        const ws = apis.createWebSocket(wsUrl);

        ws.binaryType = 'arraybuffer';
        activeWs = ws;

        ws.addEventListener('open', () => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            callbacks.onTelemetry({ codec: 'MJPEG' });
            sendWsJson(ws, { type: 'mjpeg' });
        });

        ws.addEventListener('message', (event) => {
            if (attemptId !== activeAttemptId) {
                return;
            }

            const data: unknown = Reflect.get(event, 'data');

            if (typeof data === 'string') {
                const msg = parseGo2rtcJson(data);

                if (msg?.type === 'error') {
                    failOnce(msg.value || 'go2rtc MJPEG error');
                }

                return;
            }

            if (data instanceof ArrayBuffer) {
                const blob = new Blob([data], { type: 'image/jpeg' });
                const nextUrl = apis.createObjectUrl(blob);

                if (pendingMjpegUrl !== null) {
                    apis.revokeObjectUrl(pendingMjpegUrl);
                }

                pendingMjpegUrl = nextUrl;
                elements.mjpegImg.src = nextUrl;
            }
        });

        ws.addEventListener('error', () => {
            failOnce('MJPEG WebSocket error');
        });

        ws.addEventListener('close', () => {
            failOnce('MJPEG WebSocket closed');
        });
    }

    /**
     * Start static HTTP(S) snapshot mode without opening any WebSocket.
     * @param options - Stream start parameters.
     * @param callbacks - Lifecycle and telemetry callbacks.
     */
    function startSnapshot(
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ): void {
        if (!options.snapshotUrl) {
            callbacks.onFailed('No snapshot URL available');

            return;
        }

        const reportSnapshotLive = (): void => {
            callbacks.onTelemetry({
                codec: 'JPEG',
                height: positiveOrNull(elements.snapshotImg.naturalHeight),
                latencyMs: 0,
                width: positiveOrNull(elements.snapshotImg.naturalWidth)
            });
            callbacks.onLive('snapshot');
        };

        if (
            elements.snapshotImg.src === options.snapshotUrl &&
            elements.snapshotImg.complete
        ) {
            if (elements.snapshotImg.naturalWidth > 0) {
                reportSnapshotLive();
            } else {
                callbacks.onFailed('Snapshot image failed to load');
            }

            return;
        }

        addManagedListener(elements.snapshotImg, 'load', () => {
            reportSnapshotLive();
        });

        addManagedListener(elements.snapshotImg, 'error', () => {
            callbacks.onFailed('Snapshot image failed to load');
        });

        if (elements.snapshotImg.src !== options.snapshotUrl) {
            elements.snapshotImg.src = options.snapshotUrl;
        }
    }

    return Object.freeze({
        setMuted: (muted: boolean): void => {
            elements.video.muted = muted;
        },
        start: (
            options: StreamStartOptions,
            callbacks: StreamEngineCallbacks
        ): void => {
            stop();

            const attemptId = activeAttemptId;

            switch (options.mode) {
                case 'mse':
                    startMse(attemptId, options, callbacks);
                    break;
                case 'webrtc':
                case 'webrtc/tcp':
                    startWebRtc(attemptId, options, callbacks);
                    break;
                case 'mjpeg':
                    startMjpeg(attemptId, options, callbacks);
                    break;
                case 'snapshot':
                    startSnapshot(options, callbacks);
                    break;
            }
        },
        stop
    });
}
