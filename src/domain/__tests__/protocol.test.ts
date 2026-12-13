import { describe, expect, test } from 'vitest';
import {
    DEFAULT_MEDIA,
    DEFAULT_STREAM_MODES,
    GO2RTC_CAST_NAMESPACE,
    parseCafLoadPayload,
    parseCustomCommand
} from '../protocol';

describe('parseCustomCommand', () => {
    test('exports the TinkerNorth go2rtc Cast namespace and defaults', () => {
        expect(GO2RTC_CAST_NAMESPACE).toBe('urn:x-cast:com.tinkernorth.go2rtc');
        expect(DEFAULT_STREAM_MODES).toStrictEqual([
            'mse',
            'mjpeg',
            'snapshot'
        ]);
        expect(DEFAULT_MEDIA).toBe('video,audio');
    });

    test('parses a full PLAY object and normalizes https wsUrl to wss', () => {
        const result = parseCustomCommand({
            autoCloseSec: 45.9,
            media: ' Video ',
            modes: ['webrtc', 'mse', 'webrtc', 'invalid', 'snapshot'],
            muted: true,
            ringId: ' ring-42 ',
            showStats: true,
            snapshotUrl: 'https://cam.example.com/snap.jpg',
            subtitle: ' Motion detected ',
            title: ' Front Door ',
            type: 'PLAY',
            wsUrl: 'https://go2rtc.example.com/api/ws?src=front'
        });

        expect(result).toStrictEqual({
            command: {
                request: {
                    autoCloseSec: 45,
                    media: 'video',
                    modes: ['webrtc', 'mse', 'snapshot'],
                    muted: true,
                    ringId: 'ring-42',
                    showStats: true,
                    snapshotUrl: 'https://cam.example.com/snap.jpg',
                    subtitle: 'Motion detected',
                    title: 'Front Door',
                    wsUrl: 'wss://go2rtc.example.com/api/ws?src=front'
                },
                type: 'PLAY'
            },
            ok: true
        });
    });

    test('parses stringified JSON PLAY command with defaults and filters snapshot when absent', () => {
        const result = parseCustomCommand(
            JSON.stringify({
                type: 'PLAY',
                wsUrl: 'http://go2rtc.example.com:1984/api/ws?src=driveway'
            })
        );

        expect(result).toStrictEqual({
            command: {
                request: {
                    autoCloseSec: 0,
                    media: 'video,audio',
                    modes: ['mse', 'mjpeg'],
                    muted: false,
                    ringId: null,
                    showStats: false,
                    snapshotUrl: null,
                    subtitle: '',
                    title: '',
                    wsUrl: 'ws://go2rtc.example.com:1984/api/ws?src=driveway'
                },
                type: 'PLAY'
            },
            ok: true
        });
    });

    test('handles snapshot-only PLAY and invalid modes fallback cleanly', () => {
        const result = parseCustomCommand({
            autoCloseSec: -5,
            media: '   ',
            modes: ['mse', 'webrtc/tcp'],
            snapshotUrl: 'https://cam.example.com/latest.jpg',
            type: 'PLAY'
        });

        expect(result).toStrictEqual({
            command: {
                request: {
                    autoCloseSec: 0,
                    media: 'video,audio',
                    modes: ['snapshot'],
                    muted: false,
                    ringId: null,
                    showStats: false,
                    snapshotUrl: 'https://cam.example.com/latest.jpg',
                    subtitle: '',
                    title: '',
                    wsUrl: null
                },
                type: 'PLAY'
            },
            ok: true
        });

        const invalidModesResult = parseCustomCommand({
            modes: ['not-a-mode'],
            snapshotUrl: 'https://cam.example.com/latest.jpg',
            type: 'PLAY',
            wsUrl: 'wss://go2rtc.example.com/api/ws?src=patio'
        });

        expect(invalidModesResult.ok).toBe(true);

        if (
            invalidModesResult.ok &&
            invalidModesResult.command.type === 'PLAY'
        ) {
            expect(invalidModesResult.command.request.modes).toStrictEqual([
                'mse',
                'mjpeg',
                'snapshot'
            ]);
        }
    });

    test('rejects PLAY without any valid URL or with incompatible modes', () => {
        expect(
            parseCustomCommand({
                snapshotUrl: 'javascript:alert(1)',
                type: 'PLAY',
                wsUrl: 'ftp://invalid.example.com/ws'
            })
        ).toStrictEqual({
            error: 'PLAY requires a valid wsUrl or snapshotUrl',
            ok: false
        });

        expect(
            parseCustomCommand({
                modes: ['snapshot'],
                type: 'PLAY',
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=yard'
            })
        ).toStrictEqual({
            error: 'No playable stream modes for provided URLs',
            ok: false
        });
    });

    test('parses STOP, TOGGLE_STATS, SET_MUTED, and PING commands', () => {
        expect(parseCustomCommand({ type: 'STOP' })).toStrictEqual({
            command: { closeReceiver: true, type: 'STOP' },
            ok: true
        });
        expect(
            parseCustomCommand({ closeReceiver: false, type: 'STOP' })
        ).toStrictEqual({
            command: { closeReceiver: false, type: 'STOP' },
            ok: true
        });
        expect(parseCustomCommand({ type: 'TOGGLE_STATS' })).toStrictEqual({
            command: { enabled: undefined, type: 'TOGGLE_STATS' },
            ok: true
        });
        expect(
            parseCustomCommand({ enabled: true, type: 'TOGGLE_STATS' })
        ).toStrictEqual({
            command: { enabled: true, type: 'TOGGLE_STATS' },
            ok: true
        });
        expect(
            parseCustomCommand({ muted: true, type: 'SET_MUTED' })
        ).toStrictEqual({
            command: { muted: true, type: 'SET_MUTED' },
            ok: true
        });
        expect(parseCustomCommand({ type: 'SET_MUTED' })).toStrictEqual({
            error: 'SET_MUTED requires a boolean muted value',
            ok: false
        });
        expect(parseCustomCommand({ type: 'PING' })).toStrictEqual({
            command: { type: 'PING' },
            ok: true
        });
    });

    test('rejects malformed JSON, non-object payloads, and unknown command types', () => {
        expect(parseCustomCommand('{not-json')).toStrictEqual({
            error: 'Invalid JSON payload',
            ok: false
        });
        expect(parseCustomCommand(['PLAY'])).toStrictEqual({
            error: 'Command payload must be a JSON object',
            ok: false
        });
        expect(parseCustomCommand(null)).toStrictEqual({
            error: 'Command payload must be a JSON object',
            ok: false
        });
        expect(parseCustomCommand({ type: 'UNKNOWN' })).toStrictEqual({
            error: 'Unsupported command type',
            ok: false
        });
    });
});

