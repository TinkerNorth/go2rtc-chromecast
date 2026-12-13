import { describe, expect, test } from 'vitest';
import {
    CHROMECAST_MSE_CODECS,
    computeMseLiveAdjustment,
    DEFAULT_MSE_STAGING_CAPACITY_BYTES,
    extractCodecLabelFromMime,
    MseStagingQueue,
    selectSupportedMseCodecs
} from '../mseBuffer';

describe('selectSupportedMseCodecs', () => {
    test('exports Chromecast-safe codec list and filters by media kind and support', () => {
        expect(CHROMECAST_MSE_CODECS).toStrictEqual([
            'avc1.640029',
            'avc1.64002A',
            'avc1.640033',
            'hvc1.1.6.L153.B0',
            'mp4a.40.2',
            'mp4a.40.5',
            'flac',
            'opus'
        ]);

        const supported = new Set([
            'video/mp4; codecs="avc1.640029"',
            'video/mp4; codecs="mp4a.40.2"',
            'video/mp4; codecs="opus"'
        ]);

        expect(
            selectSupportedMseCodecs('video,audio', (mime) =>
                supported.has(mime)
            )
        ).toBe('avc1.640029,mp4a.40.2,opus');

        expect(
            selectSupportedMseCodecs('VIDEO', (mime) => supported.has(mime))
        ).toBe('avc1.640029');

        expect(
            selectSupportedMseCodecs('audio', (mime) => supported.has(mime))
        ).toBe('mp4a.40.2,opus');
    });
});

describe('extractCodecLabelFromMime', () => {
    test('extracts codec names from MIME strings and falls back to trimmed raw MIME', () => {
        expect(
            extractCodecLabelFromMime(
                'video/mp4; codecs="avc1.640029,mp4a.40.2"'
            )
        ).toBe('avc1.640029, mp4a.40.2');
        expect(extractCodecLabelFromMime('  video/mp4  ')).toBe('video/mp4');
    });
});

describe('MseStagingQueue', () => {
    test('uses 4 MiB default cap, drains single/multiple chunks, and ignores empty buffers', () => {
        expect(DEFAULT_MSE_STAGING_CAPACITY_BYTES).toBe(4 * 1024 * 1024);

        const queue = new MseStagingQueue(16);

        expect(queue.isEmpty).toBe(true);
        expect(queue.drain()).toBeNull();
        expect(queue.enqueue(new ArrayBuffer(0))).toBe(false);

        // Single chunk fast path
        const single = new Uint8Array([1, 2, 3]);

        expect(queue.enqueue(single)).toBe(true);
        expect(queue.sizeBytes).toBe(3);
        expect(queue.drain()).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(queue.isEmpty).toBe(true);

        // Multi-chunk merge from ArrayBuffer and Uint8Array
        const ab = new Uint8Array([4, 5]).buffer;

        expect(queue.enqueue(ab)).toBe(true);
        expect(queue.enqueue(new Uint8Array([6, 7, 8]))).toBe(true);
        expect(queue.sizeBytes).toBe(5);
        expect(queue.drain()).toStrictEqual(new Uint8Array([4, 5, 6, 7, 8]));

        // Clear resets state
        expect(queue.enqueue(new Uint8Array([9]))).toBe(true);
        queue.clear();
        expect(queue.sizeBytes).toBe(0);
        expect(queue.isEmpty).toBe(true);
    });

    test('safely drops stale backlog and oversized chunks without ever throwing RangeError', () => {
        const queue = new MseStagingQueue(8);

        expect(queue.enqueue(new Uint8Array([1, 2, 3, 4]))).toBe(true);
        expect(queue.enqueue(new Uint8Array([5, 6, 7, 8]))).toBe(true);
        expect(queue.sizeBytes).toBe(8);

        // Enqueue 5 bytes -> must drop oldest chunks until <= 8 bytes total
        expect(queue.enqueue(new Uint8Array([9, 10, 11, 12, 13]))).toBe(true);
        expect(queue.droppedCount).toBe(2);
        expect(queue.sizeBytes).toBe(5);
        expect(queue.drain()).toStrictEqual(
            new Uint8Array([9, 10, 11, 12, 13])
        );

        // Oversized single chunk > capacity drops backlog + chunk safely
        expect(queue.enqueue(new Uint8Array([1, 2]))).toBe(true);
        expect(queue.enqueue(new Uint8Array(12))).toBe(false);
        expect(queue.isEmpty).toBe(true);
        expect(queue.droppedCount).toBe(4);
    });
});

describe('computeMseLiveAdjustment', () => {
    test('trims buffer only when older than end - 5s by at least 2.0s hysteresis and updates seekable range', () => {
        const belowHysteresis = computeMseLiveAdjustment(0, 6.9, 6.8);

        expect(belowHysteresis.removeRange).toBeNull();
        expect(belowHysteresis.seekableRange).toStrictEqual([0, 6.9]);

        const atHysteresis = computeMseLiveAdjustment(0, 7.0, 6.9);

        expect(atHysteresis.removeRange).toStrictEqual([0, 2]);
        expect(atHysteresis.seekableRange).toStrictEqual([2, 7]);

        const adj = computeMseLiveAdjustment(0, 12, 11.8);

        expect(adj.removeRange).toStrictEqual([0, 7]);
        expect(adj.seekableRange).toStrictEqual([7, 12]);
        expect(adj.nextCurrentTime).toBeNull();
        expect(adj.playbackRate).toBe(1);
    });

    test('omits removeRange when buffer <= 5s and omits seekableRange when empty', () => {
        const shortBuf = computeMseLiveAdjustment(2, 5, 4.9);

        expect(shortBuf.removeRange).toBeNull();
        expect(shortBuf.seekableRange).toStrictEqual([2, 5]);
        expect(shortBuf.playbackRate).toBe(1);

        const emptyBuf = computeMseLiveAdjustment(5, 5, 5);

        expect(emptyBuf.seekableRange).toBeNull();
        expect(emptyBuf.playbackRate).toBe(1);
    });

    test('clamps currentTime to end - 0.15 when behind start or live gap > 2.0s', () => {
        const behindStart = computeMseLiveAdjustment(0, 12, 5);

        expect(behindStart.nextCurrentTime).toBeCloseTo(11.85, 5);
        expect(behindStart.playbackRate).toBe(1);

        const largeGap = computeMseLiveAdjustment(0, 12, 9.5);

        expect(largeGap.nextCurrentTime).toBeCloseTo(11.85, 5);
        expect(largeGap.playbackRate).toBe(1);
    });

    test('smoothly scales playbackRate from 1.0 (<= 0.35s) up to 1.25 (2.0s)', () => {
        expect(computeMseLiveAdjustment(0, 10, 9.7).playbackRate).toBe(1);
        expect(computeMseLiveAdjustment(0, 10, 9.65).playbackRate).toBe(1);

        const midGap = computeMseLiveAdjustment(0, 10, 8.825);

        expect(midGap.nextCurrentTime).toBeNull();
        expect(midGap.playbackRate).toBeGreaterThan(1.0);
        expect(midGap.playbackRate).toBeLessThan(1.25);

        const maxGap = computeMseLiveAdjustment(0, 10, 8.0);

        expect(maxGap.nextCurrentTime).toBeNull();
        expect(maxGap.playbackRate).toBe(1.25);
    });
});
