# Privacy Policy

The go2rtc Cast Web Receiver and companion setup page maintained by TinkerNorth are designed to operate with **zero telemetry and zero tracking**.

## What Data Is Handled

When you cast a camera or doorbell stream to a Google Cast device running this receiver:

- **Stream URLs and short-lived signed tokens**: Sent directly from your Home Assistant instance or local Cast sender to your Cast device over your local Cast session so the receiver can fetch the initial camera snapshot and open the live stream from **your** Home Assistant proxy or `go2rtc` server.
- **Camera frames, snapshots, and session diagnostics**: Processed strictly in volatile memory on the Cast device for the duration of the active Cast session and discarded immediately on `STOP`, `autoCloseSec` expiration, or `SHUTDOWN`.
- **Setup companion page (`/setup.html`)**: Runs entirely client-side inside your browser; any server URLs, Cast App IDs, or camera names you enter stay local to your browser session.

## What Data Is NOT Collected

- TinkerNorth does **not** operate any backend service, media relay, TURN/signaling server, or cloud proxy for this receiver.
- This receiver does **not** collect analytics, crash telemetry, camera snapshots, usage metrics, or advertising identifiers.
- This receiver does **not** transmit your Home Assistant address, `go2rtc` address, camera names, stream tokens, or video frames to TinkerNorth or any third party.
- Tokens and stream URLs are never persisted to cookies, `localStorage`, or external storage by the receiver.

## Third-Party Runtime Services

- **Static hosting (GitHub Pages)**: When using the hosted receiver at `https://go2rtc-cast.tinkernorth.com/`, your Cast device downloads the static HTML/JS/CSS bundle from GitHub Pages subject to [GitHub's Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-privacy-statement). You can eliminate even this static fetch by self-hosting `dist/` on your own HTTPS server.
- **Google Cast Receiver SDK**: The receiver loads Google's official Cast Application Framework Web Receiver runtime (`https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js`), which operates under Google's Cast platform terms and privacy policy.

## Contact

For privacy questions or concerns, contact `security@tinkernorth.com`.
