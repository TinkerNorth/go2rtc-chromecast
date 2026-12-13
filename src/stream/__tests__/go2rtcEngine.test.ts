// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mountReceiverDom } from '../../test/domHelpers';
import {
    createDefaultBrowserApis,
    createGo2rtcEngine,
    extractWebRtcCodecsFromSdp
} from '../go2rtcEngine';
import type {
    Go2rtcBrowserApis,
    MediaSourceLike,
    MediaStreamLike,
    PeerConnectionLike,
    SourceBufferLike,
    StreamEngineCallbacks,
    StreamMediaElements,
    TimeRangesLike,
    WebSocketLike
} from '../types';

/**
 * In-memory fake WebSocket implementing WebSocketLike for deterministic protocol tests.
 */
class FakeWebSocket implements WebSocketLike {
    public binaryType: BinaryType = 'blob';
    public closed = false;
    public readyState = 0;
    public readonly sent: string[] = [];
    public readonly url: string;

    private readonly listeners = new Map<string, ((event: Event) => void)[]>();

    /**
     * Construct a FakeWebSocket for a target URL.
     * @param url - WebSocket URL.
     */
    constructor(url: string) {
        this.url = url;
    }

    /**
     * Register a socket lifecycle listener.
     * @param type - Event name.
     * @param listener - Handler function.
     */
    public addEventListener(
        type: 'close' | 'error' | 'message' | 'open',
        listener: (event: Event) => void
    ): void {
        const list = this.listeners.get(type) ?? [];

        list.push(listener);
        this.listeners.set(type, list);
    }

    /**
     * Mark the socket closed.
     */
    public close(): void {
        this.closed = true;
        this.readyState = 3;
    }

    /**
     * Record a sent payload string.
     * @param data - JSON command string.
     */
    public send(data: string): void {
        this.sent.push(data);
    }

    /**
     * Emit an open event and mark socket OPEN.
     */
    public emitOpen(): void {
        this.readyState = 1;
        this.dispatch('open', new Event('open'));
    }

    /**
     * Emit a message event carrying string or ArrayBuffer data.
     * @param data - Payload value.
     */
    public emitMessage(data: unknown): void {
        const event = new Event('message');

        Object.defineProperty(event, 'data', { value: data });
        this.dispatch('message', event);
    }

    /**
     * Emit a socket error event.
     */
    public emitError(): void {
        this.dispatch('error', new Event('error'));
    }

    /**
     * Emit a socket close event.
     */
    public emitClose(): void {
        this.readyState = 3;
        this.dispatch('close', new Event('close'));
    }

    /**
     * Dispatch an event to all registered listeners for the type.
     * @param type - Event name.
     * @param event - Event instance.
     */
    private dispatch(type: string, event: Event): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

/**
 * In-memory fake SourceBuffer implementing SourceBufferLike.
 */
class FakeSourceBuffer implements SourceBufferLike {
    public readonly appended: BufferSource[] = [];
    public mode: AppendMode = 'segments';
    public readonly removed: [number, number][] = [];
    public throwOnAppend = false;
    public throwOnRemove = false;
    public updating = false;

    private readonly listeners = new Map<string, (() => void)[]>();
    private ranges: [number, number][] = [];

    /**
     * Expose buffered TimeRangesLike view.
     * @returns TimeRangesLike backed by ranges array.
     */
    public get buffered(): TimeRangesLike {
        const ranges = this.ranges;

        return {
            end: (index: number): number => ranges[index]?.[1] ?? 0,
            length: ranges.length,
            start: (index: number): number => ranges[index]?.[0] ?? 0
        };
    }

    /**
     * Configure simulated buffered time ranges.
     * @param nextRanges - Array of [start, end] tuples.
     */
    public setRanges(nextRanges: [number, number][]): void {
        this.ranges = nextRanges;
    }

    /**
     * Register a SourceBuffer listener.
     * @param type - Event type.
     * @param listener - Callback.
     */
    public addEventListener(
        type: 'error' | 'updateend',
        listener: () => void
    ): void {
        const list = this.listeners.get(type) ?? [];

        list.push(listener);
        this.listeners.set(type, list);
    }

    /**
     * Append a media segment buffer.
     * @param data - Segment BufferSource.
     */
    public appendBuffer(data: BufferSource): void {
        if (this.throwOnAppend) {
            throw new Error('QuotaExceededError');
        }

        this.appended.push(data);
        this.updating = true;
    }

    /**
     * Remove buffered range.
     * @param start - Start seconds.
     * @param end - End seconds.
     */
    public remove(start: number, end: number): void {
        if (this.throwOnRemove) {
            throw new Error('InvalidStateError');
        }

        this.removed.push([start, end]);
    }

    /**
     * Emit updateend after resetting updating flag.
     * @param stillUpdating - Optional updating state during callback.
     */
    public emitUpdateEnd(stillUpdating = false): void {
        this.updating = stillUpdating;

        for (const listener of this.listeners.get('updateend') ?? []) {
            listener();
        }
    }

    /**
     * Emit a SourceBuffer error event.
     */
    public emitError(): void {
        for (const listener of this.listeners.get('error') ?? []) {
            listener();
        }
    }
}

/**
 * In-memory fake MediaSource implementing MediaSourceLike.
 */
class FakeMediaSource implements MediaSourceLike {
    public readonly addedMimeTypes: string[] = [];
    public readonly liveSeekableRanges: [number, number][] = [];
    public readyState: ReadyState = 'open';
    public readonly sourceBuffer = new FakeSourceBuffer();
    public throwOnAddSourceBuffer = false;
    public throwOnSeekableRange = false;

    private readonly listeners: (() => void)[] = [];

    /**
     * Register sourceopen listener.
     * @param _type - Event name.
     * @param listener - Callback.
     */
    public addEventListener(_type: 'sourceopen', listener: () => void): void {
        this.listeners.push(listener);
    }

    /**
     * Create and return the fake SourceBuffer.
     * @param mimeType - Server MIME type.
     * @returns FakeSourceBuffer.
     */
    public addSourceBuffer(mimeType: string): SourceBufferLike {
        if (this.throwOnAddSourceBuffer) {
            throw new Error('Unsupported MIME');
        }

        this.addedMimeTypes.push(mimeType);

        return this.sourceBuffer;
    }

    /**
     * Record setLiveSeekableRange calls.
     * @param start - Seekable start seconds.
     * @param end - Seekable end seconds.
     */
    public setLiveSeekableRange(start: number, end: number): void {
        if (this.throwOnSeekableRange) {
            throw new Error('Seekable range unsupported');
        }

        this.liveSeekableRanges.push([start, end]);
    }

