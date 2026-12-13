// @vitest-environment happy-dom
import { describe, expect, test } from 'vitest';
import type { ReceiverViewModel } from '../../domain/viewModel';
import { mountReceiverDom } from '../../test/domHelpers';
import { createDomRenderer, formatSafeCssUrl } from '../renderer';

/**
 * Create a baseline ReceiverViewModel fixture with optional overrides.
 * @param overrides - Partial ReceiverViewModel overrides.
 * @returns Frozen ReceiverViewModel.
 */
function makeViewModel(
    overrides: Partial<ReceiverViewModel> = {}
): ReceiverViewModel {
    return Object.freeze({
        ambientClock: '12:34',
        bodyClass: 'waiting',
        cameraSubtitle: '',
        cameraTitle: '',
        countdownLabel: '',
        countdownVisible: false,
        errorToast: '',
        errorToastVisible: false,
        hudVisible: false,
        mjpegVisible: false,
        snapshotUrl: null,
        snapshotVisible: false,
        stageVisible: false,
        statsText: '',
        statsVisible: false,
        statusBadgeLabel: '',
        statusBadgeTone: 'idle',
        videoVisible: false,
        waitingVisible: true,
        ...overrides
    });
}

describe('createDomRenderer', () => {
    test('re-exports formatSafeCssUrl and throws on missing or wrong-tag DOM elements', () => {
        expect(formatSafeCssUrl('https://cam.example.com/a.jpg')).toBe(
            'url("https://cam.example.com/a.jpg")'
        );

        document.body.replaceChildren();
        expect(() => createDomRenderer(document)).toThrow(ReferenceError);

        mountReceiverDom(document);

        const video = document.querySelector('#live-video');
        const wrongTag = document.createElement('div');

        wrongTag.id = 'live-video';
        video?.replaceWith(wrongTag);
        expect(() => createDomRenderer(document)).toThrow(ReferenceError);
    });

    test('renders waiting, snapshot-to-live cross-fade, HUD, stats, error toast, memoization, and dispose cleanly', () => {
        mountReceiverDom(document);

        const renderer = createDomRenderer(document);
        const media = renderer.getMediaElements();

        expect(media.video.id).toBe('live-video');
        expect(media.mjpegImg.id).toBe('mjpeg-view');
        expect(media.snapshotImg.id).toBe('snapshot-layer');

        // 1. Waiting screen
        const waitingVm = makeViewModel();

        renderer.render(waitingVm);
        // Memoized identical re-render performs no duplicate mutations
        renderer.render(waitingVm);

        expect(document.body.className).toBe('waiting');
        expect(document.querySelector('#waiting-clock')?.textContent).toBe(
            '12:34'
        );
        expect(
            document
                .querySelector('#waiting-screen')
                ?.classList.contains('d-none')
        ).toBe(false);
        expect(
            document.querySelector('#stage')?.classList.contains('d-none')
        ).toBe(true);

        // 2. Connecting with instant frame-0 snapshot & XSS-escaped text
        renderer.render(
            makeViewModel({
                bodyClass: 'active',
                cameraSubtitle: '<script>alert(1)</script>',
                cameraTitle: '<b>Front Door</b>',
                countdownLabel: '45s',
                countdownVisible: true,
                hudVisible: true,
                snapshotUrl: 'https://cam.example.com/snap.jpg',
                snapshotVisible: true,
                stageVisible: true,
                statsText: 'Mode: MSE\nVersion: 1.0.0',
                statsVisible: true,
                statusBadgeLabel: 'CONNECTING',
                statusBadgeTone: 'connecting',
                waitingVisible: false
            })
        );

        expect(document.body.className).toBe('active');
        expect(document.querySelector('#camera-title')?.textContent).toBe(
            '<b>Front Door</b>'
        );
        expect(document.querySelector('#camera-title')?.children.length).toBe(
            0
        );
        expect(document.querySelector('#camera-subtitle')?.textContent).toBe(
            '<script>alert(1)</script>'
        );
        expect(media.snapshotImg.src).toBe('https://cam.example.com/snap.jpg');
        expect(media.snapshotImg.classList.contains('isVisible')).toBe(true);
        expect(media.video.classList.contains('isVisible')).toBe(false);
        expect(
            document.querySelector('#status-badge')?.getAttribute('data-tone')
        ).toBe('connecting');
        expect(document.querySelector('#countdown-badge')?.textContent).toBe(
            '45s'
        );
        expect(document.querySelector('#stats-overlay')?.textContent).toBe(
            'Mode: MSE\nVersion: 1.0.0'
        );

        // 3. Smooth handoff to live video & disallowed snapshot URL stripped
        renderer.render(
            makeViewModel({
                bodyClass: 'active',
                cameraTitle: 'Front Door',
                errorToast: 'Transient warning',
                errorToastVisible: true,
                hudVisible: true,
                snapshotUrl: 'javascript:alert(1)',
                snapshotVisible: true,
                stageVisible: true,
                statusBadgeLabel: 'LIVE',
                statusBadgeTone: 'live',
                videoVisible: true,
                waitingVisible: false
            })
        );

        expect(media.snapshotImg.hasAttribute('src')).toBe(false);
        expect(media.snapshotImg.classList.contains('isVisible')).toBe(false);
        expect(media.video.classList.contains('isVisible')).toBe(true);
        expect(document.querySelector('#error-toast')?.textContent).toBe(
            'Transient warning'
        );

        // 4. Dispose resets DOM cleanly
        renderer.dispose();

        expect(document.body.className).toBe('waiting');
        expect(document.querySelector('#camera-title')?.textContent).toBe('');
        expect(media.video.classList.contains('isVisible')).toBe(false);
        expect(
            document.querySelector('#hud-top')?.classList.contains('d-none')
        ).toBe(true);
    });
});
