import {
    GO2RTC_CAST_NAMESPACE,
    type CafLoadPayload,
    type OutgoingBusMessage
} from '../domain/protocol';
import type {
    CastCustomMessageEvent,
    CastInterceptorHandlers,
    CastRuntimePort,
    CastSystemEventCallbacks
} from './types';

/**
 * Narrow an unknown value to a non-null plain object record.
 * @param value - Candidate value.
 * @returns True when value is a non-null non-array object.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a non-empty string value from an unknown field.
 * @param value - Candidate field value.
 * @returns Non-empty string or null.
 */
function readString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Extract normalized go2rtc load fields from a CAF LoadRequestData instance.
 * @param request - CAF LoadRequestData passed to the LOAD message interceptor.
 * @returns Frozen CafLoadPayload.
 */
function extractCafLoadPayload(
    request: framework.messages.LoadRequestData
): CafLoadPayload {
    const media: unknown = request.media;

    if (!isRecord(media)) {
        return Object.freeze({
            contentId: null,
            customData: undefined,
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });
    }

    const contentId =
        readString(media['contentId']) ?? readString(media['contentUrl']);
    const metadata = isRecord(media['metadata']) ? media['metadata'] : null;
    const rawImages = metadata?.['images'];
    const firstImage =
        Array.isArray(rawImages) && isRecord(rawImages[0])
            ? rawImages[0]
            : null;

    return Object.freeze({
        contentId,
        customData: media['customData'],
        metadataImageUrl: readString(firstImage?.['url']),
        metadataSubtitle: readString(metadata?.['subtitle']),
        metadataTitle: readString(metadata?.['title'])
    });
}

/**
 * Create the live browser Google Cast CAF v3 runtime adapter.
 * @returns Frozen CastRuntimePort backed by cast.framework.CastReceiverContext.
 */
export function createCafRuntime(): CastRuntimePort {
    const context = cast.framework.CastReceiverContext.getInstance();
    const playerManager = context.getPlayerManager();

    return Object.freeze({
        addCustomMessageListener: (
            namespace: string,
            listener: (event: CastCustomMessageEvent) => void
        ): (() => void) => {
            const handler = (event: framework.system.Message): void => {
                listener({
                    data: event.data,
                    senderId: event.senderId
                });
            };

            context.addCustomMessageListener(namespace, handler);

            return (): void => {
                context.removeCustomMessageListener(namespace, handler);
            };
        },
        installInterceptors: (
            handlers: CastInterceptorHandlers
        ): (() => void) => {
            const { MessageType } = cast.framework.messages;
            const register = <TRequest>(
                type: framework.messages.MessageType,
                fn: ((request: TRequest) => TRequest | null) | null
            ): void => {
                Reflect.apply(
                    playerManager.setMessageInterceptor.bind(playerManager),
                    playerManager,
                    [type, fn]
                );
            };

            register<framework.messages.LoadRequestData>(
                MessageType.LOAD,
                (request) => {
                    if (handlers.onLoad(extractCafLoadPayload(request))) {
                        return null;
                    }

                    return request;
                }
            );

            register<framework.messages.RequestData>(
                MessageType.STOP,
                (request) => {
                    handlers.onStop();

                    return request;
                }
            );

            return (): void => {
                register(MessageType.LOAD, null);
                register(MessageType.STOP, null);
            };
        },
        sendCustomMessage: (
            namespace: string,
            message: OutgoingBusMessage
        ): void => {
            try {
                context.sendCustomMessage(namespace, undefined, message);
            } catch {
                // Ignore disconnected sender or receiver teardown races.
            }
        },
        setApplicationState: (statusText: string): void => {
            try {
                context.setApplicationState(statusText);
            } catch {
                // Ignore receiver teardown races when updating Cast status text.
            }
        },
        start: (): void => {
            const options = new cast.framework.CastReceiverOptions();

            options.disableIdleTimeout = true;
            options.customNamespaces = {
                [GO2RTC_CAST_NAMESPACE]: cast.framework.system.MessageType.JSON
            };

            context.start(options);
        },
        stopApplication: (): void => {
            context.stop();
        },
        subscribeSystemEvents: (
            callbacks: CastSystemEventCallbacks
        ): (() => void) => {
            const { EventType } = cast.framework.system;
            const onReady = (): void => {
                callbacks.onReady();
            };
            const onShutdown = (): void => {
                callbacks.onShutdown();
            };

            context.addEventListener(EventType.READY, onReady);
            context.addEventListener(EventType.SHUTDOWN, onShutdown);

            return (): void => {
                context.removeEventListener(EventType.READY, onReady);
                context.removeEventListener(EventType.SHUTDOWN, onShutdown);
            };
        }
    });
}