    /**
     * Trigger sourceopen callbacks.
     */
    public emitSourceOpen(): void {
        for (const listener of [...this.listeners]) {
            listener();
        }
    }
}

/**
 * In-memory fake RTCPeerConnection implementing PeerConnectionLike.
 */
class FakePeerConnection implements PeerConnectionLike {
    public readonly addedCandidates: RTCIceCandidateInit[] = [];
    public closed = false;
    public connectionState: RTCPeerConnectionState = 'new';
    public localDescription: RTCSessionDescriptionInit | null = null;
    public offerResolver: ((offer: RTCSessionDescriptionInit) => void) | null =
        null;
    public readonly receivers: { readonly track?: MediaStreamTrack | null }[] =
        [];
    public rejectAddIceCandidate = false;
    public rejectCreateOffer = false;
    public rejectRemoteDescription = false;
    public remoteDescription: RTCSessionDescriptionInit | null = null;
    public setLocalResolver: (() => void) | null = null;
    public setRemoteResolver: (() => void) | null = null;
    public readonly transceivers: {
        readonly direction?: RTCRtpTransceiverDirection;
        readonly kind: string;
    }[] = [];

    private readonly listeners = new Map<string, ((event: Event) => void)[]>();

    /**
     * Register peer connection listener.
     * @param type - Event name.
     * @param listener - Callback.
     */
    public addEventListener(
        type: 'connectionstatechange' | 'icecandidate' | 'track',
        listener: (event: Event) => void
    ): void {
        const list = this.listeners.get(type) ?? [];

        list.push(listener);
        this.listeners.set(type, list);
    }

    /**
     * Record an added remote ICE candidate.
     * @param candidate - Candidate init object.
     * @returns Resolved or rejected Promise.
     */
    public addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
        if (this.rejectAddIceCandidate) {
            return Promise.reject(new Error('Invalid ICE candidate'));
        }

        this.addedCandidates.push(candidate);

        return Promise.resolve();
    }

    /**
     * Record a recvonly transceiver addition.
     * @param trackOrKind - Track kind string.
     * @param init - Transceiver init options.
     * @returns Stub transceiver object.
     */
    public addTransceiver(
        trackOrKind: string,
        init?: RTCRtpTransceiverInit
    ): unknown {
        this.transceivers.push({
            direction: init?.direction,
            kind: trackOrKind
        });

        return {};
    }

    /**
     * Mark peer connection closed.
     */
    public close(): void {
        this.closed = true;
        this.connectionState = 'closed';
    }

    /**
     * Create a fake SDP offer.
     * @returns Promise resolving to offer SDP.
     */
    public createOffer(): Promise<RTCSessionDescriptionInit> {
        if (this.rejectCreateOffer) {
            return Promise.reject(new Error('Offer failed'));
        }

        if (this.offerResolver !== null) {
            return new Promise<RTCSessionDescriptionInit>((resolve) => {
                this.offerResolver = resolve;
            });
        }

        return Promise.resolve({ sdp: 'v=0\r\nm=video 9\r\n', type: 'offer' });
    }

    /**
     * Return attached RTP receivers.
     * @returns Receivers list.
     */
    public getReceivers(): readonly {
        readonly track?: MediaStreamTrack | null;
    }[] {
        return this.receivers;
    }

    /**
     * Store local SDP description.
     * @param description - Local offer description.
     * @returns Promise resolving when applied.
     */
    public setLocalDescription(
        description: RTCSessionDescriptionInit
    ): Promise<void> {
        this.localDescription = description;

        if (this.setLocalResolver !== null) {
            return new Promise<void>((resolve) => {
                this.setLocalResolver = resolve;
            });
        }

        return Promise.resolve();
    }

    /**
     * Store remote SDP description.
     * @param description - Remote answer description.
     * @returns Promise resolving or rejecting.
     */
    public setRemoteDescription(
        description: RTCSessionDescriptionInit
    ): Promise<void> {
        if (this.rejectRemoteDescription) {
            return Promise.reject(new Error('Bad SDP'));
        }

        this.remoteDescription = description;

        if (this.setRemoteResolver !== null) {
            return new Promise<void>((resolve) => {
                this.setRemoteResolver = resolve;
            });
        }

        return Promise.resolve();
    }

    /**
     * Emit an icecandidate event.
     * @param candidate - Candidate object or null for end-of-candidates.
     */
    public emitIceCandidate(candidate: unknown): void {
        const event = new Event('icecandidate');

        Object.defineProperty(event, 'candidate', { value: candidate });
        this.dispatch('icecandidate', event);
    }

    /**
     * Emit a track event.
     * @param track - MediaStreamTrack-like object.
     */
    public emitTrack(track: unknown): void {
        const event = new Event('track');

        Object.defineProperty(event, 'track', { value: track });
        this.dispatch('track', event);
    }

    /**
     * Transition connectionState and emit connectionstatechange.
     * @param next - Next RTCPeerConnectionState.
     */
    public emitConnectionState(next: RTCPeerConnectionState): void {
        this.connectionState = next;
        this.dispatch(
            'connectionstatechange',
            new Event('connectionstatechange')
        );
    }

