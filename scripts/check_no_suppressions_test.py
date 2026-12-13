"""Unit tests for scripts/check_no_suppressions.py."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import check_no_suppressions as checker


class CheckNoSuppressionsTest(unittest.TestCase):
    def test_clean_files_pass(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / "clean.ts").write_text(
            "export const answer: number = 42;\n", encoding="utf-8"
        )
        (tmp / "clean.py").write_text(
            "def answer() -> int:\n    return 42\n", encoding="utf-8"
        )
        (tmp / "clean.sh").write_text(
            "#!/usr/bin/env bash\nset -euo pipefail\necho ok\n", encoding="utf-8"
        )
        (tmp / "ci.yml").write_text(
            "name: CI\non: [push]\njobs: {}\n", encoding="utf-8"
        )
        self.assertEqual(checker.scan_files((tmp,)), [])
        self.assertEqual(checker.main([str(tmp)]), 0)

    def test_detects_eslint_stylelint_ts_and_as_any_suppressions(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / "bad.ts").write_text(
            "// eslint-disable-next-line\n"
            "// @ts-expect-error bad\n"
            "// @ts-ignore bad\n"
            "// @ts-nocheck\n"
            "const x = value as any;\n",
            encoding="utf-8",
        )
        (tmp / "bad.css").write_text(
            "/* stylelint-disable */\nbody { color: red; }\n",
            encoding="utf-8",
        )
        violations = checker.scan_files((tmp,))
        self.assertEqual(len(violations), 6)
        self.assertEqual(checker.main([str(tmp)]), 1)

    def test_detects_python_shell_and_workflow_suppressions(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / "bad.py").write_text(
            "import os  # noqa: F401\n"
            "value: int = 'oops'  # type: ignore[assignment]\n",
            encoding="utf-8",
        )
        (tmp / "bad.sh").write_text(
            "#!/usr/bin/env bash\n"
            "# shellcheck disable=SC2086\n"
            "echo $foo\n",
            encoding="utf-8",
        )
        (tmp / "workflow.yml").write_text(
            "steps:\n"
            "  - run: |\n"
            "      # shellcheck disable=SC2034\n"
            "      unused=1\n",
            encoding="utf-8",
        )
        violations = checker.scan_files((tmp,))
        self.assertEqual(len(violations), 4)
        self.assertTrue(any("bad.py:1:" in v and "noqa" in v for v in violations))
        self.assertTrue(
            any("bad.py:2:" in v and "type: ignore" in v for v in violations)
        )
        self.assertTrue(
            any("bad.sh:2:" in v and "shellcheck disable" in v for v in violations)
        )
        self.assertTrue(
            any(
                "workflow.yml:3:" in v and "shellcheck disable" in v
                for v in violations
            )
        )
        self.assertEqual(checker.main([str(tmp)]), 1)

    def test_skips_checker_and_checker_test_files(self) -> None:
        scripts_dir = Path(__file__).resolve().parent
        collected = {path.resolve() for path in checker.iter_files((scripts_dir,))}
        self.assertNotIn(Path(checker.__file__).resolve(), collected)
        self.assertNotIn(Path(__file__).resolve(), collected)
        self.assertEqual(
            checker.iter_files((Path(checker.__file__).resolve(),)),
            [],
        )


if __name__ == "__main__":
    unittest.main()
