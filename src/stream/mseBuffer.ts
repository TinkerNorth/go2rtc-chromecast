export const CHROMECAST_MSE_CODECS: readonly string[] = Object.freeze([
    'avc1.640029',
    'avc1.64002A',
    'avc1.640033',
    'hvc1.1.6.L153.B0',
    'mp4a.40.2',
    'mp4a.40.5',
    'flac',
    'opus'
]);

export const DEFAULT_MSE_STAGING_CAPACITY_BYTES = 4 * 1024 * 1024;
export const MSE_BUFFER_KEEP_SEC = 5;
export const MSE_TRIM_HYSTERESIS_SEC = 2.0;
export const MSE_LIVE_TARGET_OFFSET_SEC = 0.15;
export const MSE_LIVE_CATCHUP_START_GAP_SEC = 0.35;
export const MSE_LIVE_MAX_GAP_SEC = 2.0;
export const MSE_NORMAL_PLAYBACK_RATE = 1.0;
export const MSE_MAX_PLAYBACK_RATE = 1.25;

export interface MseLiveAdjustment {
    readonly gapSec: number;
    readonly nextCurrentTime: number | null;
    readonly playbackRate: number;
    readonly removeRange: readonly [number, number] | null;
    readonly seekableRange: readonly [number, number] | null;
}

/**
 * Filter Chromecast-safe MSE codecs according to requested media kinds and device support.
 * @param media - Comma-separated media string (for example "video,audio" or "video").
 * @param isTypeSupported - MediaSource.isTypeSupported predicate.
 * @returns Comma-separated supported codec list for the go2rtc MSE handshake.
 */
export function selectSupportedMseCodecs(
    media: string,
    isTypeSupported: (mimeType: string) => boolean
): string {
    const normalizedMedia = media.toLowerCase();

    return CHROMECAST_MSE_CODECS.filter((codec) =>
        normalizedMedia.includes(codec.includes('vc1') ? 'video' : 'audio')
    )
        .filter((codec) => isTypeSupported(`video/mp4; codecs="${codec}"`))
        .join(',');
}

/**
 * Extract a concise human-readable codec string from a MIME type such as video/mp4; codecs="...".
 * @param mimeType - Server-reported MIME type string.
 * @returns Normalized codec label for the HUD and status messages.
 */
export function extractCodecLabelFromMime(mimeType: string): string {
    const match = /codecs="([^"]+)"/i.exec(mimeType);
    const extracted = match?.[1]?.trim();

    if (extracted) {
        return extracted
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
            .join(', ');
    }

    return mimeType.trim();
}

/**
 * Bounded staging queue for MSE binary chunks that safely drops stale backlog instead of throwing RangeError.
 */
export class MseStagingQueue {
    private byteLength = 0;
    private readonly chunks: Uint8Array<ArrayBuffer>[] = [];
    private droppedChunks = 0;
    private readonly maxBytes: number;

    /**
     * Create a bounded MseStagingQueue.
     * @param maxBytes - Maximum buffered byte capacity before dropping oldest chunks.
     */
    constructor(maxBytes = DEFAULT_MSE_STAGING_CAPACITY_BYTES) {
        this.maxBytes = Math.max(1, Math.floor(maxBytes));
    }

    /**
     * Return the number of currently queued bytes.
     * @returns Queued byte length.
     */
    public get sizeBytes(): number {
        return this.byteLength;
    }

    /**
     * Return the cumulative count of dropped stale or oversized chunks.
     * @returns Dropped chunk count.
     */
    public get droppedCount(): number {
        return this.droppedChunks;
    }

    /**
     * Return true when no chunks are currently queued.
     * @returns True when empty.
     */
    public get isEmpty(): boolean {
        return this.byteLength === 0;
    }

    /**
     * Enqueue a binary media chunk while strictly respecting maxBytes.
     * Drops oldest stale chunks (or oversized single chunks) safely without throwing.
     * @param data - Incoming ArrayBuffer or Uint8Array segment.
     * @returns True when the chunk was queued, false when empty or oversized.
     */
    public enqueue(data: ArrayBuffer | Uint8Array<ArrayBuffer>): boolean {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);

