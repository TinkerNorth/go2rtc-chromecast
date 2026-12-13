# go2rtc Cast Web Receiver

[![CI](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/ci.yml/badge.svg)](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/ci.yml)
[![Security](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/security.yml/badge.svg)](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/security.yml)
[![CodeQL](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/codeql.yml/badge.svg)](https://github.com/TinkerNorth/go2rtc-chromecast/actions/workflows/codeql.yml)
[![Release](https://img.shields.io/github/v/release/TinkerNorth/go2rtc-chromecast)](https://github.com/TinkerNorth/go2rtc-chromecast/releases)
[![License: GPL-2.0-or-later](https://img.shields.io/github/license/TinkerNorth/go2rtc-chromecast)](LICENSE.md)
[![Sponsor](https://img.shields.io/badge/Sponsor-TinkerNorth-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/TinkerNorth)

A ground-up, zero-runtime-dependency Google Cast Web Receiver (CAF v3) and HACS-compatible Home Assistant integration (`custom_components/go2rtc_cast`) for near-real-time camera and doorbell streaming from [go2rtc](https://github.com/AlexxIT/go2rtc), [Frigate](https://frigate.video/), and [Home Assistant](https://www.home-assistant.io/) to Chromecast (2nd/3rd Gen), Chromecast Ultra, Chromecast with Google TV, Nest Hubs, and Android TV, maintained by [TinkerNorth](https://tinkernorth.com/) under the GPL-2.0-or-later license.

Built to eliminate 10–20 second HLS buffering stalls, black-screen doorbell cold starts, Chromecast Ultra / legacy Chromecast H.264 and HEVC hardware decode failures, and unauthenticated local stream exposure with sub-second MSE/WebRTC live playback, instant frame-0 snapshot cross-fades, ephemeral HMAC-SHA256 signed proxying through Home Assistant, and 100% V8 test coverage.

## Standard Cast HLS vs. Home Assistant Cast vs. `go2rtc-chromecast`

| Capability             | Standard HA / Cast HLS (`CC1AD845`)                                           | Home Assistant Cast (`A078F6B0`)                 | `go2rtc-chromecast`                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Latency                | 10–20 s HLS segment buffering                                                 | ~1–4 s after dashboard card mount                | **~0.5–1.5 s MSE / ~0.3–0.6 s WebRTC**                                                                                                                                           |
| Cold-start UX          | Black screen or multi-segment stall                                           | Full Lovelace dashboard reload                   | **Instant frame-0 snapshot cross-fade into live video**                                                                                                                          |
| Hardware compatibility | HEVC-only breaks older Chromecasts; raw 4K/L5.1 H.264 breaks Chromecast Ultra | Full HA frontend struggles on older Cast devices | **Universal H.264 + AAC over MSE with surgical fallback (`mse -> mjpeg -> snapshot` or `webrtc -> mse -> mjpeg -> snapshot`)**                                                   |
| Runtime footprint      | Default Media Receiver (no custom telemetry or fallback)                      | Full Home Assistant dashboard frontend           | **0** runtime npm dependencies                                                                                                                                                   |
| Security               | Unauthenticated local streams or directly exposed `go2rtc`                    | Requires public HTTPS HA + Cast session auth     | **Ephemeral per-boot HMAC-SHA256 short-lived signed tokens proxied through Home Assistant (`requires_auth = False` token-gated endpoints, origin allowlist, zero stored creds)** |
| Busy TV protection     | Interrupts active playback                                                    | Interrupts active playback                       | **Built-in `only_if_idle` guard, automatic `autoCloseSec` teardown, and `SHUTDOWN` WebSocket/`PeerConnection` cleanup**                                                          |

## Quick Setup (Hosted Receiver & Cast App ID)

| Setting                    | Value                                             |
| -------------------------- | ------------------------------------------------- |
| Cast Receiver App ID       | `<YOUR_CAST_APP_ID>` (registered in Cast Console) |
| Hosted Receiver URL        | `https://go2rtc-cast.tinkernorth.com/`            |
| Setup & Stream Tester      | `https://go2rtc-cast.tinkernorth.com/setup.html`  |
| Custom Cast Namespace      | `urn:x-cast:com.tinkernorth.go2rtc`               |
| Home Assistant Integration | `custom_components/go2rtc_cast` (HACS-compatible) |

### 1. Register Your Custom Cast Receiver App ID (Hosted Receiver)

1. Open the [Google Cast SDK Developer Console](https://cast.google.com/publish/) and click **Add New Application** -> **Custom Receiver**.
2. Set the **Receiver Application URL** to **`https://go2rtc-cast.tinkernorth.com/`** (or your self-hosted HTTPS URL below).
3. Copy the generated 8-character Cast Application ID (`<YOUR_CAST_APP_ID>`). While your app remains unpublished, add your Chromecast serial number(s) under **Cast Receiver Devices** and reboot the Cast device once so it fetches the developer allowlist.
4. Open **[`https://go2rtc-cast.tinkernorth.com/setup.html`](https://go2rtc-cast.tinkernorth.com/setup.html)** to validate your stream URLs, generate ready-to-paste Home Assistant configuration snippets, and test receiver payloads directly in your browser.

> **Privacy note:** `/setup.html` is a static client-side page with zero analytics or tracking. All configuration and stream validation stay local to your browser.

### 2. Self-Hosting Your Own Receiver (Optional)

1. Build the static bundle locally with `npm ci && npm run build`, or download a versioned release zip (`go2rtc-chromecast-<version>.zip`) alongside `SHA256SUMS.txt` and its CycloneDX SBOM (`go2rtc-chromecast-<version>.cdx.json`) from [GitHub Releases](https://github.com/TinkerNorth/go2rtc-chromecast/releases).
2. Verify release integrity with `sha256sum -c SHA256SUMS.txt` and serve `dist/` over HTTPS (Google Cast requires a valid TLS certificate).
3. Point your Custom Receiver Application in the Google Cast SDK Developer Console to your HTTPS receiver URL, and include that origin in the Home Assistant integration's allowed origins list.

## Home Assistant Installation (HACS)

### Install via HACS

1. In Home Assistant, open **HACS** -> **Integrations** -> menu (**...**) -> **Custom repositories**.
2. Add `https://github.com/TinkerNorth/go2rtc-chromecast` with category **Integration**.
3. Search for **go2rtc Cast**, install it, and restart Home Assistant.

### Configure via UI Config Flow (Recommended)

Requires Home Assistant **2024.11.0+** with the built-in `cast` and `http` integrations enabled.

1. Go to **Settings -> Devices & Services -> Add Integration -> go2rtc Cast**.
2. Provide:
    - **Cast Receiver Application ID**: `<YOUR_CAST_APP_ID>`
    - **Upstream Type**: `go2rtc` or `frigate`
    - **go2rtc Base URL**: Internal URL reachable by Home Assistant (for example `http://go2rtc.example.com:1984` or Frigate's internal `go2rtc` endpoint)
    - **External Home Assistant URL**: HTTPS URL reachable by your Chromecast (for example `https://ha.example.com`)
    - **Allowed Receiver Origins**: Defaults to `https://go2rtc-cast.tinkernorth.com` (comma-separated origins; add your self-hosted HTTPS origin if self-hosting)
    - **Token TTL**: Short-lived signed token lifetime in seconds (default `90`, bounds `15`–`3600`)
    - **Default Modes**: Transport fallback order (default `mse,mjpeg,snapshot`; supported modes: `mse`, `webrtc`, `webrtc/tcp`, `mjpeg`, `snapshot`)

### Configure via `configuration.yaml` (Optional)

```yaml
go2rtc_cast:
    app_id: '<YOUR_CAST_APP_ID>'
    upstream_type: go2rtc
    go2rtc_url: 'http://go2rtc.example.com:1984'
    external_url: 'https://ha.example.com'
    allowed_origins: 'https://go2rtc-cast.tinkernorth.com'
    token_ttl: 90
    default_modes: 'mse,mjpeg,snapshot'
```

### Example Doorbell Automation (`go2rtc_cast.cast`)

Cast a live camera feed to a TV only when nothing else is playing, showing an instant snapshot cross-fade into MSE live video with audio enabled (`muted: false` is the default) and automatically closing after 45 seconds (call `go2rtc_cast.stop` at any time to dismiss early):

```yaml
alias: 'Doorbell - Cast Front Door to Living Room TV'
mode: restart
triggers:
    - trigger: state
      entity_id: binary_sensor.front_door_button
      to: 'on'
actions:
    - action: go2rtc_cast.cast
      data:
          entity_id: media_player.living_room_tv
          stream: front_door_cast
          title: 'Front Door'
          modes: 'mse,mjpeg,snapshot'
          only_if_idle: true
          auto_close_sec: 45
          muted: false
```

## Custom Cast Protocol (`urn:x-cast:com.tinkernorth.go2rtc`)

In addition to standard CAF `LOAD` interoperability, senders can control the receiver over the `urn:x-cast:com.tinkernorth.go2rtc` custom message namespace:

| Command        | Purpose                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLAY`         | Start or switch to a stream (`wsUrl`, `snapshotUrl`, `modes`, `media`, `title`, `subtitle`, `muted` (default `false`), `autoCloseSec`, `showStats`, `ringId`) |
| `STOP`         | Stop live playback, close WebSocket/`PeerConnection` handles, and optionally exit the receiver (`closeReceiver`, default `true`)                              |
| `TOGGLE_STATS` | Show, hide, or toggle the live on-screen telemetry HUD (optional boolean `enabled`)                                                                           |
| `SET_MUTED`    | Mute or unmute live stream audio without interrupting playback (boolean `muted`)                                                                              |
| `PING`         | Health check returning a `STATUS` message (`phase`, `activeMode`, `codec`, `latencyMs`, `title`, `ringId`, `version`)                                         |

## Recommended Frigate / `go2rtc` Stream Profile

For universal hardware decode across **Chromecast (2nd/3rd Gen), Chromecast Ultra, Nest Hubs, Chromecast with Google TV, and Android TV**, expose a dedicated 1080p **H.264 (High Profile, Level <= 4.2) + AAC** stream with a **1-second keyframe interval (GOP)**. Raw 4K/Level 5.1 H.264 and HEVC-only feeds can fail hardware decode on Chromecast Ultra and legacy Cast firmware, while Opus-only audio fails MSE on older Cast receivers:

```yaml
go2rtc:
    streams:
        front_door_raw:
            - rtsp://camera.example.com/stream1
        front_door_cast:
            # Preferred when your camera already outputs 1080p H.264 (Level <= 4.2, 1s GOP):
            # copy video directly and transcode audio to AAC only.
            - ffmpeg:front_door_raw#audio=aac
            # Or, if your source is 4K / HEVC / H.264 Level 5.1, transcode cleanly to 1080p H.264 + AAC:
            # - ffmpeg:front_door_raw#video=h264#audio=aac#width=1920#height=1080#raw=-profile:v high -level:v 4.1 -g 25
```

## Highlights

- **Zero runtime npm dependencies:** Production bundle ships with `dependencies: {}`, using native browser `WebSocket`, `MediaSource`/`ManagedMediaSource`, `RTCPeerConnection`, and `<img src>` APIs with zero external fonts and zero telemetry.
- **Instant frame-0 snapshot cross-fade:** Displays the latest camera JPEG immediately while negotiating live MSE or WebRTC video in parallel, eliminating black-screen cold starts.
- **Bounded MSE staging & live-edge hysteresis trim:** Keeps memory usage predictable on 1 GB RAM Chromecasts while clamping live playback close to real time.
- **Surgical transport fallback & 8-second connect/startup watchdog:** Automatically steps down `webrtc -> mse -> mjpeg -> snapshot` (or `mse -> mjpeg -> snapshot`) if stream negotiation times out or a codec/network path fails.
- **Ephemeral HMAC-SHA256 signed Home Assistant proxy:** Short-lived, stream-scoped tokens with constant-time validation and receiver `Origin` allowlisting keep Home Assistant bearer tokens and `go2rtc` off the Cast device and off public networks.
- **Busy TV protection & leak-free teardown:** Respects `only_if_idle`, honors `autoCloseSec`, and closes WebSockets and `RTCPeerConnection`s deterministically on `STOP` and CAF `SHUTDOWN`.
- **Zero-suppression engineering:** ESLint 10 (`strictTypeChecked`, `--max-warnings=0`, `import-x/no-cycle`), Stylelint 18, Prettier 3.10, `tsc --noEmit`, zero `innerHTML`, `scripts/check_no_suppressions.py`, 100% Vitest V8 coverage across all runtime modules, Playwright Chromium E2E tests, Python stdlib Home Assistant integration tests, CodeQL, OSV-Scanner, Gitleaks, and SHA-pinned GitHub Actions.

## Development

Requires **Node.js 24+** (see `.nvmrc`) and **Python 3.12+** (for Home Assistant integration tests and repository verification scripts).

```sh
npm ci
npm run hooks:install
npm run check
npm run test:e2e
python3 -m unittest discover -s tests/ha -p 'test_*.py' -v
```

Run the full local CI suite mirroring GitHub Actions:

```sh
sh scripts/ci-local.sh --allow-missing
```

Run fast iteration checks (skips Playwright E2E and external security scanners):

```sh
sh scripts/ci-local.sh --quick
```

Start the local Vite development server on port `9000`:

```sh
npm start
```

## Releases

Releases are cut strictly from semantic version tags (`vX.Y.Z`) matching an entry in [`CHANGELOG.md`](CHANGELOG.md). Pushing a release tag triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which:

1. Runs the shared TinkerNorth security gates (`_security.yml`) with 40-character SHA-pinned actions.
2. Verifies tag and `CHANGELOG.md` consistency.
3. Stamps `package.json` with the tag version, runs Home Assistant integration tests, verifies zero suppressions, runs `npm run check` and Playwright Chromium E2E tests, and builds `dist/`.
4. Packages `go2rtc-chromecast-<version>.zip`, a CycloneDX SBOM (`go2rtc-chromecast-<version>.cdx.json`), and `SHA256SUMS.txt`.
5. Deploys `dist/` to GitHub Pages (`https://go2rtc-cast.tinkernorth.com/`) and atomically publishes the GitHub Release.

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md)
- [Changelog](CHANGELOG.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Privacy Policy](PRIVACY.md)
- [Third-Party Attributions](THIRD_PARTY.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [License (GPL-2.0-or-later)](LICENSE.md)

## Support TinkerNorth

This receiver and Home Assistant integration are free, open-source, and self-funded with zero ads, zero paywalls, and zero tracking. If they improved your camera and doorbell casting setup and you want to support ongoing maintenance and other TinkerNorth open-source projects:

- **[GitHub Sponsors](https://github.com/sponsors/TinkerNorth)** (recommended)
- **[Ko-fi](https://ko-fi.com/tinkernorth)**
- **[Buy Me a Coffee](https://buymeacoffee.com/tinkernorth)**
- **[All TinkerNorth support options](https://tinkernorth.com/donate/)**
