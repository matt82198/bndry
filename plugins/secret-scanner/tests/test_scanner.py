"""Regression tests for scanner internals that need raw paths or byte strings."""

import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
runner = runpy.run_path(str(ROOT / "bin/scan-runner.py"))
scanner = runner["_load_vendored_scanner"]()


class ScannerTests(unittest.TestCase):
    def test_binary_probe_fails_closed_on_unreadable_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.bin"
            with self.assertRaisesRegex(scanner.ScanError, r"sample\.bin"):
                scanner.is_binary_file(path)
            path.write_bytes(b"text")
            self.assertFalse(scanner.is_binary_file(path))
            path.write_bytes(b"text\x00")
            self.assertTrue(scanner.is_binary_file(path))

    def test_review_09_equivalent_ignore_paths(self):
        normalize = runner["_norm_path_for_ignore"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            name = "docs/sample.txt"
            (root / "docs").mkdir()
            (root / name).touch()
            for candidate in ("x/../" + name, "docs/./sample.txt", str(root / name)):
                self.assertEqual(normalize(candidate, root), name)
            if os.name == "posix":
                (root / "link").symlink_to(root / "docs")
                self.assertEqual(normalize("link/sample.txt", root), name)

    def rules(self, line):
        return [rule for _, rule, _, fatal in scanner.scan_blob("sample.txt", line.encode()) if fatal]

    def test_review_19_placeholder_after_value(self):
        key = "authorization" + " = "
        value = "Basic " + "dXNlcjpSM2Fs" + "UGFzcw=="
        for quote in ("'", '"'):
            line = key + quote + value + quote + "  # example: rotate quarterly"
            self.assertIn("generic_secret_assignment", self.rules(line))
        self.assertEqual(self.rules(key + '"${MY_VALUE}"'), [])

    def test_review_20_only_password_can_excuse_a_dsn(self):
        for user, password in [("", "s3cr3t" + "P4ss"), ("user", "s3cr3t/" + "P4ss")]:
            url = "redis" + "://" + user + ":" + password + "@prod:6379/test"
            with self.subTest(user=user):
                self.assertFalse(scanner._connection_password_is_placeholder(url))
                self.assertIn("connection_string", self.rules(url))
        self.assertEqual(self.rules("redis" + "://:changeme@prod:6379/test"), [])

    def test_review_21_non_utf8_git_listing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            if os.name == "posix":
                subprocess.run(["git", "init", "-q"], cwd=root, check=True, env=scanner._git_repo_env())
                candidate = root / os.fsdecode(b"file-\xff")
                candidate.touch()
                self.assertIn(candidate, scanner._git_committable_set(root))
                self.assertIn(candidate, scanner.scan_paths([root]))
                return
            # Windows uses surrogatepass, so encode the surrogate with the native
            # filesystem codec. A raw POSIX 0xff would fail before the assertion.
            def git_output(cmd, **kwargs):
                data = os.fsencode(root) + b"\n" if cmd[1] == "rev-parse" else os.fsencode("file-\udcff\0")
                if kwargs.get("encoding"):
                    data = data.decode(kwargs["encoding"], kwargs["errors"])
                return subprocess.CompletedProcess(cmd, 0, stdout=data)

            with patch.object(subprocess, "run", git_output):
                paths = scanner._git_committable_set(root)
            self.assertIsNotNone(paths)
            self.assertIn(root / "file-\udcff", paths)

    def test_listing_failure_still_walks_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            candidate = root / "file.txt"
            candidate.touch()
            with patch.object(subprocess, "run", side_effect=OSError("git unavailable")):
                self.assertIsNone(scanner._git_committable_set(root))
                self.assertIn(candidate, scanner.scan_paths([root]))


if __name__ == "__main__":
    unittest.main()
