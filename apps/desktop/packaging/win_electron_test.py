"""Offline checks for the Electron entry in Windows desktop packages."""
import importlib.util
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

PACKAGE = Path(__file__).with_name("win") / "package.py"


class WindowsElectronPackagingTest(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("win_package", PACKAGE)
        self.win = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.win)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.archive = Path(directory.name) / "Linger.zip"

    def write_archive(self, manifest=b'{"main":"dist/main/index.mjs"}', main=b"export {};"):
        with zipfile.ZipFile(self.archive, "w") as archive:
            if manifest is not None:
                archive.writestr("Linger/resources/app/package.json", manifest)
            if main is not None:
                archive.writestr("Linger/resources/app/dist/main/index.mjs", main)

    def test_rejects_invalid_source_entry_before_packaging(self):
        desktop = self.archive.parent
        (desktop / "package.json").write_text(
            '{"version":"0.0.0","devDependencies":{"electron":"^41.0.0"}}',
            encoding="utf-8",
        )
        daemon = desktop / "daemon.exe"
        teamhub = desktop / "teamhub.exe"
        daemon.write_bytes(b"daemon")
        teamhub.write_bytes(b"teamhub")
        entry = desktop / self.win.ELECTRON_MAIN
        entry.parent.mkdir(parents=True)
        out = desktop / "out"
        with (
            patch.object(self.win, "DESKTOP", str(desktop)),
            patch.object(self.win, "DAEMON", str(daemon)),
            patch.object(self.win, "TEAMHUB_LAUNCHER", str(teamhub)),
            patch.object(sys, "argv", ["package.py", "--out", str(out)]),
            patch.object(self.win, "check_teamhub"),
            patch.object(self.win, "check_runtime"),
            patch.object(self.win, "check_seed_manifest"),
            patch.object(self.win, "stage_app", side_effect=RuntimeError("unexpected staging")) as stage,
        ):
            for kind in ("missing", "empty", "directory"):
                with self.subTest(kind=kind):
                    if kind == "empty":
                        entry.touch()
                    elif kind == "directory":
                        entry.unlink()
                        entry.mkdir()
                    with self.assertRaisesRegex(SystemExit, r"dist/main/index\.mjs"):
                        self.win.main()
                    stage.assert_not_called()
                    self.assertFalse(out.exists())

    def test_accepts_portable_app_entry(self):
        self.write_archive()
        self.win.verify_electron_archive(self.archive)

    def test_rejects_missing_or_empty_main(self):
        for main in (None, b""):
            with self.subTest(main=main):
                self.write_archive(main=main)
                with self.assertRaisesRegex(SystemExit, r"missing non-empty .*dist/main/index\.mjs"):
                    self.win.verify_electron_archive(self.archive)

    def test_rejects_missing_invalid_or_wrong_manifest(self):
        cases = (
            (None, r"missing .*package\.json"),
            (b"{", r"invalid JSON in .*package\.json"),
            (b"[]", r"package\.json must set main"),
            (b'{"main":"dist/other.mjs"}', r"package\.json must set main"),
        )
        for manifest, message in cases:
            with self.subTest(manifest=manifest):
                self.write_archive(manifest=manifest)
                with self.assertRaisesRegex(SystemExit, message):
                    self.win.verify_electron_archive(self.archive)
