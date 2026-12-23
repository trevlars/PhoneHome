#!/usr/bin/env python3
"""Delete Asterisk's cached copies of PhoneHome audio 10-15 minutes after they play.

Asterisk keeps every file it plays from the PhoneHome bridge in its media cache:
prompts, personal greetings and messages played on a house phone. It kept them
forever, listed in AstDB so they survived restarts, and deleting a message or
greeting in PhoneHome never reached them (docs/privacy-security.md). The bridge
gives every playback a new one-time URL, so an entry is never used again.

Runs in the FreePBX container from phonehome-media-cache-clean.timer. Entries for
the bridge's media URLs whose file is older than --older-than minutes go through
`media cache delete`, which also removes the file and the AstDB entry. Cache
files that no entry refers to go once they are as old. Nothing else is touched.

Usage: phonehome-media-cache-clean [--older-than MINUTES] [--dry-run]
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

CACHE_DIR = Path("/var/cache/asterisk")
# The bridge's one-time /media/<token>.wav URLs (bridged/src/index.mjs, vm-ivr.mjs).
PHONEHOME_MEDIA = re.compile(r"^https?://[^/\s]+/media/[0-9a-f]{16,64}\.wav$")


def asterisk(command: str) -> str:
    return subprocess.run(
        ["asterisk", "-rx", command], check=True, capture_output=True, text=True, timeout=30
    ).stdout


def cache_items(listing: str) -> list[tuple[str, str]]:
    """(uri, local file) pairs from `media cache show all`."""
    items: list[tuple[str, str]] = []
    uri = None
    for line in listing.splitlines():
        if line.startswith("\t"):
            if uri:
                items.append((uri, line.strip()))
            uri = None
        elif "://" in line:
            uri = line.strip()
    return items


def plan(
    items: list[tuple[str, str]],
    files: list[str],
    mtime: Callable[[str], float | None],
    now: float,
    older_than: float,
) -> tuple[list[str], list[str]]:
    """The entries to delete through Asterisk, and the files no entry refers to."""
    cutoff = now - older_than
    entries = []
    referenced = set()
    for uri, path in items:
        referenced.add(path)
        if not PHONEHOME_MEDIA.match(uri):
            continue
        played = mtime(path)
        if played is None or played < cutoff:
            entries.append(uri)
    orphans = [f for f in files if f not in referenced and (mtime(f) or now) < cutoff]
    return entries, orphans


def mtime(path: str) -> float | None:
    try:
        return os.stat(path).st_mtime
    except OSError:
        return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--older-than", type=float, default=10, metavar="MINUTES")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    now = time.time()
    older_than = args.older_than * 60
    try:
        listing = asterisk("media cache show all")
    except (OSError, subprocess.SubprocessError) as e:
        print(f"phonehome-media-cache-clean: Asterisk did not answer ({e}); nothing deleted", file=sys.stderr)
        return 1
    files = sorted(str(f) for f in CACHE_DIR.glob("bucket-*"))
    entries, orphans = plan(cache_items(listing), files, mtime, now, older_than)
    if args.dry_run:
        print(f"would delete {len(entries)} cached item(s) and {len(orphans)} unreferenced file(s)")
        return 0

    for uri in entries:
        try:
            asterisk(f"media cache delete {uri}")
        except (OSError, subprocess.SubprocessError):
            pass  # counted below
    failed = 0
    for path in orphans:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        except OSError:
            failed += 1
    try:
        left, _ = plan(cache_items(asterisk("media cache show all")), [], mtime, now, older_than)
    except (OSError, subprocess.SubprocessError):
        left = entries
    failed += len(left)
    if entries or orphans:
        print(
            f"phonehome-media-cache-clean: deleted {len(entries) - len(left)} cached item(s) "
            f"and {len(orphans)} unreferenced file(s)"
            + (f"; {failed} could not be deleted" if failed else "")
        )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
