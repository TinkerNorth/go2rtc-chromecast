# Security Policy

## Supported Versions

Security fixes are provided for the latest tagged release on `main`.

| Version               | Supported |
| --------------------- | --------- |
| Latest `v1.x` release | Yes       |
| `< 1.0.0`             | No        |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Instead, report vulnerabilities privately through either:

1. **GitHub Private Vulnerability Reporting**: [Report a vulnerability](https://github.com/TinkerNorth/go2rtc-chromecast/security/advisories/new)
2. **Email**: `security@tinkernorth.com`

Include as much detail as possible:

- Affected version or commit SHA
- Clear reproduction steps or proof-of-concept
- Potential impact (e.g., XSS on receiver origin, token forgery or replay, WebSocket origin bypass, CORS/SSRF abuse on the Home Assistant proxy)
- Suggested remediation, if known

### Response Expectations

- **Acknowledgement**: within 72 hours
- **Triage and assessment**: within 7 days
- **Coordinated disclosure**: we work with reporters to ship a patched release and publish an advisory before public disclosure.

## Runtime & Proxy Security Architecture

- **Ephemeral HMAC-SHA256 signed tokens**: The Home Assistant integration (`custom_components/go2rtc_cast`) generates an ephemeral per-boot 32-byte signing secret and mints short-lived tokens bound to stream name, endpoint kind (`ws` vs. `snapshot`), expiration, and nonce, verified in constant time (`hmac.compare_digest`). Long-lived Home Assistant access tokens and `go2rtc` credentials are never transmitted to or stored on the Chromecast.
- **Token-gated Home Assistant proxy & origin allowlist**: Proxy endpoints (`requires_auth = False` at `/api/go2rtc_cast/ws/{token}` and `/api/go2rtc_cast/snapshot/{token}`) accept requests only with a valid, unexpired token matching the endpoint kind, reject path traversal in stream names, validate the receiver `Origin` header against an explicit non-wildcard allowlist, and forward upstream exclusively to the configured `go2rtc` server to prevent open SSRF.
- **Zero `innerHTML` & strict URL validation**: All runtime DOM updates use `textContent`, `createElement`, and `replaceChildren`, and all stream/snapshot URLs are validated against explicit allowed schemes (`http:`, `https:`, `ws:`, `wss:`).

## Automated Security Controls

This repository enforces automated supply-chain, static, and runtime security practices on every pull request, push to `main`, weekly schedule, and release tag:

- **Zero runtime npm dependencies**: Production receiver code ships with `dependencies: {}` and uses native browser `WebSocket`, `MediaSource`/`ManagedMediaSource`, `RTCPeerConnection`, and `<img src>` APIs.
- **No external asset requests**: Zero Google Fonts or third-party trackers; only the official Google Cast CAF v3 Web Receiver SDK is loaded over explicit `https://`.
- **Action SHA pinning**: All GitHub Actions references are pinned to 40-character commit SHAs and validated by `scripts/check-action-pins.sh`.
- **Zero lint/type suppressions**: `scripts/check_no_suppressions.py` enforces zero `eslint-disable`, `stylelint-disable`, `shellcheck disable`, `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `as any`, `noqa`, or `type: ignore` escape hatches across source, tests, Home Assistant integration code, scripts, and workflows.
- **Static analysis**: GitHub CodeQL (`javascript-typescript`, `security-extended` and `security-and-quality` query suites).
- **Dependency scanning**: OSV-Scanner against `package-lock.json`, GitHub Dependency Review blocking high-severity PR introductions, and weekly Dependabot updates.
- **Expiring allowlist policy**: Temporary CVE exceptions in `.security/allowlist.yaml` must specify an owner, justification, and expiration date (max 90 days) enforced in CI.
- **Secret scanning**: Gitleaks scans the full git history on every CI run and release.
- **Release integrity**: Every tagged release publishes `SHA256SUMS.txt` and a CycloneDX SBOM (`go2rtc-chromecast-<version>.cdx.json`) alongside the built receiver archive.