    /**
     * Dispatch event to registered handlers.
     * @param type - Event name.
     * @param event - Event instance.
     */
    private dispatch(type: string, event: Event): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

/**
 * Create mounted DOM elements and a spyable media harness.
 * @returns Mounted StreamMediaElements with mocked video.play and video.load.
 */
function createMediaElements(): {
    readonly elements: StreamMediaElements;
    readonly loadSpy: ReturnType<typeof vi.fn<() => void>>;
    readonly pauseSpy: ReturnType<typeof vi.fn<() => void>>;
    readonly playSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
    mountReceiverDom(document);

    const video = document.querySelector<HTMLVideoElement>('#live-video');
    const mjpegImg = document.querySelector<HTMLImageElement>('#mjpeg-view');
    const snapshotImg =
        document.querySelector<HTMLImageElement>('#snapshot-layer');

    if (!video || !mjpegImg || !snapshotImg) {
        throw new Error('Failed to mount media elements');
    }

    const playSpy = vi.fn<() => Promise<void>>(() => Promise.resolve());
    const pauseSpy = vi.fn<() => void>();
    const loadSpy = vi.fn<() => void>();

    Object.defineProperty(video, 'srcObject', {
        configurable: true,
        value: null,
        writable: true
    });
    video.play = playSpy;
    video.pause = pauseSpy;
    video.load = loadSpy;

    return {
        elements: { mjpegImg, snapshotImg, video },
        loadSpy,
        pauseSpy,
        playSpy
    };
}

/**
 * Create spy callbacks for StreamEnginePort.
 * @returns Callback spies.
 */
function createCallbacks(): {
    readonly callbacks: StreamEngineCallbacks;
    readonly onFailed: ReturnType<typeof vi.fn<(reason: string) => void>>;
    readonly onLive: ReturnType<typeof vi.fn<(mode: string) => void>>;
    readonly onTelemetry: ReturnType<typeof vi.fn<(t: unknown) => void>>;
} {
    const onFailed = vi.fn<(reason: string) => void>();
    const onLive = vi.fn<(mode: string) => void>();
    const onTelemetry = vi.fn<(t: unknown) => void>();

    return {
        callbacks: { onFailed, onLive, onTelemetry },
        onFailed,
        onLive,
        onTelemetry
    };
}

/**
 * Flush queued microtasks cleanly.
 * @returns Promise resolved after microtask turn.
 */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('extractWebRtcCodecsFromSdp', () => {
    test('extracts deduplicated codec names or returns null when absent', () => {
        const sdp = [
            'v=0',
            'a=rtpmap:96 H264/90000',
            'a=rtpmap:97 h264/90000',
            'a=rtpmap:111 opus/48000/2'
        ].join('\r\n');

        expect(extractWebRtcCodecsFromSdp(sdp)).toBe('H264, OPUS');
        expect(extractWebRtcCodecsFromSdp('v=0\r\n')).toBeNull();
    });
});

describe('createDefaultBrowserApis', () => {
    test('prefers ManagedMediaSource, falls back to MediaSource, and handles missing globals', () => {
        class MockManagedMediaSource {
            public static isTypeSupported = vi.fn(() => true);
            public readonly kind = 'managed';
        }

        class MockStandardMediaSource {
            public static isTypeSupported = vi.fn(() => false);
            public readonly kind = 'standard';
        }

        class InvalidMediaSource {
            public readonly kind = 'invalid';
        }

        class MockWs {
            public readonly url: string;

            /**
             * Construct MockWs.
             * @param url - Socket URL.
             */
            constructor(url: string) {
                this.url = url;
            }
        }

        class MockPc {
            public readonly config: RTCConfiguration;

            /**
             * Construct MockPc.
             * @param config - RTC config.
             */
            constructor(config: RTCConfiguration) {
                this.config = config;
            }
        }

        class MockMediaStream {
            public readonly tracks: MediaStreamTrack[] = [];

            /**
             * Record an added track.
             * @param track - MediaStreamTrack.
             */
            public addTrack(track: MediaStreamTrack): void {
                this.tracks.push(track);
            }
        }

        const createObjUrl = vi.fn(() => 'blob:mock-1');
        const revokeObjUrl = vi.fn();

        vi.stubGlobal('ManagedMediaSource', MockManagedMediaSource);
        vi.stubGlobal('MediaSource', MockStandardMediaSource);
        vi.stubGlobal('WebSocket', MockWs);
        vi.stubGlobal('RTCPeerConnection', MockPc);
        vi.stubGlobal('MediaStream', MockMediaStream);
        vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjUrl);
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjUrl);

        const apis = createDefaultBrowserApis();
        const managed = apis.createMediaSource();

        expect(managed?.isManaged).toBe(true);
        expect(managed?.isTypeSupported('video/mp4')).toBe(true);
        expect(apis.createPeerConnection({})).toBeInstanceOf(MockPc);
        expect(apis.createWebSocket('wss://example.com/ws')).toBeInstanceOf(
            MockWs
        );
        expect(apis.createMediaStream()).toBeInstanceOf(MockMediaStream);
        expect(apis.createObjectUrl(new Blob(['x']))).toBe('blob:mock-1');
        apis.revokeObjectUrl('blob:mock-1');
        expect(revokeObjUrl).toHaveBeenCalledWith('blob:mock-1');
        expect(apis.nowMs()).toBeGreaterThan(0);

        // Fallback to standard MediaSource when ManagedMediaSource is absent or invalid
        vi.stubGlobal('ManagedMediaSource', InvalidMediaSource);

        const standard = apis.createMediaSource();

        expect(standard?.isManaged).toBe(false);
        expect(standard?.isTypeSupported('video/mp4')).toBe(false);

        // Missing MediaSource and RTCPeerConnection return null
        vi.stubGlobal('ManagedMediaSource', undefined);
        vi.stubGlobal('MediaSource', undefined);
        vi.stubGlobal('RTCPeerConnection', undefined);

        expect(apis.createMediaSource()).toBeNull();
        expect(apis.createPeerConnection({})).toBeNull();
    });
});

