# Architecture

This document describes the module boundaries, Home Assistant token-gated proxy dataflow, runtime invariants, and four-tier verification pyramid of `go2rtc-chromecast` (`v1.x`).

## High-Level Design

The Cast Web Receiver enforces a strict one-way dependency graph (**zero circular imports**, **zero `window.*` globals**, **zero static singletons**, **zero `innerHTML`**, and **zero runtime npm dependencies**):

```mermaid
flowchart TD
    Main["src/main.ts (Receiver Entry)"] --> App["src/app/* (receiver.ts, castBindings.ts)"]
    SetupEntry["src/setup.ts (Setup & Tester Entry)"] --> UI["src/ui/* (renderer.ts, setupApp.ts)"]
    App --> Domain["src/domain/* (url, protocol, state, reducer, viewModel)"]
    App --> Stream["src/stream/* (go2rtcEngine.ts, mseBuffer.ts, types.ts)"]
    App --> Cast["src/cast/* (cafRuntime.ts, types.ts)"]
    App --> UI
    UI --> Domain
    UI --> Stream
    Stream --> Domain
    Cast --> Domain
```

## Home Assistant Token-Gated Proxy Dataflow

To keep Home Assistant long-lived tokens and internal `go2rtc` servers off the Chromecast and off public networks, the optional Home Assistant integration (`custom_components/go2rtc_cast`) mediates every stream through ephemeral per-boot HMAC-SHA256 signed URLs:

```mermaid
sequenceDiagram
    participant HA as "Home Assistant (go2rtc_cast.cast)"
    participant Cast as "Chromecast (go2rtc-cast.tinkernorth.com)"
    participant Proxy as "HA Token-Gated Proxy (requires_auth = False)"
    participant Go2RTC as "LAN go2rtc / Frigate"

    HA->>HA: Check target media_player idle state (only_if_idle)
    HA->>HA: Mint short-lived HMAC-SHA256 token bound to stream & expiry
    HA->>Cast: Send PLAY on urn:x-cast:com.tinkernorth.go2rtc (signed WS & snapshot URLs)
    par Frame-0 Snapshot Cold Start
        Cast->>Proxy: GET /api/go2rtc_cast/snapshot/{token} (Origin allowlisted)
        Proxy->>Proxy: Verify Origin, HMAC signature, expiry & stream binding
        Proxy->>Go2RTC: Fetch JPEG frame over local network
        Go2RTC-->>Proxy: JPEG frame
        Proxy-->>Cast: JPEG frame (painted immediately)
    and Live Stream Negotiation
        Cast->>Proxy: Open WSS /api/go2rtc_cast/ws/{token} (Origin allowlisted)
        Proxy->>Proxy: Verify Origin, HMAC signature, expiry & stream binding
        Proxy->>Go2RTC: Bridge WebSocket to configured go2rtc stream
        Go2RTC-->>Proxy: fMP4 / WebRTC stream
        Proxy-->>Cast: Live media frames (cross-fade when decoded)
    end
    Note over Cast,Go2RTC: STOP, autoCloseSec expiry, or SHUTDOWN closes WS/PeerConnection cleanly
```

## Directory Layout

