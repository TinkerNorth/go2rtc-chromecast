## Summary

<!-- Describe what this change does and why. -->

## Linked Issues

<!-- Fixes #... -->

## Verification

- [ ] `npm run check` passes (`format:check`, `eslint --max-warnings=0`, `tsc --noEmit`, `stylelint`, `vitest --coverage`, `vite build`)
- [ ] `npm run test:e2e` passes against the built `dist/` bundle
- [ ] `python3 -m unittest discover -s tests/ha -p 'test_*.py' -v` passes
- [ ] `sh scripts/ci-local.sh --allow-missing` passes
- [ ] Added or updated unit / integration / E2E tests covering all new and changed flows
- [ ] Updated `CHANGELOG.md` under `## [Unreleased]` (for user-facing changes)
- [ ] Verified on Cast hardware (if applicable — note device model and go2rtc/Frigate/HA version below)

## Hardware / Environment Notes

<!-- Optional: Chromecast model, go2rtc/Frigate/Home Assistant version, camera codec. -->
