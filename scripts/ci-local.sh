#!/usr/bin/env sh
set -eu

quick=0
allow_missing=0

for arg in "$@"; do
  case "$arg" in
    --quick)
      quick=1
      ;;
    --allow-missing)
      allow_missing=1
      ;;
    *)
      echo "Usage: sh scripts/ci-local.sh [--quick] [--allow-missing]" >&2
      exit 2
      ;;
  esac
done

step() {
  echo ""
  echo "==> $1"
}

step "GitHub Actions SHA-pin check"
sh scripts/check-action-pins.sh

step "Security allowlist expiry check"
python3 scripts/security-allowlist.py check

step "Zero lint and type suppressions check"
python3 scripts/check_no_suppressions.py

step "Version and CHANGELOG consistency check"
python3 scripts/check_version_consistency.py

step "Python helper script unit tests"
python3 -m unittest discover -s scripts -p '*_test.py'

step "Home Assistant integration unit tests"
python3 -m unittest discover -s tests/ha -p 'test_*.py' -v

step "Prettier formatting check"
npm run format:check

step "ESLint (zero warnings)"
npm run lint:code

step "TypeScript strict typecheck"
npm run lint:ts

step "Stylelint CSS check"
npm run lint:css

step "Vitest unit tests with V8 coverage thresholds"
npm run test:coverage

step "Production Vite build"
npm run build

if [ "$quick" -eq 1 ]; then
  echo ""
  echo "Quick local CI checks passed (skipped E2E and external security scanners)."
  exit 0
fi

step "Playwright real-Chromium E2E tests"
npm run test:e2e

step "OSV dependency vulnerability scan"
if command -v osv-scanner >/dev/null 2>&1; then
  bash scripts/osv-scan.sh -- .
elif [ "$allow_missing" -eq 1 ]; then
  echo "WARNING: osv-scanner is not installed; skipping OSV scan (--allow-missing)."
else
  echo "ERROR: osv-scanner is not installed. Install it or pass --allow-missing." >&2
  exit 1
fi

step "Gitleaks secret scan"
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks git --config=.gitleaks.toml --redact --exit-code=1 .
elif [ "$allow_missing" -eq 1 ]; then
  echo "WARNING: gitleaks is not installed; skipping secret scan (--allow-missing)."
else
  echo "ERROR: gitleaks is not installed. Install it or pass --allow-missing." >&2
  exit 1
fi

echo ""
echo "All local CI checks passed."
