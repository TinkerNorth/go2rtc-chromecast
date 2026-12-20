# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **AWS S3 + CloudFront Production Hosting & Keyless OIDC Deploys**: Migrated `https://go2rtc-cast.tinkernorth.com/` off GitHub Pages to a private AWS S3 bucket behind CloudFront (with Origin Access Control, HTTP/2 + HTTP/3, TLS 1.2+ wildcard certificate, split `Cache-Control` caching, CloudFront Function `/setup` → `/setup.html` rewrite, and strict CSP/HSTS/COOP/Permissions-Policy response headers). Updated `.github/workflows/release.yml` to deploy via keyless GitHub Actions OIDC (`production` environment), removed `src/public/CNAME`, and added `.github/workflows/rollback.yml` for SHA-256-verified instant rollbacks from immutable release archives.

## [1.1.1] - 2026-12-13

### Fixed

- **Home Assistant `aiohttp_cors` `OPTIONS` Route Conflict**: Subclassed `HomeAssistantView` (`_SelfManagedCorsView`) to register `Go2RtcCastWsView` and `Go2RtcCastSnapshotView` routes directly via Home Assistant's `request_handler_factory` without attaching `aiohttp_cors`, fixing a startup `ValueError` (`already has OPTIONS handler`) on Home Assistant instances with `http.cors_allowed_origins` configured.
- **Home Assistant `KEY_HASS` Lookup**: Resolve the Home Assistant instance via `homeassistant.helpers.http.KEY_HASS` with fallback to `request.app["hass"]` for forward compatibility with aiohttp 4.
- **Frigate Self-Signed TLS (`validate_ssl: false`)**: Propagate `validate_ssl` from discovered Frigate config entries into upstream WebSocket and snapshot requests so Frigate instances using self-signed certificates work without extra configuration.

## [1.1.0] - 2026-12-13

### Added

- **Published Hosted Cast Receiver Default (`02028A0F`)**: Pre-configured the published TinkerNorth hosted Google Cast Web Receiver App ID (`02028A0F`, served at `https://go2rtc-cast.tinkernorth.com/`) as the default across the Home Assistant Config Flow, YAML setup, and `/setup.html` companion so users can cast out of the box without registering their own Cast Developer Console application.
- **1-Click Home Assistant Setup Links**: Added official `my.home-assistant.io` HACS repository and `go2rtc_cast` Config Flow deep links to both `README.md` and `/setup.html`, alongside a one-click Copy App ID button.

## [1.0.0] - 2026-12-13

### Added

- **Zero-Dependency Google Cast Web Receiver (CAF v3)**: Ground-up TypeScript receiver (`src/`) with **zero runtime npm dependencies** (`dependencies: {}`), strict one-way module layering, zero circular imports, zero `window.*` runtime globals, and zero `innerHTML` usage.
- **Deterministic Immutable FSM Core (`src/domain/`)**: Pure `(state, event) -> { state, effects }` state machine driving single-flight `session.generation` cancellation, intra-session transport fallback escalation (`activeModeIndex` / `reconnectCount`), auto-close lifecycle timers, and memoized DOM view-model projection.
- **Sub-Second Live Stream Engines (`src/stream/`)**: Native `go2rtc` MSE over WebSocket (`mseBuffer.ts`, `go2rtcEngine.ts`) with MSE codec probing, bounded `SourceBuffer` staging queue, and live-edge hysteresis trim, WebRTC signaling and transport, binary JPEG frames over `go2rtc` WebSocket (`mjpeg`), and instant snapshot display & fallback with smooth snapshot-to-live cross-fade.
- **Surgical Fallback, 8-Second Watchdog & Telemetry HUD**: Automatic transport fallback ladder (`webrtc -> mse -> mjpeg -> snapshot` or `mse -> mjpeg -> snapshot`), 8-second connect/startup watchdog recovery, configurable `autoCloseSec` idle teardown, live on-screen diagnostics HUD (`TOGGLE_STATS`), and leak-free WebSocket/`RTCPeerConnection` cleanup on `STOP` and CAF `SHUTDOWN`.
- **Custom Cast Namespace & CAF Interoperability (`src/cast/`)**: Supports `urn:x-cast:com.tinkernorth.go2rtc` commands (`PLAY`, `STOP`, `TOGGLE_STATS`, `SET_MUTED`, `PING`) alongside standard CAF `LOAD` requests.
- **Hosted Companion Setup & Stream Tester (`/setup.html`)**: Zero-dependency static multi-page Vite 8 companion UI (`dist/index.html` + `dist/setup.html`) for configuring Cast App IDs, testing stream payloads, and generating Home Assistant automation snippets client-side.
- **HACS-Compatible Home Assistant Integration (`custom_components/go2rtc_cast`)**: Includes UI Config Flow and YAML setup, the `go2rtc_cast.cast` and `go2rtc_cast.stop` services with `only_if_idle` busy-TV protection, ephemeral per-boot HMAC-SHA256 short-lived signed token minting, and origin-allowlisted token-gated WebSocket (`/api/go2rtc_cast/ws/{token}`) and snapshot (`/api/go2rtc_cast/snapshot/{token}`) proxy views (`requires_auth = False`).
- **Four-Tier Verification & Supply-Chain Pipeline**: 100% Vitest V8 coverage across all runtime modules, Happy DOM DI integration tests, Playwright real-Chromium E2E tests against `dist/`, Python stdlib Home Assistant integration tests (`tests/ha/`), ESLint 10 (`strictTypeChecked`, `--max-warnings=0`, `import-x/no-cycle`), Stylelint 18, Prettier 3.10, automated zero-suppression checks (`scripts/check_no_suppressions.py`), CodeQL, OSV-Scanner, Gitleaks, SHA-pinned GitHub Actions, and tag-driven GitHub Pages + CycloneDX SBOM releases.
