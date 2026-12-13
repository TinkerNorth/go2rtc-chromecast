import type { StreamMode } from '../domain/protocol';
import type { StreamTelemetry } from '../domain/state';
import type {
    StreamEngineCallbacks,
    StreamEnginePort,
    StreamStartOptions
} from '../stream/types';

export interface RecordedStreamStart {
    readonly callbacks: StreamEngineCallbacks;
    readonly options: StreamStartOptions;
}

/**
 * Strongly typed in-memory StreamEnginePort fake for deterministic receiver integration tests.
 */
export class FakeStreamEngine implements StreamEnginePort {
    public readonly mutedCalls: boolean[] = [];
    public readonly startCalls: RecordedStreamStart[] = [];
    public stopCalls = 0;

    private activeCallbacks: StreamEngineCallbacks | null = null;
    private activeMode: StreamMode | null = null;

    /**
     * Record muted state updates.
     * @param muted - Requested muted state.
     */
    public setMuted(muted: boolean): void {
        this.mutedCalls.push(muted);
    }

    /**
     * Record a stream start request and capture active callbacks.
     * @param options - Stream start options.
     * @param callbacks - Engine lifecycle callbacks.
     */
    public start(
        options: StreamStartOptions,
        callbacks: StreamEngineCallbacks
    ): void {
        this.activeCallbacks = callbacks;
        this.activeMode = options.mode;
        this.startCalls.push(Object.freeze({ callbacks, options }));
    }

    /**
     * Record a stream stop call and clear active callbacks.
     */
    public stop(): void {
        this.stopCalls += 1;
        this.activeCallbacks = null;
        this.activeMode = null;
    }

    /**
     * Emit onLive() for the currently active stream attempt.
     * @param mode - Optional explicit StreamMode override.
     */
    public emitLive(mode?: StreamMode): void {
        const resolved = mode ?? this.activeMode;

        if (this.activeCallbacks && resolved) {
            this.activeCallbacks.onLive(resolved);
        }
    }

    /**
     * Emit onTelemetry() for the currently active stream attempt.
     * @param telemetry - Partial telemetry update.
     */
    public emitTelemetry(telemetry: Partial<StreamTelemetry>): void {
        this.activeCallbacks?.onTelemetry(telemetry);
    }

    /**
     * Emit onFailed() for the currently active stream attempt.
     * @param reason - Error reason text.
     */
    public emitFailed(reason: string): void {
        this.activeCallbacks?.onFailed(reason);
    }
}