describe('createGo2rtcEngine MSE mode', () => {
    test('runs full standard MediaSource handshake, staging queue, live-edge trim/catchup, and teardown', async () => {
        const { elements, playSpy } = createMediaElements();
        const { callbacks, onFailed, onLive, onTelemetry } = createCallbacks();
        const sockets: FakeWebSocket[] = [];
        const revoked: string[] = [];
        const ms = new FakeMediaSource();
        let now = 1_000;

        // First play rejects while unmuted -> retries muted!
        playSpy.mockRejectedValueOnce(new Error('NotAllowedError'));
        playSpy.mockResolvedValueOnce(undefined);

        const engine = createGo2rtcEngine(elements, {
            createMediaSource: () => ({
                isManaged: false,
                isTypeSupported: (mime): boolean =>
                    mime.includes('avc1.640029') || mime.includes('mp4a.40.2'),
                mediaSource: ms
            }),
            createObjectUrl: () => 'blob:mse-1',
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            },
            nowMs: () => now,
            revokeObjectUrl: (url) => {
                revoked.push(url);
            }
        });

        engine.start(
            {
                media: 'video,audio',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=front'
            },
            callbacks
        );

        const ws = sockets[0];

        expect(ws?.binaryType).toBe('arraybuffer');

        ws?.emitOpen();
        await flushMicrotasks();

        // Autoplay mute fallback engaged
        expect(elements.video.muted).toBe(true);
        expect(playSpy).toHaveBeenCalledTimes(2);
        expect(elements.video.src).toBe('blob:mse-1');

        // sourceopen revokes blob URL and sends codec handshake
        ms.emitSourceOpen();
        expect(revoked).toStrictEqual(['blob:mse-1']);
        expect(ws?.sent).toStrictEqual([
            JSON.stringify({ type: 'mse', value: 'avc1.640029,mp4a.40.2' })
        ]);

        // Unrelated, non-string, pre-sourceBuffer binary, and malformed JSON messages are ignored safely
        ws?.emitMessage('not-json');
        ws?.emitMessage(JSON.stringify({ foo: 'bar' }));
        ws?.emitMessage(JSON.stringify({ type: 'mse', value: '' }));
        ws?.emitMessage(JSON.stringify({ type: 'other' }));
        ws?.emitMessage(new Uint8Array([0]).buffer);
        ws?.emitMessage(123);

        // Server responds with negotiated MIME type
        ws?.emitMessage(
            JSON.stringify({
                type: 'mse',
                value: 'video/mp4; codecs="avc1.640029,mp4a.40.2"'
            })
        );
        expect(ms.addedMimeTypes).toStrictEqual([
            'video/mp4; codecs="avc1.640029,mp4a.40.2"'
        ]);
        expect(onTelemetry).toHaveBeenCalledWith({
            codec: 'avc1.640029, mp4a.40.2'
        });

        // First binary segment appends directly
        const seg1 = new Uint8Array([1, 2, 3]).buffer;
        const seg2 = new Uint8Array([4, 5, 6]).buffer;

        ws?.emitMessage(seg1);
        expect(ms.sourceBuffer.appended).toHaveLength(1);

        // Second segment arrives while updating -> staged in MseStagingQueue
        ws?.emitMessage(seg2);
        expect(ms.sourceBuffer.appended).toHaveLength(1);

        // updateend while still updating is ignored
        ms.sourceBuffer.emitUpdateEnd(true);
        expect(ms.sourceBuffer.appended).toHaveLength(1);

        // updateend drains staged segment
        ms.sourceBuffer.emitUpdateEnd(false);
        expect(ms.sourceBuffer.appended).toHaveLength(2);

        // Empty buffered range -> early exit
        ms.sourceBuffer.setRanges([]);
        ms.sourceBuffer.emitUpdateEnd(false);

        // Short buffer <= 5s omits removeRange; closed readyState omits setLiveSeekableRange
        elements.video.currentTime = 2.9;
        ms.readyState = 'closed';
        ms.sourceBuffer.setRanges([[0, 3]]);
        ms.sourceBuffer.emitUpdateEnd(false);
        expect(ms.sourceBuffer.removed).toHaveLength(0);
        ms.readyState = 'open';

        // Live-edge adjustment: trim > 5s, seekable range, catch-up playbackRate
        Object.defineProperty(elements.video, 'videoWidth', {
            configurable: true,
            value: 1920
        });
        Object.defineProperty(elements.video, 'videoHeight', {
            configurable: true,
            value: 1080
        });
        elements.video.currentTime = 11;
        ms.sourceBuffer.setRanges([[0, 12]]);
        ms.sourceBuffer.emitUpdateEnd(false);

        expect(ms.sourceBuffer.removed).toStrictEqual([[0, 7]]);
        expect(ms.liveSeekableRanges).toStrictEqual([[7, 12]]);
        expect(elements.video.playbackRate).toBeGreaterThan(1.0);
        expect(onTelemetry).toHaveBeenCalledWith({
            bufferSec: 1,
            height: 1080,
            latencyMs: 1000,
            width: 1920
        });

        // updateend triggered by sb.remove() itself MUST NOT re-trim or loop!
        ms.sourceBuffer.emitUpdateEnd(false);
        expect(ms.sourceBuffer.removed).toStrictEqual([[0, 7]]);

        // Append another segment so lastOp resets to 'append', then test large live gap & remove error recovery
        ws?.emitMessage(new Uint8Array([9, 10]).buffer);
        ms.sourceBuffer.throwOnRemove = true;
        ms.throwOnSeekableRange = true;
        elements.video.currentTime = 2;
        ms.sourceBuffer.setRanges([[0, 15]]);
        ms.sourceBuffer.emitUpdateEnd(false);
        expect(elements.video.currentTime).toBeCloseTo(14.85, 5);
        expect(elements.video.playbackRate).toBe(1);

        // Repeated updateend when playbackRate is already 1 leaves rate untouched
        elements.video.currentTime = 14.9;
        ms.sourceBuffer.emitUpdateEnd(false);
        expect(elements.video.playbackRate).toBe(1);

        // Video playing reports live with startup latencyMs only on first playing event
        now = 1_250;
        elements.video.dispatchEvent(new Event('playing'));
        expect(onLive).toHaveBeenCalledWith('mse');
        expect(onTelemetry).toHaveBeenLastCalledWith({
            height: 1080,
            latencyMs: 250,
            width: 1920
        });

        now = 9_999;
        elements.video.dispatchEvent(new Event('playing'));
        expect(onTelemetry).toHaveBeenLastCalledWith({
            height: 1080,
            width: 1920
        });

        // Synchronous appendBuffer throw fails immediately (no staging deadlock!)
        ms.sourceBuffer.throwOnAppend = true;
        ws?.emitMessage(new Uint8Array([7]).buffer);
        expect(onFailed).toHaveBeenCalledWith('MSE appendBuffer failed');

        // setMuted updates video element
        engine.setMuted(false);
        expect(elements.video.muted).toBe(false);

        // Stop closes WS and ignores stale callbacks afterwards
        engine.stop();
        expect(ws?.closed).toBe(true);
        ws?.emitOpen();
        ms.emitSourceOpen();
        ws?.emitMessage(JSON.stringify({ type: 'error', value: 'late' }));
        ms.sourceBuffer.emitUpdateEnd(false);
        ws?.emitError();
        ws?.emitClose();
    });

    test('handles queued MSE appendBuffer failure, SourceBuffer error event, and AbortError / stale play() guards', async () => {
        const { elements, playSpy } = createMediaElements();
        const { callbacks, onFailed } = createCallbacks();
        const sockets: FakeWebSocket[] = [];
        const mediaSources: FakeMediaSource[] = [];

        const engine = createGo2rtcEngine(elements, {
            createMediaSource: () => {
                const ms = new FakeMediaSource();

                mediaSources.push(ms);

                return {
                    isManaged: false,
                    isTypeSupported: (): boolean => true,
                    mediaSource: ms
                };
            },
            createObjectUrl: () => 'blob:mse-err',
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            }
        });

        // 1. Benign AbortError from video.play() MUST NOT forcibly mute unmuted video
        const abortErr = Object.assign(new Error('Aborted'), {
            name: 'AbortError'
        });

        playSpy.mockRejectedValueOnce(abortErr);
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=abort'
            },
            callbacks
        );
        sockets[0]?.emitOpen();
        await flushMicrotasks();
        expect(elements.video.muted).toBe(false);

        // SourceBuffer 'error' event fails stream cleanly
        mediaSources[0]?.emitSourceOpen();
        sockets[0]?.emitMessage(
            JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1"' })
        );
        mediaSources[0]?.sourceBuffer.emitError();
        expect(onFailed).toHaveBeenLastCalledWith('MSE SourceBuffer error');

        // 2. Queued drain appendBuffer failure triggers failOnce
        playSpy.mockResolvedValue(undefined);
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=drain-fail'
            },
            callbacks
        );
        sockets[1]?.emitOpen();
        mediaSources[1]?.emitSourceOpen();
        sockets[1]?.emitMessage(
            JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1"' })
        );
        sockets[1]?.emitMessage(new Uint8Array([1]).buffer);
        sockets[1]?.emitMessage(new Uint8Array([2]).buffer);

        if (mediaSources[1]) {
            mediaSources[1].sourceBuffer.throwOnAppend = true;
            mediaSources[1].sourceBuffer.emitUpdateEnd(false);
        }

        expect(onFailed).toHaveBeenLastCalledWith(
            'MSE SourceBuffer append failed'
        );

        // 3. Stale play() rejection after stop() MUST NOT mutate video.muted
        const pendingPlay: { reject: ((err: Error) => void) | null } = {
            reject: null
        };

        playSpy.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    pendingPlay.reject = reject;
                })
        );
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=stale-play'
            },
            callbacks
        );
        sockets[2]?.emitOpen();
        engine.stop();
        pendingPlay.reject?.(new Error('NotAllowedError'));
        await flushMicrotasks();
        expect(elements.video.muted).toBe(false);
    });

    test('supports ManagedMediaSource, error paths, and muted autoplay rejection fallback', async () => {
        const { elements, playSpy } = createMediaElements();
        const { callbacks, onFailed } = createCallbacks();
        const ms = new FakeMediaSource();
        const sockets: FakeWebSocket[] = [];

        // Reject both unmuted and muted play attempts cleanly
        playSpy.mockRejectedValue(new Error('Autoplay blocked'));

        const engine = createGo2rtcEngine(elements, {
            createMediaSource: () => ({
                isManaged: true,
                isTypeSupported: (): boolean => true,
                mediaSource: ms
            }),
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            }
        });

        // Missing wsUrl fails immediately
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: null
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'Missing WebSocket URL for MSE stream'
        );

        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=managed'
            },
            callbacks
        );

        const ws = sockets[0];

        ws?.emitOpen();
        await flushMicrotasks();

        expect(Reflect.get(elements.video, 'disableRemotePlayback')).toBe(true);
        expect(Reflect.get(elements.video, 'srcObject')).toBe(ms);
        ms.emitSourceOpen();

        // addSourceBuffer error reports failure
        ms.throwOnAddSourceBuffer = true;
        ws?.emitMessage(
            JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1"' })
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'Failed to initialize MSE SourceBuffer'
        );

        // go2rtc JSON error (empty value fallback) & video error & WS error/close
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=err'
            },
            callbacks
        );
        sockets[1]?.emitOpen();
        await flushMicrotasks();
        sockets[1]?.emitMessage(JSON.stringify({ type: 'error', value: '' }));
        expect(onFailed).toHaveBeenLastCalledWith('go2rtc MSE stream error');
        // Second failure in same attempt is deduplicated
        sockets[1]?.emitClose();
        expect(onFailed).toHaveBeenCalledTimes(3);

        // Video error triggers failOnce
        engine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=viderr'
            },
            callbacks
        );
        elements.video.dispatchEvent(new Event('error'));
        expect(onFailed).toHaveBeenLastCalledWith(
            'Video element playback error'
        );

        // Unsupported MediaSource and zero supported codecs
        const noMsEngine = createGo2rtcEngine(elements, {
            createMediaSource: () => null
        });

        noMsEngine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=noms'
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'MediaSource API is not supported'
        );

        const noCodecsEngine = createGo2rtcEngine(elements, {
            createMediaSource: () => ({
                isManaged: false,
                isTypeSupported: (): boolean => false,
                mediaSource: ms
            })
        });

        noCodecsEngine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=nocodec'
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'No supported Chromecast MSE codecs available'
        );

        // Stop revokes pending activeMseUrl if sourceopen never fired
        const revoked: string[] = [];
        const leakCheckEngine = createGo2rtcEngine(elements, {
            createMediaSource: () => ({
                isManaged: false,
                isTypeSupported: (): boolean => true,
                mediaSource: new FakeMediaSource()
            }),
            createObjectUrl: () => 'blob:unopened-mse',
            createWebSocket: (url) => {
                const sock = new FakeWebSocket(url);

                sockets.push(sock);

                return sock;
            },
            revokeObjectUrl: (url) => {
                revoked.push(url);
            }
        });

        leakCheckEngine.start(
            {
                media: 'video',
                mode: 'mse',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=leak'
            },
            callbacks
        );
        sockets.at(-1)?.emitOpen();
        leakCheckEngine.stop();
        expect(revoked).toStrictEqual(['blob:unopened-mse']);
    });
});

