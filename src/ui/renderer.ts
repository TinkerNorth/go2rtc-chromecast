import type { ReceiverPhase } from '../domain/protocol';
import { formatSafeCssUrl, validateHttpUrl } from '../domain/url';
import type { ReceiverViewModel } from '../domain/viewModel';
import type { StreamMediaElements } from '../stream/types';

export { formatSafeCssUrl };

export interface ReceiverDomRenderer {
    readonly dispose: () => void;
    readonly getMediaElements: () => StreamMediaElements;
    readonly render: (viewModel: ReceiverViewModel) => void;
}

interface RenderCache {
    ambientClock: string | undefined;
    bodyClass: ReceiverViewModel['bodyClass'] | undefined;
    cameraSubtitle: string | undefined;
    cameraSubtitleVisible: boolean | undefined;
    cameraTitle: string | undefined;
    countdownLabel: string | undefined;
    countdownVisible: boolean | undefined;
    errorToast: string | undefined;
    errorToastVisible: boolean | undefined;
    hudVisible: boolean | undefined;
    mjpegVisible: boolean | undefined;
    snapshotSrc: string | undefined;
    snapshotVisible: boolean | undefined;
    stageVisible: boolean | undefined;
    statsText: string | undefined;
    statsVisible: boolean | undefined;
    statusBadgeLabel: string | undefined;
    statusBadgeTone: ReceiverPhase | undefined;
    statusBadgeVisible: boolean | undefined;
    videoVisible: boolean | undefined;
    waitingVisible: boolean | undefined;
}

type TextCacheKey =
    | 'ambientClock'
    | 'cameraSubtitle'
    | 'cameraTitle'
    | 'countdownLabel'
    | 'errorToast'
    | 'statsText'
    | 'statusBadgeLabel';

type VisibilityCacheKey =
    | 'cameraSubtitleVisible'
    | 'countdownVisible'
    | 'errorToastVisible'
    | 'hudVisible'
    | 'stageVisible'
    | 'statsVisible'
    | 'statusBadgeVisible'
    | 'waitingVisible';

type LayerCacheKey = 'mjpegVisible' | 'snapshotVisible' | 'videoVisible';

/**
 * Create an empty per-field render cache for memoized DOM diffing.
 * @returns RenderCache with all fields uninitialized.
 */
function createRenderCache(): RenderCache {
    return {
        ambientClock: undefined,
        bodyClass: undefined,
        cameraSubtitle: undefined,
        cameraSubtitleVisible: undefined,
        cameraTitle: undefined,
        countdownLabel: undefined,
        countdownVisible: undefined,
        errorToast: undefined,
        errorToastVisible: undefined,
        hudVisible: undefined,
        mjpegVisible: undefined,
        snapshotSrc: undefined,
        snapshotVisible: undefined,
        stageVisible: undefined,
        statsText: undefined,
        statsVisible: undefined,
        statusBadgeLabel: undefined,
        statusBadgeTone: undefined,
        statusBadgeVisible: undefined,
        videoVisible: undefined,
        waitingVisible: undefined
    };
}

/**
 * Resolve a required HTMLElement by CSS selector or throw a ReferenceError.
 * @param doc - Target Document.
 * @param selector - CSS selector string.
 * @returns Matched HTMLElement.
 */
function requireElement(doc: Document, selector: string): HTMLElement {
    const element = doc.querySelector<HTMLElement>(selector);

    if (!element) {
        throw new ReferenceError(`Missing required DOM element: ${selector}`);
    }

    return element;
}

/**
 * Resolve a required HTMLElement matching a concrete DOM constructor or throw.
 * @param doc - Target Document.
 * @param selector - CSS selector string.
 * @param ctor - Expected HTMLElement subclass constructor.
 * @returns Matched element instance.
 */
function requireTypedElement<T extends HTMLElement>(
    doc: Document,
    selector: string,
    ctor: abstract new (...args: never[]) => T
): T {
    const element = doc.querySelector(selector);

    if (!(element instanceof ctor)) {
        throw new ReferenceError(`Missing required DOM element: ${selector}`);
    }

    return element;
}

/**
 * Toggle the d-none utility class on a DOM element.
 * @param element - Target HTMLElement.
 * @param visible - True to display, false to hide.
 */
function setVisible(element: HTMLElement, visible: boolean): void {
    element.classList.toggle('d-none', !visible);
}

/**
 * Create a memoized, XSS-safe DOM projection renderer bound to the receiver Document.
 * @param doc - Browser or Happy DOM Document.
 * @returns Frozen ReceiverDomRenderer handle.
 */