        if (bytes.byteLength === 0) {
            return false;
        }

        if (bytes.byteLength > this.maxBytes) {
            this.droppedChunks += this.chunks.length + 1;
            this.chunks.length = 0;
            this.byteLength = 0;

            return false;
        }

        let dropCount = 0;

        for (const oldest of this.chunks) {
            if (this.byteLength + bytes.byteLength <= this.maxBytes) {
                break;
            }

            this.byteLength -= oldest.byteLength;
            this.droppedChunks += 1;
            dropCount += 1;
        }

        if (dropCount > 0) {
            this.chunks.splice(0, dropCount);
        }

        this.chunks.push(bytes);
        this.byteLength += bytes.byteLength;

        return true;
    }

    /**
     * Drain and coalesce all currently queued chunks into a single Uint8Array.
     * @returns Coalesced Uint8Array, or null when empty.
     */
    public drain(): Uint8Array<ArrayBuffer> | null {
        const first = this.chunks[0];

        if (!first) {
            return null;
        }

        if (this.chunks.length === 1) {
            this.chunks.length = 0;
            this.byteLength = 0;

            return first;
        }

        const merged = new Uint8Array(this.byteLength);
        let offset = 0;

        for (const chunk of this.chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }

        this.chunks.length = 0;
        this.byteLength = 0;

        return merged;
    }

    /**
     * Discard all queued chunks immediately.
     */
    public clear(): void {
        this.chunks.length = 0;
        this.byteLength = 0;
    }
}

/**
 * Compute live-edge buffer trimming, seekable window, currentTime clamp, and smooth catch-up playbackRate.
 * @param bufferedStart - Earliest buffered timestamp in seconds.
 * @param bufferedEnd - Latest buffered timestamp in seconds.
 * @param currentTime - Current video playback position in seconds.
 * @returns Frozen MseLiveAdjustment directives for SourceBuffer and video element.
 */
export function computeMseLiveAdjustment(
    bufferedStart: number,
    bufferedEnd: number,
    currentTime: number
): MseLiveAdjustment {
    const trimStart = bufferedEnd - MSE_BUFFER_KEEP_SEC;
    const removeRange: readonly [number, number] | null =
        trimStart - bufferedStart >= MSE_TRIM_HYSTERESIS_SEC
            ? Object.freeze([bufferedStart, trimStart])
            : null;
    const effectiveStart = removeRange !== null ? trimStart : bufferedStart;
    const seekableRange: readonly [number, number] | null =
        bufferedEnd > effectiveStart
            ? Object.freeze([effectiveStart, bufferedEnd])
            : null;
    const rawGap = bufferedEnd - currentTime;

    if (currentTime < effectiveStart || rawGap > MSE_LIVE_MAX_GAP_SEC) {
        const clampedTime = Math.max(
            effectiveStart,
            bufferedEnd - MSE_LIVE_TARGET_OFFSET_SEC
        );
        const gapSec = Math.max(0, bufferedEnd - clampedTime);

        return Object.freeze({
            gapSec,
            nextCurrentTime: clampedTime,
            playbackRate: MSE_NORMAL_PLAYBACK_RATE,
            removeRange,
            seekableRange
        });
    }

    const gapSec = Math.max(0, rawGap);
    let playbackRate = MSE_NORMAL_PLAYBACK_RATE;

    if (gapSec > MSE_LIVE_CATCHUP_START_GAP_SEC) {
        const span = MSE_LIVE_MAX_GAP_SEC - MSE_LIVE_CATCHUP_START_GAP_SEC;
        const ratio = Math.min(
            1,
            (gapSec - MSE_LIVE_CATCHUP_START_GAP_SEC) / span
        );

        playbackRate = Number(
            (
                MSE_NORMAL_PLAYBACK_RATE +
                ratio * (MSE_MAX_PLAYBACK_RATE - MSE_NORMAL_PLAYBACK_RATE)
            ).toFixed(3)
        );
    }

    return Object.freeze({
        gapSec,
        nextCurrentTime: null,
        playbackRate,
        removeRange,
        seekableRange
    });
}