describe('createGo2rtcEngine WebRTC and WebRTC/TCP modes', () => {
    test('negotiates WebRTC/TCP, drops UDP candidates, binds tracks, and cleans up receivers on stop', async () => {
        const { elements, playSpy } = createMediaElements();
        const { callbacks, onFailed, onLive, onTelemetry } = createCallbacks();
        const pcs: FakePeerConnection[] = [];
        const sockets: FakeWebSocket[] = [];
        const stoppedTracks: string[] = [];
        const addedTracks: MediaStreamTrack[] = [];
        let createStreamCalls = 0;
        let now = 2_000;
        const fakeStream = {
            addTrack: (track: MediaStreamTrack): void => {
                addedTracks.push(track);
            }
        } as MediaProvider & MediaStreamLike;

        const engine = createGo2rtcEngine(elements, {
            createMediaStream: () => {
                createStreamCalls += 1;

                return fakeStream;
            },
            createPeerConnection: () => {
                const pc = new FakePeerConnection();

                pcs.push(pc);

                return pc;
            },
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            },
            nowMs: () => now
        });

        engine.start(
            {
                media: 'video,audio',
                mode: 'webrtc/tcp',
                muted: false,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=door'
            },
            callbacks
        );

        const pc = pcs[0];
        const ws = sockets[0];

        expect(pc?.transceivers).toStrictEqual([
            { direction: 'recvonly', kind: 'video' },
            { direction: 'recvonly', kind: 'audio' }
        ]);

        // ICE candidate before WS opens is safely skipped by sendWsJson
        pc?.emitIceCandidate({
            candidate: 'candidate:0 1 tcp 123 192.0.2.1 9 typ host',
            protocol: 'tcp'
        });
        expect(ws?.sent).toHaveLength(0);

        ws?.emitOpen();
        await flushMicrotasks();

        expect(ws?.sent).toContain(
            JSON.stringify({
                type: 'webrtc/offer',
                value: 'v=0\r\nm=video 9\r\n'
            })
        );

        // Outbound UDP candidates dropped in webrtc/tcp, TCP & null candidates sent
        pc?.emitIceCandidate({
            candidate: 'candidate:1 1 udp 123 192.0.2.1 5000 typ host',
            protocol: 'udp'
        });
        pc?.emitIceCandidate({
            candidate: 'candidate:2 1 UDP 123 192.0.2.1 5001 typ host',
            protocol: null
        });
        pc?.emitIceCandidate({
            candidate: 'candidate:3 1 tcp 123 192.0.2.1 9 typ host',
            protocol: 'tcp'
        });
        pc?.emitIceCandidate({});
        pc?.emitIceCandidate(null);

        expect(ws?.sent.slice(1)).toStrictEqual([
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:3 1 tcp 123 192.0.2.1 9 typ host'
            }),
            JSON.stringify({ type: 'webrtc/candidate', value: '' }),
            JSON.stringify({ type: 'webrtc/candidate', value: '' })
        ]);

        // Early remote candidate arriving BEFORE webrtc/answer is buffered until setRemoteDescription resolves
        ws?.emitMessage(
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:9 1 tcp 2122 192.0.2.2 8554 typ host'
            })
        );
        expect(pc?.addedCandidates).toStrictEqual([]);

        // Incoming answer extracts codecs, applies remote description, and flushes buffered candidates
        ws?.emitMessage(new ArrayBuffer(4));
        ws?.emitMessage('invalid-json');
        ws?.emitMessage(
            JSON.stringify({
                type: 'webrtc/answer',
                value: 'v=0\r\na=rtpmap:96 H264/90000\r\n'
            })
        );
        await flushMicrotasks();

        expect(onTelemetry).toHaveBeenCalledWith({ codec: 'H264' });
        expect(pc?.remoteDescription?.type).toBe('answer');

        // Incoming UDP candidate dropped in webrtc/tcp, post-answer TCP candidate applied immediately
        ws?.emitMessage(
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:10 1 udp 2122 192.0.2.2 5000 typ host'
            })
        );
        ws?.emitMessage(
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:11 1 tcp 2122 192.0.2.2 8555 typ host'
            })
        );
        await flushMicrotasks();
        expect(pc?.addedCandidates).toStrictEqual([
            {
                candidate: 'candidate:9 1 tcp 2122 192.0.2.2 8554 typ host',
                sdpMid: '0'
            },
            {
                candidate: 'candidate:11 1 tcp 2122 192.0.2.2 8555 typ host',
                sdpMid: '0'
            }
        ]);

        // Non-fatal addIceCandidate rejection is swallowed
        if (pc) {
            pc.rejectAddIceCandidate = true;
        }

        ws?.emitMessage(
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:12 1 tcp 2122 192.0.2.2 8556 typ host'
            })
        );
        await flushMicrotasks();

        // Multi-track events reuse a single MediaStream via addTrack; AbortError on track 2 play() does not mute
        const abortErr = Object.assign(new Error('Interrupted by track'), {
            name: 'AbortError'
        });

        playSpy.mockResolvedValueOnce(undefined);
        playSpy.mockRejectedValueOnce(abortErr);

        const fakeTrack = {
            stop: (): void => {
                stoppedTracks.push('video-1');
            }
        } as MediaStreamTrack;
        const fakeAudioTrack = {
            stop: (): void => {
                stoppedTracks.push('audio-1');
            }
        } as MediaStreamTrack;

        pc?.receivers.push({ track: fakeTrack }, { track: null });
        pc?.emitTrack(null);
        pc?.emitTrack(fakeTrack);
        pc?.emitTrack(fakeAudioTrack);
        await flushMicrotasks();
        expect(createStreamCalls).toBe(1);
        expect(addedTracks).toStrictEqual([fakeTrack, fakeAudioTrack]);
        expect(elements.video.muted).toBe(false);
        expect(Reflect.get(elements.video, 'srcObject')).toBe(fakeStream);

        now = 2_120;
        elements.video.dispatchEvent(new Event('playing'));
        expect(onLive).toHaveBeenCalledWith('webrtc/tcp');
        expect(onTelemetry).toHaveBeenLastCalledWith({
            height: null,
            latencyMs: 120,
            width: null
        });

        // Second playing event (e.g. rebuffer) does not overwrite initial startup latencyMs
        now = 8_000;
        elements.video.dispatchEvent(new Event('playing'));
        expect(onTelemetry).toHaveBeenLastCalledWith({
            height: null,
            width: null
        });

        // Intermediate connection state is a no-op
        pc?.emitConnectionState('connecting');

        // Once connected, signaling WS close/error does NOT fail WebRTC stream
        pc?.emitConnectionState('connected');
        ws?.emitError();
        ws?.emitClose();
        expect(onFailed).not.toHaveBeenCalled();

        // PeerConnection disconnect fails stream; subsequent failure is deduplicated
        pc?.emitConnectionState('disconnected');
        pc?.emitConnectionState('failed');
        expect(onFailed).toHaveBeenCalledTimes(1);
        expect(onFailed).toHaveBeenCalledWith('WebRTC connection disconnected');

        // Stop closes PC, stops tracks, and ignores subsequent stale callbacks
        engine.stop();
        expect(pc?.closed).toBe(true);
        expect(stoppedTracks).toStrictEqual(['video-1']);
        pc?.emitIceCandidate(null);
        pc?.emitTrack(fakeTrack);
        pc?.emitConnectionState('failed');
        ws?.emitMessage(JSON.stringify({ type: 'error', value: 'late' }));
    });

    test('handles WebRTC errors, missing support, and stale offer/localDescription races', async () => {
        const { elements } = createMediaElements();
        const { callbacks, onFailed } = createCallbacks();
        const pcs: FakePeerConnection[] = [];
        const sockets: FakeWebSocket[] = [];

        const noPcEngine = createGo2rtcEngine(elements, {
            createPeerConnection: () => null
        });

        noPcEngine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: null
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'Missing WebSocket URL for WebRTC stream'
        );

        noPcEngine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=a'
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith('WebRTC is not supported');

        const engine = createGo2rtcEngine(elements, {
            createPeerConnection: () => {
                const pc = new FakePeerConnection();

                pcs.push(pc);

                return pc;
            },
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            }
        });

        // Offer failure
        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=offer-fail'
            },
            callbacks
        );

        if (pcs[0]) {
            pcs[0].rejectCreateOffer = true;
        }

        sockets[0]?.emitOpen();
        await flushMicrotasks();
        expect(onFailed).toHaveBeenLastCalledWith(
            'Failed to negotiate WebRTC offer'
        );

        // Remote description failure & signaling error/close before connected & JSON error
        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=ans-fail'
            },
            callbacks
        );

        if (pcs[1]) {
            pcs[1].rejectRemoteDescription = true;
        }

        sockets[1]?.emitMessage(
            JSON.stringify({ type: 'webrtc/answer', value: 'v=0\r\n' })
        );
        await flushMicrotasks();
        expect(onFailed).toHaveBeenLastCalledWith(
            'Failed to apply WebRTC answer'
        );

        // JSON error without value & video error & WS error/close before connected
        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=json-err'
            },
            callbacks
        );
        sockets[2]?.emitMessage(JSON.stringify({ type: 'other', value: 'x' }));
        sockets[2]?.emitMessage(JSON.stringify({ type: 'error', value: '' }));
        expect(onFailed).toHaveBeenLastCalledWith('go2rtc WebRTC error');

        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=ws-close'
            },
            callbacks
        );
        sockets[3]?.emitError();
        expect(onFailed).toHaveBeenLastCalledWith(
            'WebRTC signaling WebSocket error'
        );

        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=ws-close2'
            },
            callbacks
        );
        sockets[4]?.emitClose();
        expect(onFailed).toHaveBeenLastCalledWith(
            'WebRTC signaling WebSocket closed'
        );

        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=vid-err'
            },
            callbacks
        );
        elements.video.dispatchEvent(new Event('error'));
        expect(onFailed).toHaveBeenLastCalledWith(
            'Video element playback error'
        );

        // Stale createOffer & setLocalDescription resolving after stop()
        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=stale-offer'
            },
            callbacks
        );

        if (pcs[6]) {
            pcs[6].offerResolver = (): void => {
                // placeholder replaced when createOffer runs
            };
        }

        sockets[6]?.emitOpen();

        const capturedOfferResolve = pcs[6]?.offerResolver;

        engine.stop();
        capturedOfferResolve?.({ sdp: '', type: 'offer' });
        await flushMicrotasks();

        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=stale-local'
            },
            callbacks
        );

        if (pcs[7]) {
            pcs[7].setLocalResolver = (): void => {
                // placeholder replaced when setLocalDescription runs
            };
        }

        sockets[7]?.emitOpen();
        await flushMicrotasks();

        const capturedLocalResolve = pcs[7]?.setLocalResolver;

        engine.stop();
        capturedLocalResolve?.();
        await flushMicrotasks();

        // Offer with undefined SDP sends empty string
        engine.start(
            {
                media: 'video',
                mode: 'webrtc',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=no-sdp'
            },
            callbacks
        );

        if (pcs[8]) {
            pcs[8].createOffer = (): Promise<RTCSessionDescriptionInit> =>
                Promise.resolve({ type: 'offer' });
        }

        sockets[8]?.emitOpen();
        await flushMicrotasks();
        expect(sockets[8]?.sent).toContain(
            JSON.stringify({ type: 'webrtc/offer', value: '' })
        );

        // Stale setRemoteDescription resolving after stop() does not flush buffered candidates
        if (pcs[8]) {
            pcs[8].setRemoteResolver = (): void => {
                // placeholder replaced when setRemoteDescription runs
            };
        }

        sockets[8]?.emitMessage(
            JSON.stringify({
                type: 'webrtc/candidate',
                value: 'candidate:99 1 tcp 2122 192.0.2.2 9000 typ host'
            })
        );
        sockets[8]?.emitMessage(
            JSON.stringify({ type: 'webrtc/answer', value: 'v=0\r\n' })
        );

        const capturedRemoteResolve = pcs[8]?.setRemoteResolver;

        engine.stop();
        capturedRemoteResolve?.();
        await flushMicrotasks();
        expect(pcs[8]?.addedCandidates).toStrictEqual([]);
    });
});

