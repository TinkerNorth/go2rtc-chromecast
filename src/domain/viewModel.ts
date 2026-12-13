import type { ReceiverPhase, StreamMode } from './protocol';
import type { ReceiverState } from './state';

export interface ReceiverViewModel {
    readonly ambientClock: string;
    readonly bodyClass: 'active' | 'waiting';
    readonly cameraSubtitle: string;
    readonly cameraTitle: string;
    readonly countdownLabel: string;
    readonly countdownVisible: boolean;
    readonly errorToast: string;
    readonly errorToastVisible: boolean;
    readonly hudVisible: boolean;
    readonly mjpegVisible: boolean;
    readonly snapshotUrl: string | null;
    readonly snapshotVisible: boolean;
    readonly stageVisible: boolean;
    readonly statsText: string;
    readonly statsVisible: boolean;
    readonly statusBadgeLabel: string;
    readonly statusBadgeTone: ReceiverPhase;
    readonly videoVisible: boolean;
    readonly waitingVisible: boolean;
}

/**
 * Format a Date into a deterministic 24-hour HH:MM ambient clock string.
 * @param date - Date instance representing current wall-clock time.
 * @returns Zero-padded HH:MM string.
 */
export function formatAmbientClock(date: Date): string {
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');

    return `${hours}:${minutes}`;
}

/**
 * Format remaining auto-close seconds into a compact badge string.
 * @param remainingSec - Remaining whole seconds.
 * @returns Compact countdown label such as "45s" or "1:05".
 */
export function formatCountdownLabel(remainingSec: number): string {
    const clamped = Math.max(0, Math.floor(remainingSec));

    if (clamped < 60) {
        return `${clamped}s`;
    }

    const minutes = Math.floor(clamped / 60);
    const seconds = String(clamped % 60).padStart(2, '0');

    return `${minutes}:${seconds}`;
}

/**
 * Map a ReceiverPhase to its concise uppercase TV status badge label.
 * @param phase - Current ReceiverPhase.
 * @returns Status badge label string (empty when idle).
 */
function formatStatusBadge(phase: ReceiverPhase): string {
    switch (phase) {
        case 'live':
            return 'LIVE';
        case 'connecting':
            return 'CONNECTING';
        case 'snapshot':
            return 'SNAPSHOT';
        case 'reconnecting':
            return 'RECONNECTING';
        case 'error':
            return 'OFFLINE';
        case 'idle':
            return '';
    }
}

/**
 * Format a StreamMode into a clean uppercase display token for the telemetry HUD.
 * @param mode - Active StreamMode.
 * @returns Display mode label.
 */
function formatModeLabel(mode: StreamMode): string {
    switch (mode) {
        case 'mse':
            return 'MSE';
        case 'webrtc':
            return 'WebRTC';
        case 'webrtc/tcp':
            return 'WebRTC (TCP)';
        case 'mjpeg':
            return 'MJPEG';
        case 'snapshot':
            return 'Snapshot';
    }
}

/**
 * Format the 6-line live telemetry HUD string (Mode, Codec, Resolution, Latency/Buffer, Reconnects, Version).
 * @param state - Active ReceiverState.
 * @param version - Receiver client version string.
 * @returns 6-line newline-delimited diagnostics string.
 */
export function formatStatsText(state: ReceiverState, version: string): string {
    const { session, telemetry } = state;
    const modeLabel = session ? formatModeLabel(session.activeMode) : '--';
    const codecLabel = telemetry.codec ?? '--';
    const resolutionLabel =
        telemetry.width !== null &&
        telemetry.height !== null &&
        telemetry.width > 0 &&
        telemetry.height > 0
            ? `${telemetry.width}x${telemetry.height}`
            : '--';
    const latencyPart =
        telemetry.latencyMs !== null ? `${telemetry.latencyMs} ms` : '--';
    const bufferPart =
        telemetry.bufferSec !== null
            ? `${telemetry.bufferSec.toFixed(2)} s`
            : '--';
    const reconnects = session?.reconnectCount ?? 0;

    return [
        `Mode: ${modeLabel}`,
        `Codec: ${codecLabel}`,
        `Resolution: ${resolutionLabel}`,
        `Latency / Buffer: ${latencyPart} / ${bufferPart}`,
        `Reconnects: ${reconnects}`,
        `Version: ${version}`
    ].join('\n');
}

/**
 * Project immutable ReceiverState into a flat DOM-ready ReceiverViewModel.
 * @param state - Active immutable ReceiverState.
 * @param version - Receiver client version string.
 * @returns Frozen ReceiverViewModel.
 */
export function deriveViewModel(
    state: ReceiverState,
    version: string
): ReceiverViewModel {
    const { phase, session } = state;
    const isIdle = phase === 'idle';
    const snapshotUrl = session?.request.snapshotUrl ?? null;
    const liveFrameVisible = session?.liveFrameVisible ?? false;
    const isMjpeg = session?.activeMode === 'mjpeg';
    const isSnapshotMode = session?.activeMode === 'snapshot';
    const countdownLabel =
        session !== null && session.autoCloseRemainingSec !== null
            ? formatCountdownLabel(session.autoCloseRemainingSec)
            : '';
    const errorToast = state.errorMessage ?? '';

    return Object.freeze({
        ambientClock: state.ambientClock,
        bodyClass: isIdle ? 'waiting' : 'active',
        cameraSubtitle: session?.request.subtitle ?? '',
        cameraTitle: session?.request.title ?? '',
        countdownLabel,
        countdownVisible: countdownLabel.length > 0,
        errorToast,
        errorToastVisible: errorToast.length > 0,
        hudVisible: session !== null,
        mjpegVisible: session !== null && liveFrameVisible && isMjpeg,
        snapshotUrl,
        snapshotVisible:
            session !== null && snapshotUrl !== null && !liveFrameVisible,
        stageVisible: !isIdle,
        statsText:
            state.statsVisible && session !== null
                ? formatStatsText(state, version)
                : '',
        statsVisible: state.statsVisible && session !== null,
        statusBadgeLabel: formatStatusBadge(phase),
        statusBadgeTone: phase,
        videoVisible:
            session !== null && liveFrameVisible && !isMjpeg && !isSnapshotMode,
        waitingVisible: isIdle
    });
}
