import {
    createEmptyTelemetry,
    type ReceiverEffect,
    type ReceiverEvent,
    type ReceiverState
} from './state';

export interface ReduceResult {
    readonly effects: readonly ReceiverEffect[];
    readonly state: ReceiverState;
}

/**
 * Build a ReduceResult containing a frozen state and frozen effects list.
 * @param state - Next ReceiverState.
 * @param effects - Side effects to execute.
 * @returns Frozen ReduceResult.
 */
function result(
    state: ReceiverState,
    effects: readonly ReceiverEffect[] = []
): ReduceResult {
    return Object.freeze({
        effects: Object.freeze([...effects]),
        state
    });
}

/**
 * Handle failure or watchdog timeout for the active stream attempt, advancing fallback modes cleanly.
 * @param state - Current ReceiverState.
 * @param generation - Load generation that failed or timed out.
 * @param reason - Human-readable error message.
 * @returns ReduceResult advancing to next fallback mode or transitioning to error phase.
 */
function handleAttemptFailure(
    state: ReceiverState,
    generation: number,
    reason: string
): ReduceResult {
    const { session } = state;

    if (session?.generation !== generation) {
        return result(state);
    }

    const nextModeIndex = session.activeModeIndex + 1;
    const nextMode = session.request.modes[nextModeIndex];

    if (nextMode !== undefined) {
        const nextPhase = nextMode === 'snapshot' ? 'snapshot' : 'reconnecting';
        const nextSession = Object.freeze({
            ...session,
            activeMode: nextMode,
            activeModeIndex: nextModeIndex,
            liveFrameVisible: false,
            reconnectCount: session.reconnectCount + 1
        });
        const nextState: ReceiverState = Object.freeze({
            ...state,
            errorMessage: null,
            phase: nextPhase,
            session: nextSession,
            telemetry: createEmptyTelemetry()
        });
        const effects: ReceiverEffect[] = [
            Object.freeze({ type: 'StopStream' }),
            Object.freeze({ type: 'ClearWatchdog' }),
            Object.freeze({
                generation: session.generation,
                media: session.request.media,
                mode: nextMode,
                muted: session.muted,
                snapshotUrl: session.request.snapshotUrl,
                type: 'StartStream',
                wsUrl: session.request.wsUrl
            })
        ];

        if (nextMode !== 'snapshot') {
            effects.push(
                Object.freeze({
                    generation: session.generation,
                    type: 'ArmWatchdog'
                })
            );
        }

        effects.push(Object.freeze({ type: 'BroadcastStatus' }));

        return result(nextState, effects);
    }

    const failedSession = Object.freeze({
        ...session,
        liveFrameVisible: false
    });
    const failedState: ReceiverState = Object.freeze({
        ...state,
        errorMessage: reason,
        phase: 'error',
        session: failedSession
    });

    return result(failedState, [
        Object.freeze({ type: 'StopStream' }),
        Object.freeze({ type: 'ClearWatchdog' }),
        Object.freeze({ type: 'BroadcastStatus' }),
        Object.freeze({ type: 'ScheduleErrorDismiss' })
    ]);
}

/**
 * Pure immutable finite state machine transition function for the go2rtc Cast receiver.
 * @param state - Current immutable ReceiverState.
 * @param event - Incoming ReceiverEvent.
 * @param nowMs - Current monotonic/epoch timestamp in milliseconds.
 * @returns Next immutable ReceiverState paired with side effects to execute.
 */
