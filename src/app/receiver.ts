import type { CastRuntimePort } from '../cast/types';
import { GO2RTC_CAST_NAMESPACE } from '../domain/protocol';
import { reduceReceiver } from '../domain/reducer';
import {
    buildStatusMessage,
    createInitialState,
    type ReceiverEffect,
    type ReceiverEvent,
    type ReceiverState
} from '../domain/state';
import { deriveViewModel, formatAmbientClock } from '../domain/viewModel';
import type { StreamEnginePort } from '../stream/types';
import type { ReceiverDomRenderer } from '../ui/renderer';
import { bindCastRuntime } from './castBindings';

export const STREAM_WATCHDOG_MS = 8_000;
export const AUTO_CLOSE_TICK_MS = 1_000;
export const CLOCK_REFRESH_MS = 15_000;
export const ERROR_TOAST_DISMISS_MS = 6_000;

export interface ReceiverDependencies {
    readonly castRuntime: CastRuntimePort;
    readonly clientVersion: string;
    readonly nowMs?: () => number;
    readonly renderer: ReceiverDomRenderer;
    readonly streamEngine: StreamEnginePort;
}

export interface ReceiverController {
    readonly dispatch: (event: ReceiverEvent) => void;
    readonly dispose: () => void;
    readonly getState: () => ReceiverState;
    readonly shutdown: () => void;
    readonly start: () => void;
}

/**
 * Create a dependency-injected go2rtc Cast receiver coordinator backed by the pure FSM reducer.
 * @param deps - Injected Cast runtime, DOM renderer, stream engine, version, and clock.
 * @returns Frozen ReceiverController with deterministic start(), shutdown(), and dispose().
 */
