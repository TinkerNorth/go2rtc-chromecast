# Third-Party Software and Attributions

This project is licensed under the GNU General Public License v2.0 or later ([`LICENSE.md`](LICENSE.md)).

## Runtime Dependencies

The Cast Web Receiver ships with **zero runtime npm dependencies** (`dependencies: {}`).

| Component                                                | Source                                                                                                    | License                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Google Cast Application Framework (CAF) Web Receiver SDK | Loaded at runtime from `https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js` | Google Cast SDK Additional Developer Terms of Service |

## Ecosystem Interoperability

The optional HACS-compatible Home Assistant integration (`custom_components/go2rtc_cast`) runs inside a user's existing Home Assistant instance and interoperates with the following independent open-source projects without bundling or vendoring them:

- **Home Assistant Core** ([`home-assistant/core`](https://github.com/home-assistant/core)) — Apache-2.0 License. Provides the host runtime, HTTP/WebSocket view interfaces, and Cast media player integration.
- **go2rtc** ([`AlexxIT/go2rtc`](https://github.com/AlexxIT/go2rtc)) — MIT License. Upstream camera restreaming server providing WebSocket MSE/WebRTC, MJPEG, and snapshot endpoints.
- **Frigate NVR** ([`blakeblackshear/frigate`](https://github.com/blakeblackshear/frigate)) — MIT License. Compatible upstream NVR exposing camera streams through its bundled `go2rtc` instance.

## Development, Build, and Security Tooling

A CycloneDX Software Bill of Materials (`go2rtc-chromecast-<version>.cdx.json`) is published with every tagged GitHub Release. Development and verification tooling includes Vite, TypeScript, Vitest, `@vitest/coverage-v8`, Happy DOM, Playwright, ESLint, `typescript-eslint`, `eslint-plugin-import-x`, `eslint-plugin-jsdoc`, `eslint-plugin-promise`, Prettier, and Stylelint, along with GitHub Actions security tooling (OSV-Scanner, Gitleaks, and CodeQL).