export function createDomRenderer(doc: Document): ReceiverDomRenderer {
    const elements = {
        cameraSubtitle: requireElement(doc, '#camera-subtitle'),
        cameraTitle: requireElement(doc, '#camera-title'),
        countdownBadge: requireElement(doc, '#countdown-badge'),
        errorToast: requireElement(doc, '#error-toast'),
        hudTop: requireElement(doc, '#hud-top'),
        liveVideo: requireTypedElement(doc, '#live-video', HTMLVideoElement),
        mjpegView: requireTypedElement(doc, '#mjpeg-view', HTMLImageElement),
        snapshotLayer: requireTypedElement(
            doc,
            '#snapshot-layer',
            HTMLImageElement
        ),
        stage: requireElement(doc, '#stage'),
        statsOverlay: requireElement(doc, '#stats-overlay'),
        statusBadge: requireElement(doc, '#status-badge'),
        waitingClock: requireElement(doc, '#waiting-clock'),
        waitingScreen: requireElement(doc, '#waiting-screen')
    };

    let cache = createRenderCache();

    const setText = (
        key: TextCacheKey,
        element: HTMLElement,
        value: string
    ): void => {
        if (cache[key] !== value) {
            element.textContent = value;
            cache[key] = value;
        }
    };

    const setVisibility = (
        key: VisibilityCacheKey,
        element: HTMLElement,
        visible: boolean
    ): void => {
        if (cache[key] !== visible) {
            setVisible(element, visible);
            cache[key] = visible;
        }
    };

    const setLayerVisible = (
        key: LayerCacheKey,
        element: HTMLElement,
        visible: boolean
    ): void => {
        if (cache[key] !== visible) {
            element.classList.toggle('isVisible', visible);
            cache[key] = visible;
        }
    };

    return Object.freeze({
        dispose: (): void => {
            doc.body.className = 'waiting';
            setVisible(elements.waitingScreen, true);
            elements.waitingClock.textContent = '';
            setVisible(elements.stage, false);
            elements.snapshotLayer.classList.remove('isVisible');
            elements.snapshotLayer.removeAttribute('src');
            elements.liveVideo.classList.remove('isVisible');
            elements.mjpegView.classList.remove('isVisible');
            elements.mjpegView.removeAttribute('src');
            setVisible(elements.hudTop, false);
            elements.cameraTitle.textContent = '';
            elements.cameraSubtitle.textContent = '';
            setVisible(elements.cameraSubtitle, false);
            elements.statusBadge.textContent = '';
            elements.statusBadge.setAttribute('data-tone', 'idle');
            setVisible(elements.statusBadge, false);
            elements.countdownBadge.textContent = '';
            setVisible(elements.countdownBadge, false);
            elements.statsOverlay.textContent = '';
            setVisible(elements.statsOverlay, false);
            elements.errorToast.textContent = '';
            setVisible(elements.errorToast, false);
            cache = createRenderCache();
        },
        getMediaElements: (): StreamMediaElements =>
            Object.freeze({
                mjpegImg: elements.mjpegView,
                snapshotImg: elements.snapshotLayer,
                video: elements.liveVideo
            }),
        render: (viewModel: ReceiverViewModel): void => {
            if (cache.bodyClass !== viewModel.bodyClass) {
                doc.body.className = viewModel.bodyClass;
                cache.bodyClass = viewModel.bodyClass;
            }

            setVisibility(
                'waitingVisible',
                elements.waitingScreen,
                viewModel.waitingVisible
            );
            setText(
                'ambientClock',
                elements.waitingClock,
                viewModel.ambientClock
            );

            setVisibility(
                'stageVisible',
                elements.stage,
                viewModel.stageVisible
            );

            const validatedSnapshotUrl = validateHttpUrl(viewModel.snapshotUrl);
            const nextSnapshotSrc = validatedSnapshotUrl ?? '';

            if (cache.snapshotSrc !== nextSnapshotSrc) {
                if (nextSnapshotSrc.length > 0) {
                    elements.snapshotLayer.src = nextSnapshotSrc;
                } else {
                    elements.snapshotLayer.removeAttribute('src');
                }

                cache.snapshotSrc = nextSnapshotSrc;
            }

            setLayerVisible(
                'snapshotVisible',
                elements.snapshotLayer,
                viewModel.snapshotVisible && nextSnapshotSrc.length > 0
            );
            setLayerVisible(
                'videoVisible',
                elements.liveVideo,
                viewModel.videoVisible
            );
            setLayerVisible(
                'mjpegVisible',
                elements.mjpegView,
                viewModel.mjpegVisible
            );

            setVisibility('hudVisible', elements.hudTop, viewModel.hudVisible);
            setText('cameraTitle', elements.cameraTitle, viewModel.cameraTitle);
            setText(
                'cameraSubtitle',
                elements.cameraSubtitle,
                viewModel.cameraSubtitle
            );
            setVisibility(
                'cameraSubtitleVisible',
                elements.cameraSubtitle,
                viewModel.cameraSubtitle.length > 0
            );

            setText(
                'statusBadgeLabel',
                elements.statusBadge,
                viewModel.statusBadgeLabel
            );
            setVisibility(
                'statusBadgeVisible',
                elements.statusBadge,
                viewModel.statusBadgeLabel.length > 0
            );

            if (cache.statusBadgeTone !== viewModel.statusBadgeTone) {
                elements.statusBadge.setAttribute(
                    'data-tone',
                    viewModel.statusBadgeTone
                );
                cache.statusBadgeTone = viewModel.statusBadgeTone;
            }

            setText(
                'countdownLabel',
                elements.countdownBadge,
                viewModel.countdownLabel
            );
            setVisibility(
                'countdownVisible',
                elements.countdownBadge,
                viewModel.countdownVisible
            );

            setText('statsText', elements.statsOverlay, viewModel.statsText);
            setVisibility(
                'statsVisible',
                elements.statsOverlay,
                viewModel.statsVisible
            );

            setText('errorToast', elements.errorToast, viewModel.errorToast);
            setVisibility(
                'errorToastVisible',
                elements.errorToast,
                viewModel.errorToastVisible
            );
        }
    });
}
