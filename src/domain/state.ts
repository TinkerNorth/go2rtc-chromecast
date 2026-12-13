import type {
    OutgoingStatusMessage,
    PlayRequest,
    ReceiverPhase,
    StreamMode
} from './protocol';

export interface StreamTelemetry {
    readonly bufferSec: number | null;
    readonly codec: string | null;
    readonly height: number | null;
    readonly latencyMs: number | null;
    readonly width: number | null;
}

export interface ActiveSession {
    readonly activeMode: StreamMode;
    readonly activeModeIndex: number;
    readonly autoCloseRemainingSec: number | null;
    readonly generation: number;
    readonly liveFrameVisible: boolean;
    readonly muted: boolean;
    readonly reconnectCount: number;
    readonly request: PlayRequest;
    readonly startedAtMs: number;
}

export interface ReceiverState {
    readonly ambientClock: string;
    readonly errorMessage: string | null;
    readonly loadGeneration: number;
    readonly phase: ReceiverPhase;
    readonly session: ActiveSession | null;
    readonly statsVisible: boolean;
    readonly telemetry: StreamTelemetry;
}

export type ReceiverEvent =
    | {
          readonly command: PlayRequest;
          readonly type: 'PlayRequested';
      }
    | {
          readonly closeReceiver: boolean;
          readonly type: 'StopRequested';
      }
    | {
          readonly enabled: boolean | undefined;
          readonly type: 'ToggleStatsRequested';
      }
    | {
          readonly muted: boolean;
          readonly type: 'SetMutedRequested';
      }
    | {
          readonly type: 'PingRequested';
      }
    | {
          readonly generation: number;
          readonly mode: StreamMode;
          readonly type: 'StreamLive';
      }
    | {
          readonly generation: number;
          readonly telemetry: Partial<StreamTelemetry>;
          readonly type: 'TelemetryUpdated';
      }
    | {
          readonly generation: number;
          readonly reason: string;
          readonly type: 'StreamFailed';
      }
    | {
          readonly generation: number;
          readonly type: 'WatchdogTimeout';
      }
    | {
          readonly type: 'AutoCloseTick';
      }
    | {
          readonly clockText: string;
          readonly type: 'ClockUpdated';
      }
    | {
          readonly type: 'ErrorDismissed';
      }
    | {
          readonly type: 'ShutdownRequested';
      };

export type ReceiverEffect =
    | {
          readonly generation: number;
          readonly media: string;
          readonly mode: StreamMode;
          readonly muted: boolean;
          readonly snapshotUrl: string | null;
          readonly type: 'StartStream';
          readonly wsUrl: string | null;
      }
    | {
          readonly type: 'StopStream';
      }
    | {
          readonly muted: boolean;
          readonly type: 'ApplyMuted';
      }
    | {
          readonly generation: number;
          readonly type: 'ArmWatchdog';
      }
    | {
          readonly type: 'ClearWatchdog';
      }
    | {
          readonly seconds: number;
          readonly type: 'StartAutoClose';
      }
    | {
          readonly type: 'StopAutoClose';
      }
    | {
          readonly type: 'BroadcastStatus';
      }
    | {
          readonly type: 'StopApplication';
      }
    | {
          readonly type: 'ScheduleErrorDismiss';
      };

/**
 * Create an empty frozen StreamTelemetry snapshot.
 * @returns Frozen StreamTelemetry with all metrics null.
 */
export function createEmptyTelemetry(): StreamTelemetry {
    return Object.freeze({
        bufferSec: null,
        codec: null,
        height: null,
        latencyMs: null,
        width: null
    });
}

/**
 * Create the initial idle ReceiverState.
 * @returns Frozen idle ReceiverState.
 */
export function createInitialState(): ReceiverState {
    return Object.freeze({
        ambientClock: '',
        errorMessage: null,
        loadGeneration: 0,
        phase: 'idle',
        session: null,
        statsVisible: false,
        telemetry: createEmptyTelemetry()
    });
}

/**
 * Build an outgoing STATUS bus message reflecting current ReceiverState.
 * @param state - Active immutable ReceiverState.
 * @param version - Receiver client version string.
 * @returns Frozen OutgoingStatusMessage.
 */
export function buildStatusMessage(
    state: ReceiverState,
    version: string
): OutgoingStatusMessage {
    return Object.freeze({
        activeMode: state.session?.activeMode ?? null,
        codec: state.telemetry.codec,
        latencyMs: state.telemetry.latencyMs,
        phase: state.phase,
        ringId: state.session?.request.ringId ?? null,
        title: state.session?.request.title ?? '',
        type: 'STATUS',
        version
    });
}
