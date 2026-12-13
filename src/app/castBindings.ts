import type { CastRuntimePort } from '../cast/types';
import {
    GO2RTC_CAST_NAMESPACE,
    parseCafLoadPayload,
    parseCustomCommand
} from '../domain/protocol';
import type { ReceiverEvent } from '../domain/state';

export interface CastBindingsDependencies {
    readonly castRuntime: CastRuntimePort;
    readonly dispatch: (event: ReceiverEvent) => void;
    readonly onReady: () => void;
    readonly onShutdown: () => void;
}

/**
 * Bind Cast CAF v3 system events, LOAD/STOP interceptors, and custom go2rtc namespace messages.
 * @param deps - Cast runtime port, FSM dispatcher, and lifecycle callbacks.
 * @returns Idempotent LIFO unbind cleanup function.
 */
export function bindCastRuntime(deps: CastBindingsDependencies): () => void {
    const cleanups: (() => void)[] = [];
    let unbound = false;

    const unbind = (): void => {
        if (unbound) {
            return;
        }

        unbound = true;

        for (const cleanup of [...cleanups].reverse()) {
            cleanup();
        }

        cleanups.length = 0;
    };

    cleanups.push(
        deps.castRuntime.subscribeSystemEvents({
            onReady: (): void => {
                deps.onReady();
            },
            onShutdown: (): void => {
                deps.dispatch({ type: 'ShutdownRequested' });
                unbind();
                deps.onShutdown();
            }
        }),
        deps.castRuntime.installInterceptors({
            onLoad: (payload): boolean => {
                const parsed = parseCafLoadPayload(payload);

                if (parsed === null) {
                    return false;
                }

                if (!parsed.ok) {
                    deps.castRuntime.sendCustomMessage(GO2RTC_CAST_NAMESPACE, {
                        message: parsed.error,
                        type: 'ERROR'
                    });

                    return true;
                }

                deps.dispatch({
                    command: parsed.request,
                    type: 'PlayRequested'
                });

                return true;
            },
            onStop: (): void => {
                deps.dispatch({
                    closeReceiver: false,
                    type: 'StopRequested'
                });
            }
        }),
        deps.castRuntime.addCustomMessageListener(
            GO2RTC_CAST_NAMESPACE,
            (messageEvent): void => {
                const parsed = parseCustomCommand(messageEvent.data);

                if (!parsed.ok) {
                    deps.castRuntime.sendCustomMessage(GO2RTC_CAST_NAMESPACE, {
                        message: parsed.error,
                        type: 'ERROR'
                    });

                    return;
                }

                switch (parsed.command.type) {
                    case 'PLAY':
                        deps.dispatch({
                            command: parsed.command.request,
                            type: 'PlayRequested'
                        });
                        break;
                    case 'STOP':
                        deps.dispatch({
                            closeReceiver: parsed.command.closeReceiver,
                            type: 'StopRequested'
                        });
                        break;
                    case 'TOGGLE_STATS':
                        deps.dispatch({
                            enabled: parsed.command.enabled,
                            type: 'ToggleStatsRequested'
                        });
                        break;
                    case 'SET_MUTED':
                        deps.dispatch({
                            muted: parsed.command.muted,
                            type: 'SetMutedRequested'
                        });
                        break;
                    case 'PING':
                        deps.dispatch({ type: 'PingRequested' });
                        break;
                }
            }
        )
    );

    return unbind;
}