describe('createGo2rtcEngine MJPEG and Snapshot modes', () => {
    test('streams MJPEG frames via Blob object URLs and revokes previous and pending URLs cleanly', () => {
        const { elements } = createMediaElements();
        const { callbacks, onFailed, onLive, onTelemetry } = createCallbacks();
        const sockets: FakeWebSocket[] = [];
        const revoked: string[] = [];
        let blobCounter = 0;
        let now = 5_000;

        const engine = createGo2rtcEngine(elements, {
            createObjectUrl: () => {
                blobCounter += 1;

                return `blob:mjpeg-${blobCounter}`;
            },
            createWebSocket: (url) => {
                const ws = new FakeWebSocket(url);

                sockets.push(ws);

                return ws;
            },
            nowMs: () => now,
            revokeObjectUrl: (url) => {
                revoked.push(url);
            }
        });

        engine.start(
            {
                media: 'video',
                mode: 'mjpeg',
                muted: true,
                snapshotUrl: null,
                wsUrl: null
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'Missing WebSocket URL for MJPEG stream'
        );

        engine.start(
            {
                media: 'video',
                mode: 'mjpeg',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=mjpeg'
            },
            callbacks
        );

        const ws = sockets[0];

        ws?.emitOpen();
        expect(ws?.sent).toStrictEqual([JSON.stringify({ type: 'mjpeg' })]);
        expect(onTelemetry).toHaveBeenCalledWith({ codec: 'MJPEG' });

        // Non-string non-ArrayBuffer message is ignored safely
        ws?.emitMessage(null);

        // Frame 1 arrives and is superseded before load by frame 2 -> frame 1 pending URL revoked!
        ws?.emitMessage(new Uint8Array([0xff, 0xd8]).buffer);
        ws?.emitMessage(new Uint8Array([0xff, 0xd9]).buffer);
        expect(revoked).toStrictEqual(['blob:mjpeg-1']);
        expect(elements.mjpegImg.src).toBe('blob:mjpeg-2');

        // Frame 2 finishes loading -> emits onLive('mjpeg')
        Object.defineProperty(elements.mjpegImg, 'naturalWidth', {
            configurable: true,
            value: 1280
        });
        Object.defineProperty(elements.mjpegImg, 'naturalHeight', {
            configurable: true,
            value: 720
        });
        now = 5_180;
        elements.mjpegImg.dispatchEvent(new Event('load'));
        expect(onLive).toHaveBeenCalledTimes(1);
        expect(onLive).toHaveBeenCalledWith('mjpeg');
        expect(onTelemetry).toHaveBeenCalledWith({
            height: 720,
            latencyMs: 180,
            width: 1280
        });

        // Frame 3 loads -> revokes active frame 2 URL and updates dimensions without re-emitting onLive
        ws?.emitMessage(new Uint8Array([0xff, 0xda]).buffer);
        elements.mjpegImg.dispatchEvent(new Event('load'));
        expect(revoked).toStrictEqual(['blob:mjpeg-1', 'blob:mjpeg-2']);
        expect(onLive).toHaveBeenCalledTimes(1);

        // Spurious load with no pending URL is handled cleanly
        elements.mjpegImg.dispatchEvent(new Event('load'));

        // Frame 4 arrives (pending) then stop() revokes both active (3) and pending (4)
        ws?.emitMessage(new Uint8Array([0xff, 0xdb]).buffer);
        engine.stop();
        expect(revoked).toStrictEqual([
            'blob:mjpeg-1',
            'blob:mjpeg-2',
            'blob:mjpeg-3',
            'blob:mjpeg-4'
        ]);

        // Stale WS events after stop are ignored
        ws?.emitOpen();
        ws?.emitMessage(new ArrayBuffer(2));

        // MJPEG JSON error, WS error, WS close
        engine.start(
            {
                media: 'video',
                mode: 'mjpeg',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=mjpeg-err'
            },
            callbacks
        );
        sockets[1]?.emitMessage(JSON.stringify({ type: 'info', value: 'ok' }));
        sockets[1]?.emitMessage(JSON.stringify({ type: 'error', value: '' }));
        expect(onFailed).toHaveBeenLastCalledWith('go2rtc MJPEG error');

        engine.start(
            {
                media: 'video',
                mode: 'mjpeg',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=mjpeg-err2'
            },
            callbacks
        );
        sockets[2]?.emitError();
        sockets[2]?.emitClose();
        expect(onFailed).toHaveBeenLastCalledWith('MJPEG WebSocket error');

        engine.start(
            {
                media: 'video',
                mode: 'mjpeg',
                muted: true,
                snapshotUrl: null,
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=mjpeg-close'
            },
            callbacks
        );
        sockets[3]?.emitClose();
        expect(onFailed).toHaveBeenLastCalledWith('MJPEG WebSocket closed');
    });

    test('renders snapshot mode without WebSocket for fresh, cached, missing, and broken images', () => {
        const { elements } = createMediaElements();
        const { callbacks, onFailed, onLive, onTelemetry } = createCallbacks();
        const createWs = vi.fn<Go2rtcBrowserApis['createWebSocket']>();

        const engine = createGo2rtcEngine(elements, {
            createWebSocket: createWs
        });

        // Missing snapshotUrl fails
        engine.start(
            {
                media: 'video',
                mode: 'snapshot',
                muted: true,
                snapshotUrl: null,
                wsUrl: null
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith('No snapshot URL available');
        expect(createWs).not.toHaveBeenCalled();

        // Async load path
        engine.start(
            {
                media: 'video',
                mode: 'snapshot',
                muted: true,
                snapshotUrl: 'https://cam.example.com/snap.jpg',
                wsUrl: null
            },
            callbacks
        );
        expect(elements.snapshotImg.src).toBe(
            'https://cam.example.com/snap.jpg'
        );
        Object.defineProperty(elements.snapshotImg, 'naturalWidth', {
            configurable: true,
            value: 640
        });
        Object.defineProperty(elements.snapshotImg, 'naturalHeight', {
            configurable: true,
            value: 360
        });
        elements.snapshotImg.dispatchEvent(new Event('load'));
        expect(onTelemetry).toHaveBeenCalledWith({
            codec: 'JPEG',
            height: 360,
            latencyMs: 0,
            width: 640
        });
        expect(onLive).toHaveBeenCalledWith('snapshot');

        // Already-complete cached snapshot fires immediately
        Object.defineProperty(elements.snapshotImg, 'complete', {
            configurable: true,
            value: true
        });
        engine.start(
            {
                media: 'video',
                mode: 'snapshot',
                muted: true,
                snapshotUrl: 'https://cam.example.com/snap.jpg',
                wsUrl: null
            },
            callbacks
        );
        expect(onLive).toHaveBeenCalledTimes(2);

        // Already-complete failed frame-0 snapshot (complete === true && naturalWidth === 0) fails immediately instead of hanging
        Object.defineProperty(elements.snapshotImg, 'naturalWidth', {
            configurable: true,
            value: 0
        });
        Object.defineProperty(elements.snapshotImg, 'complete', {
            configurable: true,
            value: true
        });
        elements.snapshotImg.src = 'https://cam.example.com/failed-frame0.jpg';
        engine.start(
            {
                media: 'video',
                mode: 'snapshot',
                muted: true,
                snapshotUrl: 'https://cam.example.com/failed-frame0.jpg',
                wsUrl: null
            },
            callbacks
        );
        expect(onFailed).toHaveBeenLastCalledWith(
            'Snapshot image failed to load'
        );

        // Error path when image fails to load (including when src is already set while incomplete)
        Object.defineProperty(elements.snapshotImg, 'complete', {
            configurable: true,
            value: false
        });
        elements.snapshotImg.src = 'https://cam.example.com/broken.jpg';
        engine.start(
            {
                media: 'video',
                mode: 'snapshot',
                muted: true,
                snapshotUrl: 'https://cam.example.com/broken.jpg',
                wsUrl: null
            },
            callbacks
        );
        elements.snapshotImg.dispatchEvent(new Event('error'));
        expect(onFailed).toHaveBeenLastCalledWith(
            'Snapshot image failed to load'
        );
        expect(createWs).not.toHaveBeenCalled();
    });
});
