#!/usr/bin/env python3
"""Tests for phonehome-media-cache-clean.py."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location(
    "phonehome_media_cache_clean", ROOT / "phonehome-media-cache-clean.py"
)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

BRIDGE = "http://10.0.0.5:8790/media/"


def listing(items) -> str:
    """What `media cache show all` prints, trailing spaces included."""
    out = "URI\n\tLocal File\n---------------\n"
    for uri, path in items:
        out += f"{uri}\n\t{path}   \n"
    return out


class ListingTest(unittest.TestCase):
    def test_reads_asterisks_listing(self) -> None:
        item = (BRIDGE + "b2f636e38c14d0128fc9513b.wav", "/var/cache/asterisk/bucket-74BZj0.wav")
        self.assertEqual(MOD.cache_items(listing([item])), [item])
        self.assertEqual(MOD.cache_items(listing([])), [])


class PlanTest(unittest.TestCase):
    def test_only_played_phonehome_audio_and_stray_files_go(self) -> None:
        now = 100_000.0
        ages = {
            "/c/bucket-played": now - 11 * 60,
            "/c/bucket-playing": now - 60,
            "/c/bucket-other": now - 3600,
            "/c/bucket-stray-old": now - 3600,
            "/c/bucket-stray-new": now - 30,
        }
        played, playing, gone = (BRIDGE + c * 24 + ".wav" for c in "abc")
        items = [
            (played, "/c/bucket-played"),
            (BRIDGE + "d" * 32 + ".wav", "/c/bucket-playing"),
            ("https://example.com/hold-music.wav", "/c/bucket-other"),
            (gone, "/c/bucket-gone"),  # the file went already; the entry goes too
        ]
        entries, orphans = MOD.plan(items, sorted(ages), ages.get, now, 10 * 60)
        self.assertEqual(entries, [played, gone])
        self.assertEqual(orphans, ["/c/bucket-stray-old"])
        self.assertNotIn(playing, entries)


class RunTest(unittest.TestCase):
    def setUp(self) -> None:
        # Its messages would read like a live failure in the deploy log.
        self.out = io.StringIO()
        self.quiet = contextlib.ExitStack()
        self.quiet.enter_context(contextlib.redirect_stdout(self.out))
        self.quiet.enter_context(contextlib.redirect_stderr(self.out))
        self.tmp = tempfile.TemporaryDirectory()
        cache = Path(self.tmp.name)
        MOD.CACHE_DIR = cache
        hour_ago = time.time() - 3600

        def make(name: str, old: bool) -> Path:
            path = cache / name
            path.write_bytes(b"audio")
            if old:
                os.utime(path, (hour_ago, hour_ago))
            return path

        self.played = make("bucket-AAAAAA.wav", True)
        self.playing = make("bucket-BBBBBB.wav", False)
        self.stray = make("bucket-CCCCCC.wav", True)
        self.other = make("t", True)
        self.played_uri = BRIDGE + "a" * 24 + ".wav"
        self.entries = {self.played_uri: str(self.played), BRIDGE + "b" * 24 + ".wav": str(self.playing)}
        self.commands: list[str] = []

        def fake(command: str) -> str:
            self.commands.append(command)
            if command == "media cache show all":
                return listing(self.entries.items())
            Path(self.entries.pop(command.removeprefix("media cache delete "))).unlink()
            return ""

        MOD.asterisk = fake

    def tearDown(self) -> None:
        self.quiet.close()
        self.tmp.cleanup()

    def test_deletes_played_audio_and_strays_and_nothing_else(self) -> None:
        self.assertEqual(MOD.main([]), 0)
        self.assertIn(f"media cache delete {self.played_uri}", self.commands)
        self.assertFalse(self.played.exists())
        self.assertFalse(self.stray.exists())
        self.assertTrue(self.playing.exists(), "audio played in the last 10 minutes stays")
        self.assertTrue(self.other.exists(), "only bucket-* files are cached audio")

    def test_dry_run_changes_nothing(self) -> None:
        self.assertEqual(MOD.main(["--dry-run"]), 0)
        self.assertEqual(self.commands, ["media cache show all"])
        # phonehome-watch reads this line.
        self.assertEqual(self.out.getvalue(), "would delete 1 cached item(s) and 1 unreferenced file(s)\n")
        self.assertTrue(self.played.exists() and self.stray.exists())

    def test_an_entry_asterisk_kept_is_a_failure(self) -> None:
        MOD.asterisk = lambda command: listing(self.entries.items())
        self.assertEqual(MOD.main([]), 1)

    def test_asterisk_not_answering_deletes_nothing(self) -> None:
        def down(_command: str) -> str:
            raise subprocess.CalledProcessError(1, "asterisk")

        MOD.asterisk = down
        self.assertEqual(MOD.main([]), 1)
        self.assertTrue(self.stray.exists(), "without the listing no file can be judged unreferenced")


if __name__ == "__main__":
    unittest.main()