describe('parseCafLoadPayload', () => {
    test('returns null for standard non-go2rtc CAF LOAD requests', () => {
        expect(
            parseCafLoadPayload({
                contentId: 'https://media.example.com/movie.mp4',
                customData: undefined,
                metadataImageUrl: null,
                metadataSubtitle: null,
                metadataTitle: 'Movie'
            })
        ).toBeNull();

        expect(
            parseCafLoadPayload({
                contentId: null,
                customData: { unrelated: true },
                metadataImageUrl: null,
                metadataSubtitle: null,
                metadataTitle: null
            })
        ).toBeNull();
    });

    test('intercepts ws:// and wss:// contentId with metadata fallbacks', () => {
        const result = parseCafLoadPayload({
            contentId: 'wss://go2rtc.example.com/api/ws?src=garage',
            customData: undefined,
            metadataImageUrl: 'https://cam.example.com/garage.jpg',
            metadataSubtitle: 'Door opened',
            metadataTitle: 'Garage'
        });

        expect(result).toStrictEqual({
            ok: true,
            request: {
                autoCloseSec: 0,
                media: 'video,audio',
                modes: ['mse', 'mjpeg', 'snapshot'],
                muted: false,
                ringId: null,
                showStats: false,
                snapshotUrl: 'https://cam.example.com/garage.jpg',
                subtitle: 'Door opened',
                title: 'Garage',
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=garage'
            }
        });
    });

    test('intercepts customData carrying wsUrl or snapshotUrl and preserves explicit customData values', () => {
        const result = parseCafLoadPayload({
            contentId: 'ws://ignored.example.com/api/ws',
            customData: {
                autoCloseSec: 30,
                snapshotUrl: 'https://cam.example.com/custom.jpg',
                subtitle: 'Custom Sub',
                title: 'Custom Title',
                wsUrl: 'https://go2rtc.example.com/api/ws?src=porch'
            },
            metadataImageUrl: 'https://cam.example.com/fallback.jpg',
            metadataSubtitle: 'Fallback Sub',
            metadataTitle: 'Fallback Title'
        });

        expect(result).toStrictEqual({
            ok: true,
            request: {
                autoCloseSec: 30,
                media: 'video,audio',
                modes: ['mse', 'mjpeg', 'snapshot'],
                muted: false,
                ringId: null,
                showStats: false,
                snapshotUrl: 'https://cam.example.com/custom.jpg',
                subtitle: 'Custom Sub',
                title: 'Custom Title',
                wsUrl: 'wss://go2rtc.example.com/api/ws?src=porch'
            }
        });

        const snapshotOnlyCustom = parseCafLoadPayload({
            contentId: null,
            customData: {
                snapshotUrl: 'https://cam.example.com/only-snap.jpg'
            },
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });

        expect(snapshotOnlyCustom).toStrictEqual({
            ok: true,
            request: {
                autoCloseSec: 0,
                media: 'video,audio',
                modes: ['snapshot'],
                muted: false,
                ringId: null,
                showStats: false,
                snapshotUrl: 'https://cam.example.com/only-snap.jpg',
                subtitle: '',
                title: '',
                wsUrl: null
            }
        });
    });

    test('returns validation error when customData carries invalid stream URLs', () => {
        const result = parseCafLoadPayload({
            contentId: 'https://example.com/not-ws',
            customData: {
                wsUrl: 'javascript:alert(1)'
            },
            metadataImageUrl: null,
            metadataSubtitle: null,
            metadataTitle: null
        });

        expect(result).toStrictEqual({
            error: 'PLAY requires a valid wsUrl or snapshotUrl',
            ok: false
        });
    });
});
