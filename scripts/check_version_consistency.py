#!/usr/bin/env python3
"""Verify CHANGELOG.md structure, package.json version, and release tag consistency.

Usage:
    python3 scripts/check_version_consistency.py
    python3 scripts/check_version_consistency.py --tag 1.0.0
    python3 scripts/check_version_consistency.py --tag 1.0.0 --print-notes
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

SEMVER_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)
TAG_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)
SECTION_HEADER_RE = re.compile(r"^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?\s*$")


class ValidationError(Exception):
    """Raised when version or changelog validation fails."""


def parse_changelog(text: str) -> dict[str, tuple[str | None, str]]:
    """Parse Keep a Changelog level-2 sections into {label: (date, body)}."""
    sections: dict[str, tuple[str | None, str]] = {}
    current_label: str | None = None
    current_date: str | None = None
    current_lines: list[str] = []

    def flush() -> None:
        if current_label is None:
            return
        body = "\n".join(current_lines).strip()
        sections[current_label] = (current_date, body)

    for line in text.splitlines():
        match = SECTION_HEADER_RE.match(line)
        if match:
            flush()
            label = match.group(1)
            date_str = match.group(2)
            if label in sections:
                raise ValidationError(f"Duplicate CHANGELOG section heading: [{label}]")
            if label != "Unreleased":
                if not SEMVER_RE.match(label):
                    raise ValidationError(
                        f"Invalid SemVer in CHANGELOG heading: [{label}]"
                    )
                if not date_str:
                    raise ValidationError(
                        f"Released CHANGELOG section [{label}] must include a YYYY-MM-DD date"
                    )
            current_label = label
            current_date = date_str
            current_lines = []
        elif current_label is not None:
            current_lines.append(line)

    flush()

    if "Unreleased" not in sections:
        raise ValidationError("CHANGELOG.md must contain a '## [Unreleased]' section")

    for label, (_, body) in sections.items():
        if label != "Unreleased" and not body:
            raise ValidationError(
                f"Released CHANGELOG section [{label}] must not be empty"
            )

    return sections


def validate_package_json(path: Path) -> str:
    """Validate package.json exists and contains a SemVer version string."""
    if not path.is_file():
        raise ValidationError(f"package.json not found at {path}")

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValidationError(f"Invalid JSON in {path}: {exc}") from exc

    version = data.get("version")
    if not isinstance(version, str) or not SEMVER_RE.match(version):
        raise ValidationError(
            f"package.json version must be valid SemVer, got: {version!r}"
        )

    return version


def resolve_tag_from_env() -> str | None:
    """Detect a git tag name from GitHub Actions environment variables."""
    if os.environ.get("GITHUB_REF_TYPE") == "tag":
        ref_name = os.environ.get("GITHUB_REF_NAME", "").strip()
        return ref_name or None

    github_ref = os.environ.get("GITHUB_REF", "").strip()
    if github_ref.startswith("refs/tags/"):
        return github_ref.removeprefix("refs/tags/")

    return None


def check_consistency(
    changelog_path: Path,
    package_json_path: Path,
    tag: str | None = None,
) -> str | None:
    """Run all version consistency checks and return release notes when tag is set."""
    if not changelog_path.is_file():
        raise ValidationError(f"CHANGELOG.md not found at {changelog_path}")

    pkg_version = validate_package_json(package_json_path)
    sections = parse_changelog(changelog_path.read_text(encoding="utf-8"))

    if tag is None:
        return None

    if not TAG_RE.match(tag):
        raise ValidationError(
            f"Release tag must match X.Y.Z (optional -prerelease, no 'v' prefix), got: {tag!r}"
        )

    expected_version = tag
    if pkg_version != "0.0.0" and pkg_version != expected_version:
        raise ValidationError(
            f"package.json version ({pkg_version}) does not match tag ({expected_version})"
        )

    if expected_version not in sections:
        raise ValidationError(
            f"CHANGELOG.md is missing a '## [{expected_version}] - YYYY-MM-DD' section for tag {tag}"
        )

    _, notes = sections[expected_version]
    if not notes:
        raise ValidationError(
            f"CHANGELOG.md section [{expected_version}] has empty release notes"
        )

    return notes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check CHANGELOG.md, package.json, and release tag consistency."
    )
    parser.add_argument(
        "--changelog",
        type=Path,
        default=Path("CHANGELOG.md"),
        help="Path to CHANGELOG.md",
    )
    parser.add_argument(
        "--package-json",
        type=Path,
        default=Path("package.json"),
        help="Path to package.json",
    )
    parser.add_argument(
        "--tag",
        default=None,
        help="Release tag to validate (e.g. 1.0.0). Defaults to GitHub Actions tag env if set.",
    )
    parser.add_argument(
        "--print-notes",
        action="store_true",
        help="Print extracted release notes for --tag to stdout.",
    )
    args = parser.parse_args(argv)

    tag = args.tag if args.tag is not None else resolve_tag_from_env()
    if args.print_notes and not tag:
        print("check_version_consistency: --print-notes requires --tag", file=sys.stderr)
        return 2

    try:
        notes = check_consistency(args.changelog, args.package_json, tag)
    except ValidationError as exc:
        print(f"check_version_consistency: {exc}", file=sys.stderr)
        return 1

    if args.print_notes:
        print(notes or "")
    elif tag:
        print(f"version-consistency: tag {tag} matches CHANGELOG.md and package.json.")
    else:
        print("version-consistency: CHANGELOG.md and package.json are valid.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