```text
src/
├── main.ts                  # Receiver composition root wiring CAF runtime, stream engine, renderer & unload hooks
├── setup.ts                 # Hosted setup & stream tester companion entry point (/setup.html)
├── app/
│   ├── receiver.ts          # DI coordinator: pure FSM dispatch, effect execution, 8s connect watchdog & auto-close timer
│   └── castBindings.ts      # CAF system/interceptor & urn:x-cast:com.tinkernorth.go2rtc message wiring
├── domain/                  # 100% pure, frozen, zero-DOM / zero-CAF / zero-network core
│   ├── url.ts               # Strict http(s)/ws(s) URL normalization & safe CSS URL formatting
│   ├── protocol.ts          # Custom namespace & CAF LOAD command parsing and STATUS/ERROR message types
│   ├── state.ts             # ReceiverState, ActiveSession, ReceiverEvent, ReceiverEffect & StreamTelemetry types
│   ├── reducer.ts           # Pure (state, event, nowMs) -> { state, effects } FSM & fallback transitions
│   └── viewModel.ts         # Pure ReceiverState -> ReceiverViewModel projection & ambient clock formatting
├── stream/
│   ├── types.ts             # Strict StreamEnginePort & browser API DI interfaces
│   ├── mseBuffer.ts         # MSE codec table & probing, bounded staging queue & live-edge hysteresis trim
│   └── go2rtcEngine.ts      # go2rtc WebSocket MSE, WebRTC, binary-JPEG MJPEG & snapshot display engine
├── cast/
│   ├── types.ts             # Strict CastRuntimePort interfaces (DI boundary)
│   └── cafRuntime.ts        # Live Google Cast CAF v3 runtime adapter
├── ui/
│   ├── renderer.ts          # Memoized ViewModel -> DOM projector (zero innerHTML)
│   └── setupApp.ts          # Zero-dependency setup, YAML generator & WebSocket diagnostic companion UI
├── css/
│   ├── receiver.css         # TV receiver layout, snapshot cross-fade, OSD & telemetry HUD styles
│   └── setup.css            # Responsive dark-theme styling for /setup.html
├── img/
│   └── logo.svg             # Lightweight vector SVG branding asset
├── public/
│   ├── CNAME                # GitHub Pages custom domain (go2rtc-cast.tinkernorth.com)
│   └── favicon.ico          # Static favicon copied verbatim to dist/
├── index.html               # Receiver page: explicit https:// CAF SDK script, zero external font imports
└── setup.html               # Hosted setup & stream tester companion page (/setup.html)

custom_components/
└── go2rtc_cast/             # HACS-compatible Home Assistant integration
    ├── __init__.py          # Integration setup, token-gated WS/snapshot proxy views & cast/stop services
    ├── cast_client.py       # Chromecast lookup, only_if_idle guard & custom namespace pychromecast controller
    ├── config_flow.py       # UI Config Flow & options flow
    ├── const.py             # Domain constants, defaults, bounds & proxy paths
    ├── manifest.json        # Home Assistant integration manifest
    ├── services.yaml        # Service schemas for go2rtc_cast.cast and go2rtc_cast.stop
    ├── strings.json         # Source UI strings
    ├── token.py             # Pure-stdlib HMAC-SHA256 token minting, constant-time verification & origin allowlist
    └── translations/
        └── en.json          # English UI Config Flow & options translations

e2e/
└── receiver.spec.ts         # Playwright real-Chromium E2E tests against compiled dist/ bundle
tests/
└── ha/                      # Python stdlib unittest suites (test_token.py, test_cast_client.py, test_proxy_and_services.py)
scripts/                     # Local CI parity, action-pin lint, allowlist expiry, zero-suppression & version checks
```

## Key Runtime Invariants

