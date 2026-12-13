interface CreateElementOptions {
    readonly attrs?: Readonly<Record<string, string>>;
    readonly children?: readonly (HTMLElement | string)[];
    readonly className?: string;
    readonly id?: string;
}

/**
 * Helper to create a DOM element with optional id, className, attributes, and children using safe DOM APIs.
 * @param doc - Target Document.
 * @param tag - HTML tag name.
 * @param options - Optional element attributes and children.
 * @returns Newly created HTMLElement.
 */
function createEl<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
    options: CreateElementOptions = {}
): HTMLElementTagNameMap[K] {
    const element = doc.createElement(tag);

    if (options.id) {
        element.id = options.id;
    }

    if (options.className) {
        element.className = options.className;
    }

    if (options.attrs) {
        for (const [key, value] of Object.entries(options.attrs)) {
            element.setAttribute(key, value);
        }
    }

    if (options.children) {
        for (const child of options.children) {
            if (typeof child === 'string') {
                element.appendChild(doc.createTextNode(child));
            } else {
                element.appendChild(child);
            }
        }
    }

    return element;
}

/**
 * Mount the full go2rtc Cast receiver DOM tree into a Document using strictly safe DOM APIs.
 * @param doc - Target browser or Happy DOM Document.
 */
export function mountReceiverDom(doc: Document): void {
    doc.body.className = 'waiting';
    doc.body.replaceChildren(
        createEl(doc, 'div', {
            children: [
                createEl(doc, 'div', {
                    className: 'waitingClock',
                    id: 'waiting-clock'
                }),
                createEl(doc, 'img', {
                    attrs: { alt: 'go2rtc Cast' },
                    className: 'waitingLogo',
                    id: 'waiting-logo'
                })
            ],
            className: 'waitingScreen',
            id: 'waiting-screen'
        }),
        createEl(doc, 'main', {
            children: [
                createEl(doc, 'img', {
                    attrs: { alt: '' },
                    className: 'stageLayer snapshotLayer',
                    id: 'snapshot-layer'
                }),
                createEl(doc, 'video', {
                    attrs: { autoplay: '', playsinline: '' },
                    className: 'stageLayer liveVideo',
                    id: 'live-video'
                }),
                createEl(doc, 'img', {
                    attrs: { alt: '' },
                    className: 'stageLayer mjpegView',
                    id: 'mjpeg-view'
                })
            ],
            className: 'stage d-none',
            id: 'stage'
        }),
        createEl(doc, 'header', {
            children: [
                createEl(doc, 'div', {
                    children: [
                        createEl(doc, 'div', {
                            className: 'cameraTitle',
                            id: 'camera-title'
                        }),
                        createEl(doc, 'div', {
                            className: 'cameraSubtitle d-none',
                            id: 'camera-subtitle'
                        })
                    ],
                    className: 'hudLeft'
                }),
                createEl(doc, 'div', {
                    children: [
                        createEl(doc, 'div', {
                            attrs: { 'data-tone': 'idle' },
                            className: 'statusBadge d-none',
                            id: 'status-badge'
                        }),
                        createEl(doc, 'div', {
                            className: 'countdownBadge d-none',
                            id: 'countdown-badge'
                        })
                    ],
                    className: 'hudRight'
                })
            ],
            className: 'hudTop d-none',
            id: 'hud-top'
        }),
        createEl(doc, 'aside', {
            className: 'statsOverlay d-none',
            id: 'stats-overlay'
        }),
        createEl(doc, 'div', {
            className: 'errorToast d-none',
            id: 'error-toast'
        })
    );
}

/**
 * Mount the companion /setup.html DOM tree into a Document using strictly safe DOM APIs.
 * @param doc - Target browser or Happy DOM Document.
 */
export function mountSetupDom(doc: Document): void {
    const modeSelect = createEl(doc, 'select', { id: 'input-mode' });

    for (const mode of ['mse', 'webrtc', 'webrtc/tcp', 'mjpeg', 'snapshot']) {
        const option = createEl(doc, 'option', {
            attrs: { value: mode },
            children: [mode]
        });

        modeSelect.appendChild(option);
    }

    modeSelect.value = 'mse';

    const mediaPlayerInput = createEl(doc, 'input', {
        attrs: { type: 'text' },
        id: 'input-media-player'
    });

    mediaPlayerInput.value = 'media_player.living_room_tv';

    const cameraTitleInput = createEl(doc, 'input', {
        attrs: { type: 'text' },
        id: 'input-camera-title'
    });

    cameraTitleInput.value = 'Front Door';

    const streamNameInput = createEl(doc, 'input', {
        attrs: { type: 'text' },
        id: 'input-stream-name'
    });

    streamNameInput.value = 'front_door';

    const go2rtcUrlInput = createEl(doc, 'input', {
        attrs: { type: 'url' },
        id: 'input-go2rtc-url'
    });

    go2rtcUrlInput.value = 'https://go2rtc.example.com';

    const cameraEntityInput = createEl(doc, 'input', {
        attrs: { type: 'text' },
        id: 'input-camera-entity'
    });

    cameraEntityInput.value = 'camera.front_door';

    const autoCloseInput = createEl(doc, 'input', {
        attrs: { type: 'number' },
        id: 'input-auto-close'
    });

    autoCloseInput.value = '45';

    const mutedInput = createEl(doc, 'input', {
        attrs: { type: 'checkbox' },
        id: 'input-muted'
    });

    const showStatsInput = createEl(doc, 'input', {
        attrs: { type: 'checkbox' },
        id: 'input-show-stats'
    });

    const diagnosticUrlInput = createEl(doc, 'input', {
        attrs: { type: 'url' },
        id: 'diagnostic-ws-url'
    });

    diagnosticUrlInput.value = 'wss://go2rtc.example.com/api/ws?src=front_door';

    doc.body.replaceChildren(
        createEl(doc, 'code', { id: 'hosted-app-id' }),
        createEl(doc, 'button', {
            attrs: { type: 'button' },
            children: ['Copy App ID'],
            id: 'copy-app-id-btn'
        }),
        createEl(doc, 'span', { id: 'copy-app-id-status' }),
        createEl(doc, 'code', { id: 'receiver-url' }),
        createEl(doc, 'button', {
            attrs: { type: 'button' },
            children: ['Copy URL'],
            id: 'copy-receiver-url-btn'
        }),
        createEl(doc, 'span', { id: 'copy-receiver-url-status' }),
        mediaPlayerInput,
        cameraTitleInput,
        streamNameInput,
        go2rtcUrlInput,
        cameraEntityInput,
        modeSelect,
        autoCloseInput,
        mutedInput,
        showStatsInput,
        createEl(doc, 'code', { id: 'yaml-output' }),
        createEl(doc, 'button', {
            attrs: { type: 'button' },
            children: ['Copy YAML'],
            id: 'copy-yaml-btn'
        }),
        createEl(doc, 'span', { id: 'copy-yaml-status' }),
        diagnosticUrlInput,
        createEl(doc, 'button', {
            attrs: { type: 'button' },
            children: ['Test Handshake'],
            id: 'run-diagnostic-btn'
        }),
        createEl(doc, 'div', {
            attrs: { 'data-status': 'idle' },
            id: 'diagnostic-result'
        })
    );
}
