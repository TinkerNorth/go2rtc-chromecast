import type { StreamMode } from '../domain/protocol';
import type { StreamTelemetry } from '../domain/state';

export interface StreamStartOptions {
    readonly media: string;
    readonly mode: StreamMode;
    readonly muted: boolean;
    readonly snapshotUrl: string | null;
    readonly wsUrl: string | null;
}

export interface StreamEngineCallbacks {
    readonly onFailed: (reason: string) => void;
    readonly onLive: (mode: StreamMode) => void;
    readonly onTelemetry: (telemetry: Partial<StreamTelemetry>) => void;
}

export interface StreamEnginePort {
    readonly setMuted: (muted: boolean) => void;
    readonly start: (
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ) => void;
    readonly stop: () => void;
}

export interface StreamMediaElements {
    readonly mjpegImg: HTMLImageElement;
    readonly snapshotImg: HTMLImageElement;
    readonly video: HTMLVideoElement;
}

export interface WebSocketLike {
    addEventListener: (
        type: 'close' | 'error' | 'message' | 'open',
        listener: (event: Event) => void
    ) => void;
    binaryType: BinaryType;
    close: () => void;
    readonly readyState: number;
    send: (data: string) => void;
}

export interface TimeRangesLike {
    end: (index: number) => number;
    readonly length: number;
    start: (index: number) => number;
}

export interface SourceBufferLike {
    addEventListener: (
        type: 'error' | 'updateend',
        listener: () => void
    ) => void;
    appendBuffer: (data: BufferSource) => void;
    readonly buffered: TimeRangesLike;
    mode: AppendMode;
    remove: (start: number, end: number) => void;
    readonly updating: boolean;
}

export interface MediaSourceLike {
    addEventListener: (
        type: 'sourceopen',
        listener: () => void,
        options?: { readonly once?: boolean }
    ) => void;
    addSourceBuffer: (mimeType: string) => SourceBufferLike;
    readonly readyState: ReadyState;
    setLiveSeekableRange?: (start: number, end: number) => void;
}

export interface MediaSourceHandle {
    readonly isManaged: boolean;
    readonly isTypeSupported: (mimeType: string) => boolean;
    readonly mediaSource: MediaSourceLike;
}

export interface IceCandidateLike {
    readonly candidate?: string;
    readonly protocol?: string | null;
}

export interface PeerConnectionLike {
    addEventListener: (
        type: 'connectionstatechange' | 'icecandidate' | 'track',
        listener: (event: Event) => void
    ) => void;
    addIceCandidate: (candidate: RTCIceCandidateInit) => Promise<void>;
    addTransceiver: (
        trackOrKind: string,
        init?: RTCRtpTransceiverInit
    ) => unknown;
    close: () => void;
    readonly connectionState: RTCPeerConnectionState;
    createOffer: () => Promise<RTCSessionDescriptionInit>;
    getReceivers: () => readonly { readonly track?: MediaStreamTrack | null }[];
    setLocalDescription: (
        description: RTCSessionDescriptionInit
    ) => Promise<void>;
    setRemoteDescription: (
        description: RTCSessionDescriptionInit
    ) => Promise<void>;
}

export interface MediaStreamLike {
    addTrack: (track: MediaStreamTrack) => void;
}

export interface Go2rtcBrowserApis {
    readonly createMediaSource: () => MediaSourceHandle | null;
    readonly createMediaStream: () => MediaProvider & MediaStreamLike;
    readonly createObjectUrl: (object: Blob | MediaSourceLike) => string;
    readonly createPeerConnection: (
        config: RTCConfiguration
    ) => PeerConnectionLike | null;
    readonly createWebSocket: (url: string) => WebSocketLike;
    readonly nowMs: () => number;
    readonly revokeObjectUrl: (url: string) => void;
}
