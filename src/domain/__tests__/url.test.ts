import { describe, expect, test } from 'vitest';
import {
    formatSafeCssUrl,
    normalizeWebSocketUrl,
    validateHttpUrl
} from '../url';

describe('validateHttpUrl', () => {
    test('accepts and normalizes http and https URLs', () => {
        expect(validateHttpUrl('https://cam.example.com/snap.jpg')).toBe(
            'https://cam.example.com/snap.jpg'
        );
        expect(validateHttpUrl('  http://cam.example.com:8080/a?b=1  ')).toBe(
            'http://cam.example.com:8080/a?b=1'
        );
    });

    test('rejects non-strings, empty strings, malformed URLs, and disallowed schemes', () => {
        expect(validateHttpUrl(null)).toBeNull();
        expect(validateHttpUrl(undefined)).toBeNull();
        expect(validateHttpUrl(42)).toBeNull();
        expect(validateHttpUrl('')).toBeNull();
        expect(validateHttpUrl('   ')).toBeNull();
        expect(validateHttpUrl('not a url')).toBeNull();
        expect(validateHttpUrl('javascript:alert(1)')).toBeNull();
        expect(validateHttpUrl('data:image/png;base64,AAAA')).toBeNull();
        expect(validateHttpUrl('ws://cam.example.com/api/ws')).toBeNull();
        expect(validateHttpUrl('file:///etc/passwd')).toBeNull();
    });
});

describe('normalizeWebSocketUrl', () => {
    test('accepts ws/wss URLs and upgrades http/https to ws/wss', () => {
        expect(
            normalizeWebSocketUrl(
                'ws://go2rtc.example.com/api/ws?src=front_door'
            )
        ).toBe('ws://go2rtc.example.com/api/ws?src=front_door');
        expect(
            normalizeWebSocketUrl(
                'wss://go2rtc.example.com/api/ws?src=front_door&token=token-1'
            )
        ).toBe('wss://go2rtc.example.com/api/ws?src=front_door&token=token-1');
        expect(
            normalizeWebSocketUrl(' http://go2rtc.example.com:1984/api/ws ')
        ).toBe('ws://go2rtc.example.com:1984/api/ws');
        expect(
            normalizeWebSocketUrl('https://go2rtc.example.com/api/ws?src=yard')
        ).toBe('wss://go2rtc.example.com/api/ws?src=yard');
    });

    test('rejects non-strings, blank strings, malformed URLs, and disallowed schemes', () => {
        expect(normalizeWebSocketUrl(null)).toBeNull();
        expect(normalizeWebSocketUrl(123)).toBeNull();
        expect(normalizeWebSocketUrl('')).toBeNull();
        expect(normalizeWebSocketUrl('   ')).toBeNull();
        expect(normalizeWebSocketUrl('://broken')).toBeNull();
        expect(normalizeWebSocketUrl('javascript:alert(1)')).toBeNull();
        expect(normalizeWebSocketUrl('ftp://go2rtc.example.com/ws')).toBeNull();
    });
});

describe('formatSafeCssUrl', () => {
    test('formats valid http/https URLs and escapes quotes and backslashes', () => {
        expect(formatSafeCssUrl('https://cam.example.com/snap.jpg')).toBe(
            'url("https://cam.example.com/snap.jpg")'
        );
        expect(
            formatSafeCssUrl('https://cam.example.com/path?q="a"\\b')
        ).toContain('url("https://cam.example.com/path?q=');
    });

    test('returns empty string for null, empty, or unsafe URLs', () => {
        expect(formatSafeCssUrl(null)).toBe('');
        expect(formatSafeCssUrl('')).toBe('');
        expect(formatSafeCssUrl('javascript:alert(1)')).toBe('');
        expect(formatSafeCssUrl('ws://cam.example.com/ws')).toBe('');
    });
});
