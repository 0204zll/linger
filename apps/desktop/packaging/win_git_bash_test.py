"""Checks for Windows Desktop PortableGit archive caching, extraction, and zip verification.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import hashlib
import importlib.util
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))


def load_module(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, *relative_path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class WindowsGitBashPackagingTest(unittest.TestCase):
    def setUp(self):
        self.win = load_module("win_package_git_bash", ("win", "package.py"))
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def test_git_bash_archive_reuses_verified_cache_and_rejects_mismatched_download(self):
        cache = os.path.join(self.root, "cache")
        os.makedirs(cache)
        cached = os.path.join(cache, self.win.GIT_BASH_ARCHIVE)
        payload = b"valid-portable-git-archive"
        payload_sha = hashlib.sha256(payload).hexdigest()

        with mock.patch.object(self.win, "GIT_BASH_SHA256", payload_sha):
            with open(cached, "wb") as out:
                out.write(payload)
            with mock.patch.object(self.win.urllib.request, "urlopen", side_effect=AssertionError("unexpected fetch")):
                self.assertEqual(self.win.git_bash_archive(cache), cached)

            with open(cached, "wb") as out:
                out.write(b"corrupt-cache")
            with mock.patch.object(self.win.urllib.request, "urlopen", return_value=io.BytesIO(payload)) as fetch:
                self.assertEqual(self.win.git_bash_archive(cache), cached)
            self.assertEqual(fetch.call_count, 1)
            with open(cached, "rb") as cached_file:
                self.assertEqual(hashlib.sha256(cached_file.read()).hexdigest(), payload_sha)

            os.remove(cached)
            with mock.patch.object(self.win.urllib.request, "urlopen", return_value=io.BytesIO(b"bad-download")):
                with self.assertRaises(SystemExit) as stopped:
                    self.win.git_bash_archive(cache)
            self.assertIn("sha256 mismatch", str(stopped.exception))
            self.assertFalse(os.path.exists(cached + ".part"))
            self.assertFalse(os.path.exists(cached))

    def test_extract_git_bash_prunes_gui_docs_and_requires_bash_executables(self):
        dest = os.path.join(self.root, "stage", "resources", "runtime", "git-bash")

        def fake_unpack(_archive_path, target):
            for relative, content in (
                ("bin/bash.exe", b"MZ-bash-launcher"),
                ("usr/bin/bash.exe", b"MZ-bash"),
                ("usr/bin/grep.exe", b"MZ-grep"),
                ("mingw64/share/doc/git-doc/index.html", b"doc"),
                ("cmd/git-gui.exe", b"MZ-gui"),
                ("git-bash.exe", b"MZ-mintty"),
                ("ReleaseNotes.html", b"notes"),
            ):
                full = os.path.join(target, *relative.split("/"))
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as out:
                    out.write(content)

        with mock.patch.object(self.win, "_unpack_7z", side_effect=fake_unpack):
            self.win.extract_git_bash("PortableGit.7z.exe", dest)

        self.assertTrue(os.path.isfile(os.path.join(dest, "bin", "bash.exe")))
        self.assertTrue(os.path.isfile(os.path.join(dest, "usr", "bin", "bash.exe")))
        self.assertTrue(os.path.isfile(os.path.join(dest, "usr", "bin", "grep.exe")))
        self.assertFalse(os.path.exists(os.path.join(dest, "mingw64", "share", "doc")))
        self.assertFalse(os.path.exists(os.path.join(dest, "cmd", "git-gui.exe")))
        self.assertFalse(os.path.exists(os.path.join(dest, "git-bash.exe")))
        self.assertFalse(os.path.exists(os.path.join(dest, "ReleaseNotes.html")))

        missing_dest = os.path.join(self.root, "missing-dest")

        def fake_missing(_archive_path, target):
            os.makedirs(os.path.join(target, "bin"), exist_ok=True)
            with open(os.path.join(target, "bin", "git.exe"), "wb") as out:
                out.write(b"MZ-git")

        with mock.patch.object(self.win, "_unpack_7z", side_effect=fake_missing):
            with self.assertRaises(SystemExit) as stopped:
                self.win.extract_git_bash("PortableGit.7z.exe", missing_dest)
        self.assertIn("bin/bash.exe", str(stopped.exception))

    def test_verify_git_bash_archive_requires_non_empty_bundled_executable(self):
        good_zip = os.path.join(self.root, "good.zip")
        with zipfile.ZipFile(good_zip, "w") as archive:
            archive.writestr(self.win.GIT_BASH_ARCHIVE_ENTRY, b"MZ-bash")
        self.win.verify_git_bash_archive(good_zip)

        missing_zip = os.path.join(self.root, "missing.zip")
        with zipfile.ZipFile(missing_zip, "w") as archive:
            archive.writestr("Linger/resources/runtime/pwsh/pwsh.exe", b"MZ-pwsh")
        with self.assertRaises(SystemExit) as stopped:
            self.win.verify_git_bash_archive(missing_zip)
        self.assertIn("bash.exe", str(stopped.exception))

        empty_zip = os.path.join(self.root, "empty.zip")
        with zipfile.ZipFile(empty_zip, "w") as archive:
            archive.writestr(self.win.GIT_BASH_ARCHIVE_ENTRY, b"")
        with self.assertRaises(SystemExit) as stopped:
            self.win.verify_git_bash_archive(empty_zip)
        self.assertIn("bash.exe", str(stopped.exception))


if __name__ == "__main__":
    unittest.main()
