# Contributing to go2rtc Cast Web Receiver

Thank you for your interest in contributing. This repository follows TinkerNorth engineering standards: small pure modules, immutable data flow, strict dependency injection, zero suppressions, empirical testing, and transparent supply-chain practices.

## Prerequisites

- **Node.js 24+** (matching `.nvmrc`)
- **Python 3.12+** (for Home Assistant integration unit tests and repository consistency, suppression, and security helper scripts)
- **Playwright Chromium** (installed via `npx playwright install chromium` for E2E tests)
- Optional local security scanners: `osv-scanner` and `gitleaks`

## Local Setup

```sh
git clone https://github.com/TinkerNorth/go2rtc-chromecast.git
cd go2rtc-chromecast
npm ci
npm run hooks:install
```

Installing git hooks configures `core.hooksPath=.githooks`, running Prettier, ESLint, TypeScript, Stylelint, action-pin lint, allowlist expiry checks, zero-suppression checks, and `CHANGELOG.md` validation on every commit.

## Coding Standards

- **Immutability by default**: Keep domain state, payloads, transport specs, and view models immutable and frozen (`Object.freeze`). Never mutate incoming Cast messages or stream descriptors in place.
- **Strict one-way layering & zero circular imports**: Keep pure logic in `src/domain/`, stream transports in `src/stream/`, CAF adapters in `src/cast/`, safe DOM projection in `src/ui/`, and DI orchestration in `src/app/`. Circular imports are rejected by `import-x/no-cycle`.
- **Zero globals, zero `innerHTML`, zero suppressions**: Inject dependencies through constructors/factories instead of reading `window.*` globals, construct all DOM updates with `textContent`, `createElement`, and `replaceChildren`, and never add `eslint-disable`, `stylelint-disable`, `shellcheck disable`, `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `as any`, `noqa`, or `type: ignore` — enforced across source, tests, Home Assistant component code, scripts, and workflows by `scripts/check_no_suppressions.py`.
- **Tests instead of comments**: Express invariants and edge cases through clear unit, integration, and E2E tests rather than inline commentary. Keep JSDoc annotations accurate on declared TypeScript functions as enforced by ESLint.
- **Strict static checks**:
    - Formatting is enforced via Prettier (`npm run format` / `npm run format:check`).
    - ESLint runs `strictTypeChecked` and `stylisticTypeChecked` with `--max-warnings=0`.
    - TypeScript compiles cleanly with `strict: true`, `noUncheckedIndexedAccess`, and `ES2022` target (`npm run lint:ts`).
    - CSS is validated with Stylelint 18 (`npm run lint:css`).
- **Coverage thresholds**: All pull requests must satisfy the Vitest V8 coverage thresholds in `vitest.config.ts` (**100% statements, branches, functions, and lines** across all covered runtime modules).
- **Home Assistant integration testability**: Keep token signing, constant-time verification, origin allowlist checks, URL validation, and proxy logic under `custom_components/go2rtc_cast/` cleanly testable using Python's standard library `unittest` under `tests/ha/` without requiring a full Home Assistant runtime in CI.

## Verification Commands

| Command                                                      | Purpose                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `npm run format`                                             | Auto-format all supported files with Prettier                                  |
| `npm run lint`                                               | Run Prettier check, ESLint (`--max-warnings=0`), `tsc --noEmit`, and Stylelint |
| `npm run test`                                               | Run Vitest unit and integration tests                                          |
| `npm run test:coverage`                                      | Run Vitest with V8 coverage report and enforced 100% thresholds                |
| `npm run build`                                              | Build production multi-page `dist/` bundle via Vite                            |
| `npm run check`                                              | Run `lint`, `test:coverage`, and `build`                                       |
| `npm run test:e2e`                                           | Run Playwright real-Chromium E2E tests against `dist/`                         |
| `python3 -m unittest discover -s tests/ha -p 'test_*.py' -v` | Run Home Assistant integration unit tests                                      |
| `python3 -m unittest discover -s scripts -p '*_test.py' -v`  | Run repository verification helper unit tests                                  |
| `sh scripts/ci-local.sh --quick`                             | Fast local CI parity without E2E or external scanners                          |
| `sh scripts/ci-local.sh --allow-missing`                     | Full local CI parity (warns if `osv-scanner` or `gitleaks` are absent)         |

## Security & Supply-Chain Rules

- **Pinned GitHub Actions**: Every `uses:` entry in `.github/workflows/*.yml` must be pinned to a 40-character commit SHA followed by `# vX.Y.Z` (enforced by `scripts/check-action-pins.sh`).
- **Vulnerability allowlist**: Never add unreviewed vulnerability ignores. Any temporary exception in `.security/allowlist.yaml` requires all four fields (`cve`, specific `reason`, `owner`, and `expires` no more than 90 days out) plus maintainer review and a linked tracking issue.
- **Secret hygiene**: Never commit real tokens, API keys, private LAN IPs, or personal hostnames. Use generic example domains (`example.com`, `go2rtc-cast.tinkernorth.com`) and synthetic fixtures (`token-<label>` or `e2e-token`). Full git history is scanned by Gitleaks on every PR, push, and release.

## Testing on Chromecast Hardware

1. Build the receiver (`npm run build`) and serve `dist/` over HTTPS (or use the hosted receiver at `https://go2rtc-cast.tinkernorth.com/`).
2. Register your receiver URL in the [Google Cast SDK Developer Console](https://cast.google.com/publish/) and register your Chromecast's serial number as a test device (or publish the receiver).
3. Configure your Cast Receiver Application ID in the `go2rtc_cast` Home Assistant integration and trigger `go2rtc_cast.cast` against your Chromecast `media_player` entity.
4. Open `chrome://inspect/#devices` in Chrome on the same network while casting to inspect live console logs, WebSocket/MSE frames, stats telemetry, and DOM state on the Chromecast.

## Pull Requests

1. Fork the repository and create a feature or fix branch from `main`.
2. Add or update unit, integration, E2E, and Home Assistant tests covering your changes.
3. Add a brief note under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md) for user-facing changes.
4. Run `sh scripts/ci-local.sh --allow-missing` and verify every check passes before opening your PR.

## Cutting a Release (Maintainers)

1. Move entries from `## [Unreleased]` into `## [X.Y.Z] - YYYY-MM-DD` in `CHANGELOG.md` and merge to `main`.
2. Verify `python3 scripts/check_version_consistency.py --tag vX.Y.Z` passes cleanly.
3. Create and push an annotated tag:
    ```sh
    git tag -a vX.Y.Z -m "Release vX.Y.Z"
    git push origin vX.Y.Z
    ```
4. GitHub Actions (`.github/workflows/release.yml`) automatically verifies security gates, runs Home Assistant and Vitest/Playwright verification suites, builds the version-stamped bundle, deploys `dist/` to GitHub Pages, and publishes the GitHub Release with archive, CycloneDX SBOM, and `SHA256SUMS.txt`.
