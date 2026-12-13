import { afterEach, describe, expect, test, vi } from 'vitest';
import {
    GO2RTC_CAST_NAMESPACE,
    type CafLoadPayload,
    type OutgoingBusMessage
} from '../../domain/protocol';
import { createCafRuntime } from '../cafRuntime';

type MockListener = (event: unknown) => void;
type MockInterceptorFn = (request: unknown) => unknown;

/**
 * Stand-in for cast.framework.CastReceiverOptions.
 */
class MockCastReceiverOptions {
    public customNamespaces?: Record<string, string>;
    public disableIdleTimeout?: boolean;
}

interface MockCafEnv {
    readonly dispatchCustomMessage: (
        namespace: string,
        event: { readonly data: unknown; readonly senderId?: string }
    ) => void;
    readonly dispatchSystemEvent: (type: string) => void;
    readonly getStartOptions: () => MockCastReceiverOptions | null;
    readonly interceptors: Map<string, MockInterceptorFn | null>;
    readonly mocks: {
        readonly sendCustomMessage: ReturnType<
            typeof vi.fn<
                (
                    namespace: string,
                    senderId: string | undefined,
                    message: unknown
                ) => void
            >
        >;
        readonly setApplicationState: ReturnType<
            typeof vi.fn<(statusText: string) => void>
        >;
        readonly stop: ReturnType<typeof vi.fn<() => void>>;
    };
}

/**
 * Install a typed in-memory mock of global cast.framework via vi.stubGlobal.
 * @returns MockCafEnv harness.
 */