export function reduceReceiver(
    state: ReceiverState,
    event: ReceiverEvent,
    nowMs: number
): ReduceResult {
    switch (event.type) {
        case 'PlayRequested': {
            const { command } = event;
            const nextGeneration = state.loadGeneration + 1;
            const firstMode = command.modes[0];
            const initialPhase =
                firstMode === 'snapshot' ? 'snapshot' : 'connecting';
            const autoCloseRemainingSec =
                command.autoCloseSec > 0 ? command.autoCloseSec : null;
            const nextSession = Object.freeze({
                activeMode: firstMode,
                activeModeIndex: 0,
                autoCloseRemainingSec,
                generation: nextGeneration,
                liveFrameVisible: false,
                muted: command.muted,
                reconnectCount: 0,
                request: command,
                startedAtMs: nowMs
            });
            const nextState: ReceiverState = Object.freeze({
                ...state,
                errorMessage: null,
                loadGeneration: nextGeneration,
                phase: initialPhase,
                session: nextSession,
                statsVisible: command.showStats,
                telemetry: createEmptyTelemetry()
            });
            const effects: ReceiverEffect[] = [
                Object.freeze({ type: 'StopStream' }),
                Object.freeze({ type: 'ClearWatchdog' }),
                Object.freeze({ type: 'StopAutoClose' }),
                Object.freeze({
                    generation: nextGeneration,
                    media: command.media,
                    mode: firstMode,
                    muted: command.muted,
                    snapshotUrl: command.snapshotUrl,
                    type: 'StartStream',
                    wsUrl: command.wsUrl
                })
            ];

            if (firstMode !== 'snapshot') {
                effects.push(
                    Object.freeze({
                        generation: nextGeneration,
                        type: 'ArmWatchdog'
                    })
                );
            }

            if (command.autoCloseSec > 0) {
                effects.push(
                    Object.freeze({
                        seconds: command.autoCloseSec,
                        type: 'StartAutoClose'
                    })
                );
            }

            effects.push(Object.freeze({ type: 'BroadcastStatus' }));

            return result(nextState, effects);
        }
        case 'StreamLive': {
            const { session } = state;

            if (session?.generation !== event.generation) {
                return result(state);
            }

            const nextPhase = event.mode === 'snapshot' ? 'snapshot' : 'live';
            const liveFrameVisible = event.mode !== 'snapshot';
            const changed =
                state.phase !== nextPhase ||
                session.liveFrameVisible !== liveFrameVisible;
            const nextState: ReceiverState = Object.freeze({
                ...state,
                errorMessage: null,
                phase: nextPhase,
                session: Object.freeze({
                    ...session,
                    liveFrameVisible
                })
            });
            const effects: ReceiverEffect[] = [
                Object.freeze({ type: 'ClearWatchdog' })
            ];

            if (changed) {
                effects.push(Object.freeze({ type: 'BroadcastStatus' }));
            }

            return result(nextState, effects);
        }
        case 'TelemetryUpdated': {
            const { session } = state;

            if (session?.generation !== event.generation) {
                return result(state);
            }

            const nextTelemetry = Object.freeze({
                bufferSec:
                    event.telemetry.bufferSec !== undefined
                        ? event.telemetry.bufferSec
                        : state.telemetry.bufferSec,
                codec:
                    event.telemetry.codec !== undefined
                        ? event.telemetry.codec
                        : state.telemetry.codec,
                height:
                    event.telemetry.height !== undefined
                        ? event.telemetry.height
                        : state.telemetry.height,
                latencyMs:
                    event.telemetry.latencyMs !== undefined
                        ? event.telemetry.latencyMs
                        : state.telemetry.latencyMs,
                width:
                    event.telemetry.width !== undefined
                        ? event.telemetry.width
                        : state.telemetry.width
            });

            return result(
                Object.freeze({
                    ...state,
                    telemetry: nextTelemetry
                })
            );
        }
        case 'StreamFailed':
            return handleAttemptFailure(state, event.generation, event.reason);
        case 'WatchdogTimeout':
            return handleAttemptFailure(
                state,
                event.generation,
                'Stream connection timed out'
            );
        case 'SetMutedRequested': {
            if (!state.session) {
                return result(state);
            }

            const nextState: ReceiverState = Object.freeze({
                ...state,
                session: Object.freeze({
                    ...state.session,
                    muted: event.muted
                })
            });

            return result(nextState, [
                Object.freeze({
                    muted: event.muted,
                    type: 'ApplyMuted'
                })
            ]);
        }
        case 'ToggleStatsRequested': {
            const nextVisible = event.enabled ?? !state.statsVisible;

            return result(
                Object.freeze({
                    ...state,
                    statsVisible: nextVisible
                })
            );
        }
        case 'PingRequested':
            return result(state, [Object.freeze({ type: 'BroadcastStatus' })]);
        case 'AutoCloseTick': {
            const { session } = state;

            if (session?.autoCloseRemainingSec == null) {
                return result(state);
            }

            const nextRemaining = session.autoCloseRemainingSec - 1;

            if (nextRemaining <= 0) {
                const idleState: ReceiverState = Object.freeze({
                    ...state,
                    errorMessage: null,
                    phase: 'idle',
                    session: null,
                    telemetry: createEmptyTelemetry()
                });

                return result(idleState, [
                    Object.freeze({ type: 'StopStream' }),
                    Object.freeze({ type: 'ClearWatchdog' }),
                    Object.freeze({ type: 'StopAutoClose' }),
                    Object.freeze({ type: 'BroadcastStatus' }),
                    Object.freeze({ type: 'StopApplication' })
                ]);
            }

            return result(
                Object.freeze({
                    ...state,
                    session: Object.freeze({
                        ...session,
                        autoCloseRemainingSec: nextRemaining
                    })
                })
            );
        }
        case 'StopRequested': {
            const idleState: ReceiverState = Object.freeze({
                ...state,
                errorMessage: null,
                phase: 'idle',
                session: null,
                telemetry: createEmptyTelemetry()
            });
            const effects: ReceiverEffect[] = [
                Object.freeze({ type: 'StopStream' }),
                Object.freeze({ type: 'ClearWatchdog' }),
                Object.freeze({ type: 'StopAutoClose' }),
                Object.freeze({ type: 'BroadcastStatus' })
            ];

            if (event.closeReceiver) {
                effects.push(Object.freeze({ type: 'StopApplication' }));
            }

            return result(idleState, effects);
        }
        case 'ClockUpdated':
            return result(
                Object.freeze({
                    ...state,
                    ambientClock: event.clockText
                })
            );
        case 'ErrorDismissed':
            return result(
                Object.freeze({
                    ...state,
                    errorMessage: null
                })
            );
        case 'ShutdownRequested': {
            const idleState: ReceiverState = Object.freeze({
                ...state,
                errorMessage: null,
                phase: 'idle',
                session: null,
                telemetry: createEmptyTelemetry()
            });

            return result(idleState, [
                Object.freeze({ type: 'StopStream' }),
                Object.freeze({ type: 'ClearWatchdog' }),
                Object.freeze({ type: 'StopAutoClose' })
            ]);
        }
    }
}
