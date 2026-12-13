import type {
    CastCustomMessageEvent,
    CastInterceptorHandlers,
    CastRuntimePort,
    CastSystemEventCallbacks
} from '../cast/types';
import type { CafLoadPayload, OutgoingBusMessage } from '../domain/protocol';

export interface SentCustomMessage {
    readonly message: OutgoingBusMessage;
    readonly namespace: string;
}

/**
 * Strongly typed in-memory implementation of CastRuntimePort for unit and integration tests.
 */
export class FakeCastRuntime implements CastRuntimePort {
    public readonly applicationStates: string[] = [];
    public readonly sentMessages: SentCustomMessage[] = [];
    public started = false;
    public stopApplicationCalls = 0;

    private readonly customListeners = new Map<
        string,
        Set<(event: CastCustomMessageEvent) => void>
    >();
    private interceptors: CastInterceptorHandlers | null = null;
    private readonly systemSubscribers = new Set<CastSystemEventCallbacks>();

    /**
     * Return active custom message listener count across all namespaces.
     * @returns Listener count.
     */
    public customListenerCount(): number {
        let count = 0;

        for (const bucket of this.customListeners.values()) {
            count += bucket.size;
        }

        return count;
    }

    /**
     * Return active system event subscriber count.
     * @returns Subscriber count.
     */
    public systemSubscriberCount(): number {
        return this.systemSubscribers.size;
    }

    /**
     * Return true when CAF interceptors are currently installed.
     * @returns True if installed.
     */
    public hasInterceptors(): boolean {
        return this.interceptors !== null;
    }

    /**
     * Deliver a custom message to registered listeners on the given namespace.
     * @param namespace - Cast custom namespace.
     * @param data - Raw payload object or string.
     * @param senderId - Optional sender identifier.
     */
    public receiveCustomMessage(
        namespace: string,
        data: unknown,
        senderId = 'ha-sender-1'
    ): void {
        const listeners = [...(this.customListeners.get(namespace) ?? [])];

        for (const listener of listeners) {
            listener({ data, senderId });
        }
    }

    /**
     * Trigger CAF READY system event.
     */
    public emitReady(): void {
        for (const subscriber of [...this.systemSubscribers]) {
            subscriber.onReady();
        }
    }

    /**
     * Trigger CAF SHUTDOWN system event.
     */
    public emitShutdown(): void {
        for (const subscriber of [...this.systemSubscribers]) {
            subscriber.onShutdown();
        }
    }

    /**
     * Invoke the registered CAF LOAD interceptor.
     * @param payload - Normalized CafLoadPayload.
     * @returns True when intercepted (Shaka load suppressed).
     */
    public triggerLoadInterceptor(payload: CafLoadPayload): boolean {
        return this.interceptors?.onLoad(payload) ?? false;
    }

    /**
     * Invoke the registered CAF STOP interceptor.
     */
    public triggerStopInterceptor(): void {
        this.interceptors?.onStop();
    }

    /**
     * Register a custom message listener on a Cast namespace.
     * @param namespace - Cast custom namespace.
     * @param listener - Callback invoked on incoming messages.
     * @returns Unsubscribe function.
     */
    public addCustomMessageListener(
        namespace: string,
        listener: (event: CastCustomMessageEvent) => void
    ): () => void {
        let bucket = this.customListeners.get(namespace);

        if (!bucket) {
            bucket = new Set();
            this.customListeners.set(namespace, bucket);
        }

        bucket.add(listener);

        return (): void => {
            this.customListeners.get(namespace)?.delete(listener);
        };
    }

    /**
     * Install CAF LOAD and STOP interceptors.
     * @param handlers - Interceptor callbacks.
     * @returns Cleanup function removing interceptors.
     */
    public installInterceptors(handlers: CastInterceptorHandlers): () => void {
        this.interceptors = handlers;

        return (): void => {
            this.interceptors = null;
        };
    }

    /**
     * Record an outgoing custom bus message.
     * @param namespace - Cast custom namespace.
     * @param message - Outgoing STATUS or ERROR message.
     */
    public sendCustomMessage(
        namespace: string,
        message: OutgoingBusMessage
    ): void {
        this.sentMessages.push(Object.freeze({ message, namespace }));
    }

    /**
     * Record CAF application state updates.
     * @param statusText - Status text shown on Cast controller cards.
     */
    public setApplicationState(statusText: string): void {
        this.applicationStates.push(statusText);
    }

    /**
     * Mark the runtime started.
     */
    public start(): void {
        this.started = true;
    }

    /**
     * Record a stopApplication() invocation.
     */
    public stopApplication(): void {
        this.stopApplicationCalls += 1;
    }

    /**
     * Subscribe to CAF READY and SHUTDOWN system events.
     * @param callbacks - System lifecycle callbacks.
     * @returns Unsubscribe function.
     */
    public subscribeSystemEvents(
        callbacks: CastSystemEventCallbacks
    ): () => void {
        this.systemSubscribers.add(callbacks);

        return (): void => {
            this.systemSubscribers.delete(callbacks);
        };
    }
}
