import type { CafLoadPayload, OutgoingBusMessage } from '../domain/protocol';

export interface CastCustomMessageEvent {
    readonly data: unknown;
    readonly senderId?: string;
}

export interface CastSystemEventCallbacks {
    readonly onReady: () => void;
    readonly onShutdown: () => void;
}

export interface CastInterceptorHandlers {
    readonly onLoad: (payload: CafLoadPayload) => boolean;
    readonly onStop: () => void;
}

export interface CastRuntimePort {
    readonly addCustomMessageListener: (
        namespace: string,
        listener: (event: CastCustomMessageEvent) => void
    ) => () => void;
    readonly installInterceptors: (
        handlers: CastInterceptorHandlers
    ) => () => void;
    readonly sendCustomMessage: (
        namespace: string,
        message: OutgoingBusMessage
    ) => void;
    readonly setApplicationState: (statusText: string) => void;
    readonly start: () => void;
    readonly stopApplication: () => void;
    readonly subscribeSystemEvents: (
        callbacks: CastSystemEventCallbacks
    ) => () => void;
}
