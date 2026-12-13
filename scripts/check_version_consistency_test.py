"""Unit tests for scripts/check_version_consistency.py."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import check_version_consistency as checker


VALID_CHANGELOG = """# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [2.0.0] - 2026-12-12

### Added
- Tag-based GitHub Release and GitHub Pages deployment.

### Fixed
- Eliminated black-screen transitions when switching cameras.
"""


class CheckVersionConsistencyTest(unittest.TestCase):
    def _write_fixture(
        self,
        changelog_text: str = VALID_CHANGELOG,
        package_version: str = "0.0.0",
    ) -> tuple[Path, Path]:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        changelog = tmp / "CHANGELOG.md"
        pkg = tmp / "package.json"
        changelog.write_text(changelog_text, encoding="utf-8")
        pkg.write_text(
            json.dumps({"name": "go2rtc-chromecast", "version": package_version}),
            encoding="utf-8",
        )
        return changelog, pkg

    def test_valid_branch_check_passes(self) -> None:
        changelog, pkg = self._write_fixture()
        self.assertIsNone(checker.check_consistency(changelog, pkg, tag=None))

    def test_valid_tag_returns_extracted_notes(self) -> None:
        changelog, pkg = self._write_fixture()
        notes = checker.check_consistency(changelog, pkg, tag="v2.0.0")
        self.assertIsNotNone(notes)
        self.assertIn("Tag-based GitHub Release", notes or "")
        self.assertIn("Eliminated black-screen", notes or "")

    def test_stamped_package_json_matching_tag_passes(self) -> None:
        changelog, pkg = self._write_fixture(package_version="2.0.0")
        notes = checker.check_consistency(changelog, pkg, tag="v2.0.0")
        self.assertIn("Tag-based GitHub Release", notes or "")

    def test_stamped_package_json_mismatching_tag_fails(self) -> None:
        changelog, pkg = self._write_fixture(package_version="1.9.9")
        with self.assertRaisesRegex(checker.ValidationError, "does not match tag"):
            checker.check_consistency(changelog, pkg, tag="v2.0.0")

    def test_missing_unreleased_heading_fails(self) -> None:
        changelog, pkg = self._write_fixture(
            changelog_text="# Changelog\n\n## [2.0.0] - 2026-12-12\n\n- Initial\n"
        )
        with self.assertRaisesRegex(checker.ValidationError, "Unreleased"):
            checker.check_consistency(changelog, pkg)

    def test_duplicate_version_heading_fails(self) -> None:
        dup = VALID_CHANGELOG + "\n## [2.0.0] - 2026-12-13\n\n- Duplicate\n"
        changelog, pkg = self._write_fixture(changelog_text=dup)
        with self.assertRaisesRegex(checker.ValidationError, "Duplicate"):
            checker.check_consistency(changelog, pkg)

    def test_missing_date_on_released_section_fails(self) -> None:
        changelog, pkg = self._write_fixture(
            changelog_text="# Changelog\n\n## [Unreleased]\n\n## [2.0.0]\n\n- Change\n"
        )
        with self.assertRaisesRegex(checker.ValidationError, "YYYY-MM-DD"):
            checker.check_consistency(changelog, pkg)

    def test_empty_released_section_fails(self) -> None:
        changelog, pkg = self._write_fixture(
            changelog_text="# Changelog\n\n## [Unreleased]\n\n## [2.0.0] - 2026-12-12\n"
        )
        with self.assertRaisesRegex(checker.ValidationError, "must not be empty"):
            checker.check_consistency(changelog, pkg)

    def test_invalid_tag_format_fails(self) -> None:
        changelog, pkg = self._write_fixture()
        with self.assertRaisesRegex(checker.ValidationError, "Release tag must match"):
            checker.check_consistency(changelog, pkg, tag="2.0.0")

    def test_tag_missing_from_changelog_fails(self) -> None:
        changelog, pkg = self._write_fixture()
        with self.assertRaisesRegex(checker.ValidationError, "missing"):
            checker.check_consistency(changelog, pkg, tag="v9.9.9")

    def test_cli_print_notes_requires_tag(self) -> None:
        changelog, pkg = self._write_fixture()
        with mock.patch.dict(os.environ, {}, clear=True):
            exit_code = checker.main(
                [
                    "--changelog",
                    str(changelog),
                    "--package-json",
                    str(pkg),
                    "--print-notes",
                ]
            )
        self.assertEqual(exit_code, 2)

    def test_cli_resolves_tag_from_github_env(self) -> None:
        changelog, pkg = self._write_fixture()
        env = {
            "GITHUB_REF_TYPE": "tag",
            "GITHUB_REF_NAME": "v2.0.0",
            "GITHUB_REF": "refs/tags/v2.0.0",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            exit_code = checker.main(
                [
                    "--changelog",
                    str(changelog),
                    "--package-json",
                    str(pkg),
                ]
            )
        self.assertEqual(exit_code, 0)


if __name__ == "__main__":
    unittest.main()
