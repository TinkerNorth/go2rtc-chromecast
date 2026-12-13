#!/usr/bin/env python3
"""Enforce zero lint and type suppressions across source, test, script, workflow, and config files.

Usage:
    python3 scripts/check_no_suppressions.py [path ...]
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

DEFAULT_TARGETS = (
    Path("src"),
    Path("e2e"),
    Path("custom_components"),
    Path("tests"),
    Path("scripts"),
    Path(".github/workflows"),
    Path("vite.config.ts"),
    Path("vitest.config.ts"),
    Path("playwright.config.ts"),
    Path("eslint.config.mjs"),
)

SCAN_EXTENSIONS = {
    ".ts",
    ".js",
    ".mjs",
    ".css",
    ".html",
    ".py",
    ".sh",
    ".yml",
    ".yaml",
}

SELF_PATHS = frozenset(
    {
        Path(__file__).resolve(),
        Path(__file__).resolve().with_name("check_no_suppressions_test.py"),
    }
)

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("eslint-disable", re.compile(r"eslint-disable")),
    ("stylelint-disable", re.compile(r"stylelint-disable")),
    ("shellcheck disable", re.compile(r"shellcheck\s+disable")),
    ("@ts-expect-error", re.compile(r"@ts-expect-error")),
    ("@ts-ignore", re.compile(r"@ts-ignore")),
    ("@ts-nocheck", re.compile(r"@ts-nocheck")),
    ("as any", re.compile(r"\bas\s+any\b")),
    ("noqa", re.compile(r"\bnoqa\b")),
    ("type: ignore", re.compile(r"type:\s*ignore")),
)


def is_skipped_self_file(path: Path) -> bool:
    """Return True when path points to this checker or its unit test module."""
    return path.resolve() in SELF_PATHS


def iter_files(targets: tuple[Path, ...]) -> list[Path]:
    """Collect sorted files matching SCAN_EXTENSIONS under the given paths."""
    files: list[Path] = []
    for target in targets:
        if target.is_file():
            if not is_skipped_self_file(target):
                files.append(target)
        elif target.is_dir():
            for child in sorted(target.rglob("*")):
                if (
                    child.is_file()
                    and "node_modules" not in child.parts
                    and child.suffix in SCAN_EXTENSIONS
                    and not is_skipped_self_file(child)
                ):
                    files.append(child)
    return sorted(set(files))


def scan_files(targets: tuple[Path, ...]) -> list[str]:
    """Return formatted violation strings for any forbidden suppression found."""
    violations: list[str] = []
    for path in iter_files(targets):
        text = path.read_text(encoding="utf-8")
        for line_no, line in enumerate(text.splitlines(), start=1):
            for label, pattern in FORBIDDEN_PATTERNS:
                if pattern.search(line):
                    violations.append(
                        f"{path}:{line_no}: forbidden suppression '{label}'"
                    )
    return violations


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    targets = tuple(Path(a) for a in args) if args else DEFAULT_TARGETS
    violations = scan_files(targets)
    if violations:
        for violation in violations:
            print(violation, file=sys.stderr)
        print(
            f"check_no_suppressions: found {len(violations)} forbidden suppression(s).",
            file=sys.stderr,
        )
        return 1

    print("check_no_suppressions: zero lint or type suppressions found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