1. **Single-flight `session.generation` cancellation**: Every new `PLAY` command increments `loadGeneration` / `session.generation` and immediately tears down the superseded stream engine session, WebSocket, `RTCPeerConnection`, and timers so stale callbacks from an older session are ignored. Intra-session transport fallback preserves `session.generation` while advancing `activeModeIndex`, `reconnectCount`, and the stream engine's internal attempt ID.
2. **Instant snapshot-to-live cross-fade**: On `PLAY`, the receiver loads and renders a frame-0 camera snapshot immediately via `<img src>` while negotiating live video in parallel, then cross-fades cleanly into the live `<video>` element only after video decoding advances — eliminating cold-start black screens on doorbell and motion triggers.
3. **Bounded MSE staging queue & live-edge hysteresis trim**: Incoming fMP4 MSE chunks flow through a strictly bounded `MseStagingQueue` (`SourceBuffer` backpressure protection sized for 1 GB RAM Chromecast devices), historical buffer ranges are trimmed continuously, and live-edge hysteresis adjustment (`computeMseLiveAdjustment`) keeps playback clamped near real time over extended viewing sessions.
4. **8-second connect/startup watchdog & surgical fallback**: An 8-second connect/startup watchdog (`STREAM_WATCHDOG_MS = 8_000`) catches hung handshakes, unsupported codecs, or blocked WebRTC paths during stream startup and escalates deterministically down the transport ladder (`webrtc -> mse -> mjpeg -> snapshot` or `mse -> mjpeg -> snapshot`) without locking the TV on a blank screen.
5. **Zero-leak teardown (`STOP`, `autoCloseSec`, `SHUTDOWN`)**: Stopping a camera, reaching `autoCloseSec`, switching streams, or receiving CAF `SHUTDOWN` / page unload closes WebSockets, tears down `RTCPeerConnection` instances, revokes object URLs, cancels animation/timer handles, and resets media elements deterministically.
6. **Zero `innerHTML`, safe URL validation & zero third-party telemetry**: All runtime DOM mutations use `textContent`, `createElement`, `replaceChildren`, and strict URL scheme validation (`http:`, `https:`, `ws:`, `wss:`). Neither the receiver nor `/setup.html` loads external fonts, analytics, or third-party assets beyond Google's official `https://` CAF v3 SDK.
7. **Zero suppressions & zero circular imports**: Enforced in CI across TypeScript, CSS, HTML, Python, shell scripts, and GitHub Workflows via `import-x/no-cycle`, `eslint --max-warnings=0` (`strictTypeChecked`), Stylelint 18, `tsc --noEmit`, and `scripts/check_no_suppressions.py`.

## Verification Pyramid

1. **Pure & adapter unit tests (`src/domain/__tests__/`, `src/stream/__tests__/`, `src/cast/__tests__/`, `src/ui/__tests__/`, `src/app/__tests__/`)**: Fast, deterministic Vitest suites exercising every FSM transition, URL and command validator, MSE codec probing, bounded staging queue, live-edge hysteresis trim, WebRTC/binary-JPEG MJPEG/snapshot engine, CAF runtime adapter, and DOM projection with enforced Vitest V8 coverage thresholds (**100% statements, 100% branches, 100% functions, and 100% lines** across all covered runtime modules).
2. **Happy DOM DI integration tests (`src/app/__tests__/receiver.test.ts`)**: Exercise the full receiver coordinator using typed fake Cast and stream runtimes (`src/test/fakeCastRuntime.ts`, `src/test/fakeStreamEngine.ts`) in Happy DOM, verifying single-flight `session.generation` cancellation, instant snapshot-to-live cross-fades, 8-second connect/startup watchdog fallback transitions, `autoCloseSec` teardown, `TOGGLE_STATS`, `SET_MUTED`, `PING`, and leak-free `SHUTDOWN` / `dispose()`.
3. **Playwright real-Chromium E2E tests (`e2e/`)**: Serve the compiled multi-page `dist/` bundle (`dist/index.html` and `dist/setup.html`) to headless Chromium against a mock CAF runtime and local mock `go2rtc` HTTP/WebSocket server, proving zero unexpected external network requests, snapshot-to-live playback, live telemetry HUD rendering, transport fallback recovery, clean `SHUTDOWN` teardown, and `/setup.html` companion behavior.
4. **Python stdlib Home Assistant integration tests (`tests/ha/`)**: Run via `python3 -m unittest discover -s tests/ha -p 'test_*.py' -v` with zero external runtime test dependencies, verifying ephemeral HMAC-SHA256 token minting, constant-time signature validation, expiration checks, stream binding, receiver `Origin` allowlisting, proxy forwarding safety, `only_if_idle` busy-TV protection, and `go2rtc_cast.cast` service payloads.