function installMockCaf(): MockCafEnv {
    const customListeners = new Map<string, Set<MockListener>>();
    const systemListeners = new Map<string, Set<MockListener>>();
    const interceptors = new Map<string, MockInterceptorFn | null>();

    let startOptions: MockCastReceiverOptions | null = null;

    const sendCustomMessage =
        vi.fn<
            (
                namespace: string,
                senderId: string | undefined,
                message: unknown
            ) => void
        >();
    const setApplicationState = vi.fn<(statusText: string) => void>();
    const stop = vi.fn<() => void>();

    const addListener = (
        map: Map<string, Set<MockListener>>,
        key: string,
        listener: MockListener
    ): void => {
        let bucket = map.get(key);

        if (!bucket) {
            bucket = new Set();
            map.set(key, bucket);
        }

        bucket.add(listener);
    };

    const removeListener = (
        map: Map<string, Set<MockListener>>,
        key: string,
        listener: MockListener
    ): void => {
        map.get(key)?.delete(listener);
    };

    const playerManager = {
        setMessageInterceptor: (
            type: string,
            fn: MockInterceptorFn | null
        ): void => {
            interceptors.set(type, fn);
        }
    };

    const context = {
        addCustomMessageListener: (
            namespace: string,
            listener: MockListener
        ): void => {
            addListener(customListeners, namespace, listener);
        },
        addEventListener: (type: string, listener: MockListener): void => {
            addListener(systemListeners, type, listener);
        },
        getPlayerManager: (): typeof playerManager => playerManager,
        removeCustomMessageListener: (
            namespace: string,
            listener: MockListener
        ): void => {
            removeListener(customListeners, namespace, listener);
        },
        removeEventListener: (type: string, listener: MockListener): void => {
            removeListener(systemListeners, type, listener);
        },
        sendCustomMessage,
        setApplicationState,
        start: (options: MockCastReceiverOptions): void => {
            startOptions = options;
        },
        stop
    };

    vi.stubGlobal('cast', {
        framework: {
            CastReceiverContext: {
                getInstance: (): typeof context => context
            },
            CastReceiverOptions: MockCastReceiverOptions,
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
                    JSON: 'json',
                    STRING: 'string'
                }
            }
        }
    });

    return {
        dispatchCustomMessage: (namespace, event): void => {
            for (const listener of [
                ...(customListeners.get(namespace) ?? [])
            ]) {
                listener(event);
            }
        },
        dispatchSystemEvent: (type): void => {
            for (const listener of [...(systemListeners.get(type) ?? [])]) {
                listener({});
            }
        },
        getStartOptions: (): MockCastReceiverOptions | null => startOptions,
        interceptors,
        mocks: {
            sendCustomMessage,
            setApplicationState,
            stop
        }
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('createCafRuntime', () => {
    test('configures JSON custom namespace and disableIdleTimeout on start(), stopApplication(), and setApplicationState()', () => {
        const env = installMockCaf();
        const runtime = createCafRuntime();

        runtime.start();

        const options = env.getStartOptions();

        expect(options?.disableIdleTimeout).toBe(true);
        expect(options?.customNamespaces).toStrictEqual({
            [GO2RTC_CAST_NAMESPACE]: 'json'
        });

        runtime.setApplicationState('Front Door');
        expect(env.mocks.setApplicationState).toHaveBeenCalledWith(
            'Front Door'
        );

        const statusMsg: OutgoingBusMessage = {
            activeMode: 'mse',
            codec: 'avc1.640029',
            latencyMs: 110,
            phase: 'live',
            ringId: 'ring-1',
            title: 'Front Door',
            type: 'STATUS',
            version: '1.0.0'
        };

        runtime.sendCustomMessage(GO2RTC_CAST_NAMESPACE, statusMsg);
        expect(env.mocks.sendCustomMessage).toHaveBeenCalledWith(
            GO2RTC_CAST_NAMESPACE,
            undefined,
            statusMsg
        );

        runtime.stopApplication();
        expect(env.mocks.stop).toHaveBeenCalledTimes(1);

        // Guarded sendCustomMessage and setApplicationState swallow teardown/disconnected-sender throws
        env.mocks.sendCustomMessage.mockImplementationOnce(() => {
            throw new Error('Sender disconnected');
        });
        env.mocks.setApplicationState.mockImplementationOnce(() => {
            throw new Error('Context shutting down');
        });

        expect(() => {
            runtime.sendCustomMessage(GO2RTC_CAST_NAMESPACE, statusMsg);
            runtime.setApplicationState('Idle');
        }).not.toThrow();
    });

    test('subscribes and cleans up custom message listeners and system events', () => {
        const env = installMockCaf();
        const runtime = createCafRuntime();
        const received: unknown[] = [];
        const onReady = vi.fn();
        const onShutdown = vi.fn();

        const unsubCustom = runtime.addCustomMessageListener(
            GO2RTC_CAST_NAMESPACE,
            (event) => {
                received.push(event);
            }
        );
        const unsubSystem = runtime.subscribeSystemEvents({
            onReady,
            onShutdown
        });

        env.dispatchCustomMessage(GO2RTC_CAST_NAMESPACE, {
            data: { type: 'PING' },
            senderId: 'sender-1'
        });
        env.dispatchSystemEvent('ready');
        env.dispatchSystemEvent('shutdown');

        expect(received).toStrictEqual([
            { data: { type: 'PING' }, senderId: 'sender-1' }
        ]);
        expect(onReady).toHaveBeenCalledTimes(1);
        expect(onShutdown).toHaveBeenCalledTimes(1);

        unsubCustom();
        unsubSystem();

        env.dispatchCustomMessage(GO2RTC_CAST_NAMESPACE, {
            data: { type: 'PING' },
            senderId: 'sender-2'
        });
        env.dispatchSystemEvent('ready');
        env.dispatchSystemEvent('shutdown');

        expect(received).toHaveLength(1);
        expect(onReady).toHaveBeenCalledTimes(1);
        expect(onShutdown).toHaveBeenCalledTimes(1);
    });

    test('installs LOAD and STOP interceptors, extracts normalized CafLoadPayload, and cleans up', () => {
        const env = installMockCaf();
        const runtime = createCafRuntime();
        const seenPayloads: CafLoadPayload[] = [];
        const onStop = vi.fn();

        const removeInterceptors = runtime.installInterceptors({
            onLoad: (payload): boolean => {
                seenPayloads.push(payload);

                return Boolean(payload.contentId?.startsWith('ws'));
            },
            onStop
        });

        const loadInterceptor = env.interceptors.get('LOAD');
        const stopInterceptor = env.interceptors.get('STOP');

        expect(loadInterceptor).toBeDefined();
        expect(stopInterceptor).toBeDefined();

        // Full go2rtc LOAD -> intercepted, returns null
        const wsRequest = {
            media: {
                contentId: 'wss://go2rtc.example.com/api/ws?src=front',
                customData: { title: 'Door' },
                metadata: {
                    images: [{ url: 'https://cam.example.com/front.jpg' }],
                    subtitle: 'Motion',
                    title: 'Meta Door'
                }
            }
        };

        expect(loadInterceptor?.(wsRequest)).toBeNull();
        expect(seenPayloads[0]).toStrictEqual({
            contentId: 'wss://go2rtc.example.com/api/ws?src=front',
            customData: { title: 'Door' },
            metadataImageUrl: 'https://cam.example.com/front.jpg',
            metadataSubtitle: 'Motion',
            metadataTitle: 'Meta Door'
        });

        // Fallback to contentUrl and non-go2rtc request -> passes through untouched
        const fallbackRequest = {
            media: {
                contentId: '',
                contentUrl: 'https://media.example.com/video.mp4',
                metadata: {
                    images: ['not-an-object']
                }
            }
        };

        expect(loadInterceptor?.(fallbackRequest)).toBe(fallbackRequest);
        expect(seenPayloads[1]).toStrictEqual({
            contentId: 'https://media.example.com/video.mp4',
            customData: undefined,
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });

        // Missing metadata object handled safely
        const noMetaRequest = {
            media: {
                contentId: 'https://media.example.com/plain.mp4'
            }
        };

        expect(loadInterceptor?.(noMetaRequest)).toBe(noMetaRequest);
        expect(seenPayloads[2]).toStrictEqual({
            contentId: 'https://media.example.com/plain.mp4',
            customData: undefined,
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });

        // Missing media object handled safely
        const emptyRequest = {};

        expect(loadInterceptor?.(emptyRequest)).toBe(emptyRequest);
        expect(seenPayloads[3]).toStrictEqual({
            contentId: null,
            customData: undefined,
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });

        // STOP interceptor invokes onStop and returns request
        const stopReq = { type: 'STOP' };

        expect(stopInterceptor?.(stopReq)).toBe(stopReq);
        expect(onStop).toHaveBeenCalledTimes(1);

        // Cleanup clears both interceptors to null
        removeInterceptors();
        expect(env.interceptors.get('LOAD')).toBeNull();
        expect(env.interceptors.get('STOP')).toBeNull();
    });
});