export function createReceiver(deps: ReceiverDependencies): ReceiverController {
    const nowMs = deps.nowMs ?? ((): number => Date.now());

    let autoCloseTimer: ReturnType<typeof setInterval> | null = null;
    let clockTimer: ReturnType<typeof setInterval> | null = null;
    let disposed = false;
    let errorDismissTimer: ReturnType<typeof setTimeout> | null = null;
    let shutdownDispatched = false;
    let state: ReceiverState = createInitialState();
    let unbindCast: (() => void) | null = null;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

    /**
     * Clear any armed connect/stall watchdog timeout.
     */
    function clearWatchdog(): void {
        if (watchdogTimer !== null) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
    }

    /**
     * Arm the 8-second connect/stall watchdog bound to a specific load generation.
     * @param generation - Active single-flight load generation.
     */
    function armWatchdog(generation: number): void {
        clearWatchdog();
        watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            dispatch({
                generation,
                type: 'WatchdogTimeout'
            });
        }, STREAM_WATCHDOG_MS);
    }

    /**
     * Stop the 1-second auto-close countdown interval timer.
     */
    function stopAutoClose(): void {
        if (autoCloseTimer !== null) {
            clearInterval(autoCloseTimer);
            autoCloseTimer = null;
        }
    }

    /**
     * Start the 1-second auto-close countdown timer.
     */
    function startAutoClose(): void {
        stopAutoClose();
        autoCloseTimer = setInterval(() => {
            dispatch({ type: 'AutoCloseTick' });
        }, AUTO_CLOSE_TICK_MS);
    }

    /**
     * Clear any pending error-toast auto-dismiss timeout.
     */
    function clearErrorDismiss(): void {
        if (errorDismissTimer !== null) {
            clearTimeout(errorDismissTimer);
            errorDismissTimer = null;
        }
    }

    /**
     * Schedule automatic dismissal of the error toast banner.
     */
    function scheduleErrorDismiss(): void {
        clearErrorDismiss();
        errorDismissTimer = setTimeout(() => {
            errorDismissTimer = null;
            dispatch({ type: 'ErrorDismissed' });
        }, ERROR_TOAST_DISMISS_MS);
    }

    /**
     * Stop the ambient idle clock interval timer.
     */
    function stopClock(): void {
        if (clockTimer !== null) {
            clearInterval(clockTimer);
            clockTimer = null;
        }
    }

    /**
     * Refresh the ambient clock string in state and start periodic refreshes.
     */
    function startClock(): void {
        stopClock();
        dispatch({
            clockText: formatAmbientClock(new Date(nowMs())),
            type: 'ClockUpdated'
        });
        clockTimer = setInterval(() => {
            dispatch({
                clockText: formatAmbientClock(new Date(nowMs())),
                type: 'ClockUpdated'
            });
        }, CLOCK_REFRESH_MS);
    }

    /**
     * Execute a single side effect emitted by the pure FSM reducer.
     * @param effect - ReceiverEffect to execute.
     */
    function executeEffect(effect: ReceiverEffect): void {
        switch (effect.type) {
            case 'StartStream':
                deps.streamEngine.start(
                    {
                        media: effect.media,
                        mode: effect.mode,
                        muted: effect.muted,
                        snapshotUrl: effect.snapshotUrl,
                        wsUrl: effect.wsUrl
                    },
                    {
                        onFailed: (reason): void => {
                            dispatch({
                                generation: effect.generation,
                                reason,
                                type: 'StreamFailed'
                            });
                        },
                        onLive: (mode): void => {
                            dispatch({
                                generation: effect.generation,
                                mode,
                                type: 'StreamLive'
                            });
                        },
                        onTelemetry: (telemetry): void => {
                            dispatch({
                                generation: effect.generation,
                                telemetry,
                                type: 'TelemetryUpdated'
                            });
                        }
                    }
                );
                break;
            case 'StopStream':
                deps.streamEngine.stop();
                break;
            case 'ApplyMuted':
                deps.streamEngine.setMuted(effect.muted);
                break;
            case 'ArmWatchdog':
                armWatchdog(effect.generation);
                break;
            case 'ClearWatchdog':
                clearWatchdog();
                break;
            case 'StartAutoClose':
                startAutoClose();
                break;
            case 'StopAutoClose':
                stopAutoClose();
                break;
            case 'BroadcastStatus': {
                const statusMessage = buildStatusMessage(
                    state,
                    deps.clientVersion
                );

                deps.castRuntime.sendCustomMessage(
                    GO2RTC_CAST_NAMESPACE,
                    statusMessage
                );
                deps.castRuntime.setApplicationState(
                    statusMessage.title || 'Ready to cast'
                );
                break;
            }
            case 'StopApplication':
                deps.castRuntime.stopApplication();
                break;
            case 'ScheduleErrorDismiss':
                scheduleErrorDismiss();
                break;
        }
    }

    /**
     * Dispatch an event through the pure FSM reducer, project the DOM, and run effects.
     * @param event - ReceiverEvent to apply.
     */
    function dispatch(event: ReceiverEvent): void {
        if (disposed) {
            return;
        }

        const result = reduceReceiver(state, event, nowMs());

        state = result.state;
        deps.renderer.render(deriveViewModel(state, deps.clientVersion));

        for (const effect of result.effects) {
            executeEffect(effect);
        }
    }

    /**
     * Bind Cast runtime listeners and interceptors, start ambient clock, and boot CAF.
     */
    function start(): void {
        if (disposed || unbindCast !== null) {
            return;
        }

        startClock();
        unbindCast = bindCastRuntime({
            castRuntime: deps.castRuntime,
            dispatch,
            onReady: (): void => {
                deps.renderer.render(
                    deriveViewModel(state, deps.clientVersion)
                );
            },
            onShutdown: (): void => {
                shutdownDispatched = true;
                dispose();
            }
        });
        deps.castRuntime.start();
    }

    /**
     * Dispatch ShutdownRequested once and tear down every active resource.
     */
    function shutdown(): void {
        if (disposed || shutdownDispatched) {
            return;
        }

        shutdownDispatched = true;
        dispatch({ type: 'ShutdownRequested' });
        dispose();
    }

    /**
     * Deterministically tear down all timers, streams, Cast bindings, and DOM state.
     */
    function dispose(): void {
        if (disposed) {
            return;
        }

        disposed = true;
        clearWatchdog();
        stopAutoClose();
        clearErrorDismiss();
        stopClock();
        deps.streamEngine.stop();

        if (unbindCast !== null) {
            unbindCast();
            unbindCast = null;
        }

        deps.renderer.dispose();
    }

    return Object.freeze({
        dispatch,
        dispose,
        getState: (): ReceiverState => state,
        shutdown,
        start
    });
}
