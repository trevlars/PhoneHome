#!/usr/bin/env python3
"""Tell the host when something that carries family calls has broken.

Runs on the Proxmox host every 5 minutes (phonehome-watch.timer). It only reads.
In Nov-Dec 2026 remote house phones were silent for five weeks and nothing said
so: the phones registered and rang, and every service looked healthy.

Alerts go to PHONEHOME_ALERT_WEBHOOK as JSON {"title", "message"}, for example a
Home Assistant webhook automation. Without one they only reach the journal.
Messages name extensions, never people, because they pass through push services.

Settings come from /etc/phonehome/freepbx-syncd.env (proxmox-rsync.sh writes it),
then /etc/phonehome/watch.env (written by hand):
  PHONEHOME_CT, FREEPBX_CT   container ids, required
  SIP_PUBLIC_HOST            public name remote phones use
  PHONEHOME_ALERT_WEBHOOK    optional
  PHONEHOME_RTP_RANGE        the router's UDP forward, default 10000-10200

`phonehome-watch --dry-run` prints every check, sends nothing and saves nothing.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

PHONEHOME_CT = os.environ.get("PHONEHOME_CT", "").strip()
FREEPBX_CT = os.environ.get("FREEPBX_CT", "").strip()
SIP_HOST = os.environ.get("SIP_PUBLIC_HOST", "").strip()
WEBHOOK = os.environ.get("PHONEHOME_ALERT_WEBHOOK", "").strip()
RTP_RANGE = os.environ.get("PHONEHOME_RTP_RANGE", "").strip() or "10000-10200"
STATE = Path(os.environ.get("PHONEHOME_WATCH_STATE", "/var/lib/phonehome/watch.json"))
DB = "/var/lib/kids-landline/kids-landline.db"

MIN = 60
DAY = 24 * 3600
REMIND = DAY
DISK_PCT = 90
CERT_DAYS = 14
BACKUP_DAYS = 8
# The weekly restore test (phonehome-restore-test) writes its result here.
RESTORE_STATE = Path(os.environ.get("PHONEHOME_RESTORE_TEST_STATE", "/var/lib/phonehome/restore-test.json"))
RESTORE_DAYS = 8
# Installed by the deploy; its age gives a new install time for the first weekly run.
RESTORE_TIMER = Path(os.environ.get("PHONEHOME_RESTORE_TEST_TIMER", "/etc/systemd/system/phonehome-restore-test.timer"))
# Alert while the backup disk holds fewer than this many nights of new archives.
BACKUP_NIGHTS = 3
# Five seconds of audio sent to the house phone. Shorter calls prove nothing.
SILENT_MIN_PACKETS = 250
# phonehome-media-cache-clean deletes played audio after 10-15 minutes.
MEDIA_CACHE_MIN = 60
CACHE_CLEANER = "/usr/local/sbin/phonehome-media-cache-clean"
# Hand-made copies of the family database keep what families delete (docs/privacy-security.md).
DB_COPY_DAYS = 14
# coturn on this host relays calls for phones outside the home (docs/hosting.md).
TURN_CONF = Path("/etc/turnserver.conf")
STUN_COOKIE = 0x2112A442
# What a crash means for calls, per service.
SERVICES = {
    "kids-landline": ("The PhoneHome server", "Calls in progress then were likely cut off."),
    "phonehome-bridge": ("The bridge", "House phone calls in progress then were likely cut off."),
}
# The bridge exits by design when it cannot reach Asterisk; the Asterisk and
# bridge checks report that.
DEPENDENCY_EXIT = re.compile(
    r"Asterisk did not come back|\[bridged\] fatal .*(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT)"
)


class Problem:
    """Something wrong right now. Alerts once it has lasted `grace` seconds."""

    def __init__(self, key: str, text: str, grace: int = 0) -> None:
        self.key, self.text, self.grace = key, text, grace


def run(*cmd: str, timeout: int = 30) -> str:
    return subprocess.run(
        cmd, check=True, capture_output=True, text=True, timeout=timeout
    ).stdout


def ct(ctid: str, *cmd: str) -> str:
    return run("pct", "exec", ctid, "--", *cmd)


# ---------------------------------------------------------------- parsing ----


def rtp_range(show_settings: str) -> str | None:
    start = re.search(r"Port start:\s*(\d+)", show_settings)
    end = re.search(r"Port end:\s*(\d+)", show_settings)
    return f"{start[1]}-{end[1]}" if start and end else None


def registered(show_contacts: str) -> set[str]:
    """Extensions with a Contact that answers qualify."""
    return set(re.findall(r"Contact:\s+(\d+)/\S+\s+\S+\s+Avail\b", show_contacts))


def silent_calls(journal: str) -> dict[str, str]:
    """Finished calls where one side's audio never arrived: {call: "house phone" or "app"}."""
    calls: dict[str, dict] = {}
    for line in journal.splitlines():
        m = re.search(r"RTP summary (\S+) call=(call_[\w-]+)", line)
        if not m:
            continue
        c = calls.setdefault(m[2], {"ended": False, "sent": 0, "app": None, "legs": {}})
        c["ended"] |= m[1] != "5s"
        for name, value in re.findall(
            r"\b(webrtcIn|sipOut|fxsIn|callerRx|calleeRx|callerTx|calleeTx)=(\d+)", line
        ):
            n = int(value)
            if name in ("fxsIn", "callerRx", "calleeRx"):
                c["legs"][name] = max(n, c["legs"].get(name, 0))
            elif name == "webrtcIn":
                c["app"] = max(n, c["app"] or 0)
            else:
                c["sent"] = max(n, c["sent"])
    silent = {}
    for call, c in calls.items():
        if not c["ended"]:
            continue
        # A leg that is already gone reports 0 in the last line, so only a leg
        # that never reported anything counts.
        if c["sent"] >= SILENT_MIN_PACKETS and 0 in c["legs"].values():
            silent[call] = "house phone"
        elif c["app"] == 0 and c["legs"].get("fxsIn", 0) >= SILENT_MIN_PACKETS:
            silent[call] = "app"
    return silent


def cleartext_sip_blocked(rules: str) -> bool:
    """Whether phonehome-sip-lanonly.sh's rule is loaded, in its nft or iptables form."""
    nft = re.search(r"udp dport 5060 ip saddr != \{[^}]*\} (counter [^\n]*)?drop", rules)
    jump = "-A INPUT -p udp -m udp --dport 5060 -j PHONEHOME_SIP_LAN" in rules
    return bool(nft) or (jump and "-A PHONEHOME_SIP_LAN -j DROP" in rules)


def stale_media(conf: str, public_ip: str) -> list[str]:
    """Remote extensions whose media_address is not the current public IP."""
    blocks = re.findall(r"ATA (\d+) \(remote\)\n\[\1\]\(\+\)\n((?:[^;\n]+\n?)*)", conf)
    return [ext for ext, body in blocks if f"media_address={public_ip}" not in body.splitlines()]


def backup_ok(log: str, ctid: str) -> bool:
    """Whether the newest vzdump log for a container ends in success."""
    return f"Finished Backup of VM {ctid}" in log and "ERROR:" not in log


def archive_info(log: str) -> tuple[str, int] | None:
    """Path and size of the archive a vzdump log wrote."""
    path = re.findall(r"creating vzdump archive '([^']+)'", log)
    size = re.findall(r"archive file size: ([\d.]+)\s*([KMGT]?)B", log)
    if not path or not size:
        return None
    num, unit = size[-1]
    scale = {"": 1, "K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4}[unit]
    return path[-1], int(float(num) * scale)


def backup_space_problem(free: int, nightly: int, nights: int = BACKUP_NIGHTS) -> Problem | None:
    """The backup disk holds too few nights of new PhoneHome archives."""
    if nightly <= 0 or free >= nights * nightly:
        return None
    left = free // nightly
    return Problem(
        "backup-space",
        f"The backup disk has {free / 1024 ** 3:.0f} GB free, room for about {left} more "
        f"night{'' if left == 1 else 's'} of PhoneHome backups. A backup fails when the disk is "
        "full, and old ones are only pruned after a new one succeeds.",
    )


def restore_problem(result: str | None, now: float, installed_at: float | None = None) -> Problem | None:
    """The weekly restore test never ran, failed, or is too old.

    A test that has not run yet is only a problem once its timer has been
    installed for longer than one weekly run should take (installed_at is the
    timer file's time); a fresh deploy used to alert at once.
    """
    if result is None:
        if installed_at is not None and now - installed_at <= RESTORE_DAYS * DAY:
            return None
        return Problem("restore-test", "The weekly backup restore test has never run.")
    try:
        data = json.loads(result)
        at = float(data["at"])
    except (ValueError, KeyError, TypeError):
        return Problem("restore-test", "The weekly backup restore test left an unreadable result.")
    if not data.get("ok"):
        bad = [r for r in data.get("results", []) if not r.get("ok")]
        why = "; ".join(f"container {r.get('ct')}: {r.get('detail')}" for r in bad) or "no detail"
        return Problem("restore-test", f"The weekly backup restore test failed. {why}.")
    days = int((now - at) // DAY)
    if days > RESTORE_DAYS:
        return Problem("restore-test", f"The weekly backup restore test last passed {days} days ago.")
    return None


def lingering_media(dry_run: str) -> int:
    """Cached audio the cleaner would delete, from its --dry-run line."""
    m = re.search(r"would delete (\d+) cached item\(s\) and (\d+) unreferenced file\(s\)", dry_run)
    if not m:
        raise ValueError("unexpected phonehome-media-cache-clean output")
    return int(m[1]) + int(m[2])


def db_copies(names: str) -> list[str]:
    """Files named like the family database that are not the database itself."""
    base = Path(DB).name
    live = {base, f"{base}-wal", f"{base}-shm", f"{base}-journal"}
    return [n for n in names.split() if n.startswith(base) and n not in live]


def turn_settings(conf: str) -> dict:
    """Port, realm, quota and static users from turnserver.conf."""
    port = re.search(r"^listening-port=(\d+)", conf, re.M)
    realm = re.search(r"^realm=(\S+)", conf, re.M)
    quota = re.search(r"^user-quota=(\d+)", conf, re.M)
    return {
        "port": int(port[1]) if port else 3478,
        "realm": realm[1] if realm else "",
        "quota": int(quota[1]) if quota else None,
        "users": dict(re.findall(r"^user=([^:\s]+):(\S+)", conf, re.M)),
        "rest_api": bool(re.search(r"^use-auth-secret\b", conf, re.M)),
    }


def turn_login_matches(settings: dict, username: str, password: str) -> bool:
    """Whether coturn accepts this login. A 0x value is the MD5 key of user:realm:password."""
    secret = settings["users"].get(username)
    if secret is None:
        return False
    if secret.lower().startswith("0x"):
        key = hashlib.md5(f"{username}:{settings['realm']}:{password}".encode()).hexdigest()
        return hmac.compare_digest(key, secret[2:].lower())
    return hmac.compare_digest(secret.encode(), password.encode())


def stun_answered(data: bytes, tx: bytes) -> bool:
    """A STUN response (success or error) to the request with this transaction id."""
    return len(data) >= 20 and data[0] & 0xC0 == 0 and data[4:8] == struct.pack("!I", STUN_COOKIE) and data[8:20] == tx


def stun_probe(host: str, port: int, proto: str, timeout: float = 2.0) -> bool:
    """Send a STUN binding request; True when the server answers it."""
    tx = os.urandom(12)
    request = struct.pack("!HHI12s", 0x0001, 0, STUN_COOKIE, tx)
    try:
        if proto == "tcp":
            with socket.create_connection((host, port), timeout=timeout) as s:
                s.sendall(request)
                return stun_answered(s.recv(2048), tx)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(timeout)
            for _ in range(3):  # a lost datagram is not an outage
                s.sendto(request, (host, port))
                try:
                    if stun_answered(s.recvfrom(2048)[0], tx):
                        return True
                except socket.timeout:
                    continue
    except OSError:
        return False
    return False


def crashes(journal: str) -> dict[str, list[int]]:
    """Unexpected stops of the hub and bridge, from `journalctl -o short-unix`, as {service: [times]}."""
    found: dict[str, list[int]] = {}
    last_bridge = ""
    for line in journal.splitlines():
        m = re.match(r"^(\d+)(?:\.\d+)? \S+ \S+?: (.*)$", line)
        if not m:
            continue
        at, text = int(m[1]), m[2]
        if text.startswith("[bridged]"):
            last_bridge = text
            continue
        failed = re.match(r"^([\w-]+)\.service: Failed with result", text)
        if not failed or failed[1] not in SERVICES:
            continue
        if failed[1] == "phonehome-bridge" and DEPENDENCY_EXIT.search(last_bridge):
            continue
        found.setdefault(failed[1], []).append(at)
    return found


def turn_refusals(journal: str) -> list[int]:
    """Times coturn turned a request away for the user quota (STUN error 486)."""
    return [int(m[1]) for m in re.finditer(r"^(\d+)(?:\.\d+)? .*error 486", journal, re.M)]


def full_pools(lvs: str, limit: int = DISK_PCT) -> list[tuple[str, int]]:
    """Thin pools above the limit, from `lvs --noheadings -o vg_name,lv_name,data_percent`."""
    out = []
    for line in lvs.splitlines():
        parts = line.split()
        if len(parts) == 3 and float(parts[2]) >= limit:
            out.append((f"{parts[0]}/{parts[1]}", int(float(parts[2]))))
    return out


# ----------------------------------------------------------------- checks ----


def check_hub(_state: dict) -> list[Problem]:
    try:
        health = json.loads(
            ct(PHONEHOME_CT, "curl", "-fsS", "--max-time", "8", "http://127.0.0.1:8787/api/health")
        )
    except (subprocess.SubprocessError, ValueError):
        return [Problem("hub", "The PhoneHome server is not answering. No calls work.", 10 * MIN)]
    url = health.get("publicBaseUrl")
    if not url:
        return []
    try:
        with urllib.request.urlopen(f"{url}/api/health", timeout=15) as r:
            r.read()
    except OSError:
        # Longer than the ISP's nightly reset.
        text = "PhoneHome cannot be reached at its public address. Phones outside the home are cut off."
        return [Problem("public", text, 20 * MIN)]
    return cert_problem("https", urlsplit(url).hostname, urlsplit(url).port or 443)


def check_bridge(_state: dict) -> list[Problem]:
    text = "The bridge has lost Asterisk. House phones cannot make or take calls."
    try:
        health = json.loads(
            ct(PHONEHOME_CT, "curl", "-fsS", "--max-time", "8", "http://127.0.0.1:8790/health")
        )
    except (subprocess.SubprocessError, ValueError):
        return [Problem("bridge", text, 10 * MIN)]
    return [] if health.get("ari") else [Problem("bridge", text, 10 * MIN)]


def check_supervisor(_state: dict) -> list[Problem]:
    """safe_asterisk starts Asterisk again after a crash.

    Starting FreePBX from a terminal leaves Asterisk up without it.
    """
    try:
        ct(FREEPBX_CT, "pgrep", "-f", "safe_asterisk -U")
    except subprocess.CalledProcessError:
        text = (
            "Nothing will restart Asterisk if it crashes. While no call is up, run "
            "systemctl restart freepbx in the FreePBX container."
        )
        return [Problem("supervisor", text, 10 * MIN)]
    return []


def check_cleartext_sip(_state: dict) -> list[Problem]:
    """UDP 5060 must stay closed to the internet (docs/privacy-security.md)."""
    rules = ct(FREEPBX_CT, "sh", "-c", "nft list ruleset 2>/dev/null; iptables -S 2>/dev/null || true")
    if cleartext_sip_blocked(rules):
        return []
    text = (
        "Unencrypted SIP is open to the internet: the rule that blocks it is gone. "
        "Run phonehome-sip-lanonly.sh in the FreePBX container."
    )
    return [Problem("cleartext-sip", text)]


def check_media_cache(_state: dict) -> list[Problem]:
    """Asterisk's copies of greetings and messages go soon after they play (docs/privacy-security.md).

    Asks the cleaner what it would delete, so both agree on what is PhoneHome's,
    and a missing or broken cleaner fails this check.
    """
    count = lingering_media(ct(FREEPBX_CT, CACHE_CLEANER, "--dry-run", "--older-than", str(MEDIA_CACHE_MIN)))
    if not count:
        return []
    text = (
        f"Asterisk has kept {count} played audio file(s) for over an hour, which can include greetings "
        "and messages. Check phonehome-media-cache-clean.timer in the FreePBX container."
    )
    return [Problem("media-cache", text, 30 * MIN)]


def check_db_copies(_state: dict) -> list[Problem]:
    """Copies made before manual data fixes keep what families have deleted since.

    The message gives a count only: such file names often name people, and
    alerts pass through push services.
    """
    names = ct(
        PHONEHOME_CT, "find", str(Path(DB).parent), "-maxdepth", "1", "-type", "f",
        "-mtime", f"+{DB_COPY_DAYS - 1}", "-printf", "%f\\n",
    )
    copies = db_copies(names)
    if not copies:
        return []
    which = f"{len(copies)} copies of the family database have" if len(copies) > 1 else "A copy of the family database has"
    text = (
        f"{which} sat next to it on the PhoneHome server for over {DB_COPY_DAYS} days. They keep data that "
        "families have deleted since. Delete them; the nightly backups cover recovery."
    )
    return [Problem("db-copies", text)]


def check_rtp(_state: dict) -> list[Problem]:
    live = rtp_range(ct(FREEPBX_CT, "asterisk", "-rx", "rtp show settings"))
    if live == RTP_RANGE:
        return []
    return [
        Problem(
            "rtp",
            f"House phones outside the home have no audio: Asterisk uses UDP {live or 'unknown'}, "
            f"the router forwards {RTP_RANGE}. Run phonehome-set-sip-secret --rtp-range on FreePBX.",
        )
    ]


def check_phones(state: dict) -> list[Problem]:
    """Phones that were online since this watch started and are not now.

    One that was already unplugged then is not news.
    """
    now = registered(ct(FREEPBX_CT, "asterisk", "-rx", "pjsip show contacts"))
    seen = set(state.setdefault("phones", [])) | now
    state["phones"] = sorted(seen)
    return [
        Problem(f"phone:{ext}", f"House phone {ext} has been offline for 30 minutes.", 30 * MIN)
        for ext in sorted(seen - now)
    ]


def check_media_address(_state: dict) -> list[Problem]:
    """The hub syncs a changed public IP by itself within 15 minutes."""
    if not SIP_HOST:
        return []
    answer = run("dig", "+short", "+time=3", "+tries=2", "A", SIP_HOST, "@1.1.1.1")
    public = re.search(r"^\d+(?:\.\d+){3}$", answer, re.M)
    if not public:
        return []
    problems = []
    conf = ct(FREEPBX_CT, "cat", "/etc/asterisk/pjsip.endpoint_custom_post.conf")
    stale = stale_media(conf, public[0])
    if stale:
        text = f"House phones {', '.join(stale)} still use the old public address, so their calls are silent."
        problems.append(Problem("media-address", text, 30 * MIN))
    external = re.search(r"^external-ip=([\d.]+)", TURN_CONF.read_text(), re.M) if TURN_CONF.exists() else None
    if external and external[1] != public[0]:
        text = "The TURN relay still advertises the old public address. Update external-ip and restart coturn."
        problems.append(Problem("turn-address", text, 30 * MIN))
    return problems


def cert_problem(name: str, host: str, port: int, connect_to: str | None = None) -> list[Problem]:
    try:
        with socket.create_connection((connect_to or host, port), timeout=10) as raw:
            with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as tls:
                expires = ssl.cert_time_to_seconds(tls.getpeercert()["notAfter"])
    except ssl.SSLCertVerificationError as e:
        return [Problem(f"cert:{name}", f"The {name} certificate is not valid: {e.verify_message}.")]
    except OSError:
        return []  # Unreachable is another check's problem.
    days = int((expires - time.time()) // DAY)
    if days >= CERT_DAYS:
        return []
    return [Problem(f"cert:{name}", f"The {name} certificate expires in {days} days and has not renewed.")]


def hub_environment() -> dict[str, str]:
    """The running hub's environment. It holds secrets: never print it."""
    raw = ct(
        PHONEHOME_CT,
        "sh",
        "-c",
        'pid=$(systemctl show -p MainPID --value kids-landline); [ "${pid:-0}" -gt 0 ] && cat /proc/$pid/environ || true',
    )
    return dict(item.split("=", 1) for item in raw.split("\0") if "=" in item)


def check_turn(_state: dict) -> list[Problem]:
    """Phones outside the home, such as on cellular, connect calls through coturn."""
    if not TURN_CONF.exists():
        return []
    settings = turn_settings(TURN_CONF.read_text())
    down = [proto.upper() for proto in ("udp", "tcp") if not stun_probe("127.0.0.1", settings["port"], proto)]
    if down:
        text = (
            f"The TURN relay (coturn) does not answer over {' or '.join(down)}. "
            "Phones outside the home, such as on cellular, cannot connect calls."
        )
        return [Problem("turn", text, 10 * MIN)]
    env = hub_environment()
    user, password = env.get("TURN_USERNAME", ""), env.get("TURN_CREDENTIAL", "")
    if settings["rest_api"] or not (env.get("TURN_URLS") and user and password):
        return []
    if turn_login_matches(settings, user, password):
        return []
    text = (
        "The PhoneHome server's TURN login does not match coturn's (/etc/turnserver.conf). "
        "Phones outside the home cannot connect calls."
    )
    return [Problem("turn-login", text, 10 * MIN)]


def check_sip_cert(_state: dict) -> list[Problem]:
    return cert_problem("house phone (SIP)", SIP_HOST, 5061, "127.0.0.1") if SIP_HOST else []


def check_disks(_state: dict) -> list[Problem]:
    problems = []
    used = shutil.disk_usage("/")
    pct = round(100 * (1 - used.free / used.total))
    if pct >= DISK_PCT:
        problems.append(Problem("disk:host", f"The Proxmox host's system disk is {pct}% full."))
    for pool, pct in full_pools(
        run("lvs", "--noheadings", "-S", "lv_attr=~^t", "-o", "vg_name,lv_name,data_percent")
    ):
        text = f"Storage pool {pool} is {pct}% full. At 100% every container on it stops."
        problems.append(Problem(f"pool:{pool}", text))
    for ctid in (PHONEHOME_CT, FREEPBX_CT):
        pct = int(re.search(r"(\d+)%", ct(ctid, "df", "--output=pcent", "/"))[1])
        if pct >= DISK_PCT:
            problems.append(Problem(f"disk:{ctid}", f"Container {ctid}'s disk is {pct}% full."))
    return problems


def check_backups(_state: dict) -> list[Problem]:
    problems = []
    for ctid in (PHONEHOME_CT, FREEPBX_CT):
        log = Path(f"/var/log/vzdump/lxc-{ctid}.log")
        fresh = log.exists() and time.time() - log.stat().st_mtime < BACKUP_DAYS * DAY
        if not (fresh and backup_ok(log.read_text(errors="replace"), ctid)):
            text = f"Container {ctid} has no successful backup from the last {BACKUP_DAYS} days."
            problems.append(Problem(f"backup:{ctid}", text))
    return problems


def check_backup_space(_state: dict) -> list[Problem]:
    nightly, folder = 0, ""
    for ctid in (PHONEHOME_CT, FREEPBX_CT):
        log = Path(f"/var/log/vzdump/lxc-{ctid}.log")
        info = archive_info(log.read_text(errors="replace")) if log.exists() else None
        if info:
            folder, nightly = os.path.dirname(info[0]), nightly + info[1]
    if not folder or not os.path.isdir(folder):
        return []
    problem = backup_space_problem(shutil.disk_usage(folder).free, nightly)
    return [problem] if problem else []


def check_restore_test(_state: dict) -> list[Problem]:
    result = RESTORE_STATE.read_text() if RESTORE_STATE.exists() else None
    installed_at = RESTORE_TIMER.stat().st_mtime if RESTORE_TIMER.exists() else None
    problem = restore_problem(result, time.time(), installed_at)
    return [problem] if problem else []


CHECKS = (
    check_hub,
    check_bridge,
    check_supervisor,
    check_cleartext_sip,
    check_media_cache,
    check_turn,
    check_db_copies,
    check_rtp,
    check_phones,
    check_media_address,
    check_sip_cert,
    check_disks,
    check_backups,
    check_backup_space,
    check_restore_test,
)


def asterisk_restarts(state: dict, now: float) -> list[tuple[str, str]]:
    out = ct(FREEPBX_CT, "asterisk", "-rx", "core show uptime seconds")
    up = re.search(r"System uptime: (\d+)", out)
    if not up:
        return []
    events = []
    started = int(now) - int(up[1])
    last = state.get("asterisk_started")
    # Allow for rounding and clock steps.
    if last is not None and started - last > 2 * MIN:
        at = time.strftime("%H:%M", time.localtime(started))
        events.append((f"asterisk:{started}", f"Asterisk restarted at {at}. Any house phone call then was cut off."))
    state["asterisk_started"] = started
    return events


def silent_call_events(state: dict, now: float) -> list[tuple[str, str]]:
    # Overlap the last run: a call is judged only once it has ended.
    since = int(state.get("last_run", now - 10 * MIN)) - 2 * 3600
    journal = ct(
        PHONEHOME_CT, "journalctl", "-u", "phonehome-bridge", "--since", f"@{since}", "--no-pager", "-o", "cat"
    )
    known = state.get("events", {})
    events = []
    for call, side in silent_calls(journal).items():
        if f"silent:{call}" in known:
            continue
        exts = ct(
            PHONEHOME_CT, "sqlite3", "-readonly", DB,
            "SELECT group_concat(a.sip_extension, ' and ') FROM call_logs c JOIN ata_devices a "
            f"ON a.line_id IN (c.from_line_id, c.to_line_id) WHERE c.id='{call}'",
        ).strip()
        text = f"A call with house phone {exts or '(unknown)'} had no audio from the {side}."
        events.append((f"silent:{call}", text))
    return events


def crash_events(state: dict, now: float) -> list[tuple[str, str]]:
    """A crash and restart takes seconds, so the health checks never see it."""
    since = int(state.get("last_run", now - 10 * MIN)) - MIN
    journal = ct(
        PHONEHOME_CT, "journalctl", "-u", "kids-landline", "-u", "phonehome-bridge",
        "--since", f"@{since}", "--no-pager", "-o", "short-unix",
    )
    known = state.get("events", {})
    events = []
    for service, times in crashes(journal).items():
        key = f"crash:{service}:{times[0]}"
        if key in known:
            continue
        name, effect = SERVICES[service]
        count = f" ({len(times)} times)" if len(times) > 1 else ""
        at = time.strftime("%H:%M", time.localtime(times[0]))
        events.append((key, f"{name} crashed at {at} and was restarted{count}. {effect}"))
    return events


def turn_quota_events(state: dict, now: float) -> list[tuple[str, str]]:
    if not TURN_CONF.exists():
        return []
    since = int(state.get("last_run", now - 10 * MIN)) - MIN
    times = turn_refusals(run("journalctl", "-u", "coturn", "--since", f"@{since}", "--no-pager", "-o", "short-unix"))
    if not times or f"turn-quota:{times[0]}" in state.get("events", {}):
        return []
    quota = turn_settings(TURN_CONF.read_text())["quota"]
    at = time.strftime("%H:%M", time.localtime(times[0]))
    text = (
        f"The TURN relay turned away {len(times)} request(s) at {at}: the shared TURN login already had "
        f"{quota or 'its limit of'} relays open (user-quota in /etc/turnserver.conf). "
        "Calls from outside the home can fail while that lasts."
    )
    return [(f"turn-quota:{times[0]}", text)]


EVENT_SOURCES = (asterisk_restarts, silent_call_events, crash_events, turn_quota_events)


def new_events(state: dict, now: float) -> list[tuple[str, str]]:
    """Things that happened since the last run, as (id, message)."""
    events = []
    for source in EVENT_SOURCES:
        try:
            events += source(state, now)
        except Exception as e:  # One unreadable source must not hide the others.
            print(f"could not read {source.__name__}: {type(e).__name__}", file=sys.stderr)
    return events


# --------------------------------------------------------------- alerting ----


def decide(state: dict, problems: list[Problem], now: float) -> list[tuple[str, str]]:
    """Messages due now, as (key, text). mark_sent() records the ones that went out."""
    open_ = state.setdefault("open", {})
    due = []
    for p in problems:
        entry = open_.setdefault(p.key, {"since": now, "sent": None})
        entry["text"] = p.text
        if entry["sent"] is None:
            if now - entry["since"] >= p.grace:
                due.append((p.key, p.text))
        elif now - entry["sent"] >= REMIND:
            due.append((p.key, f"Still not fixed: {p.text}"))
    current = {p.key for p in problems}
    for key in [k for k in open_ if k not in current]:
        if open_[key]["sent"] is None:
            del open_[key]
        else:
            due.append((key, f"Fixed: {open_[key]['text']}"))
    return due


def mark_sent(state: dict, key: str, problems: list[Problem], now: float) -> None:
    if any(p.key == key for p in problems):
        state["open"][key]["sent"] = now
    else:
        state["open"].pop(key, None)


def send(message: str) -> bool:
    print(f"ALERT {message}")
    if not WEBHOOK:
        return True
    body = json.dumps({"title": "PhoneHome", "message": message}).encode()
    req = urllib.request.Request(WEBHOOK, body, {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15):
            return True
    except OSError as e:
        # The URL is a secret: never print it.
        print(f"could not deliver that alert, will retry: {type(e).__name__}", file=sys.stderr)
        return False


def main() -> int:
    if not PHONEHOME_CT or not FREEPBX_CT:
        print("PHONEHOME_CT and FREEPBX_CT are required", file=sys.stderr)
        return 2
    dry = "--dry-run" in sys.argv[1:]
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    now = time.time()
    problems: list[Problem] = []
    for check in CHECKS:
        name = check.__name__.removeprefix("check_")
        try:
            found = check(state)
        except Exception as e:  # One broken check must not hide the others.
            text = f"The {name} check itself is failing ({type(e).__name__})."
            found = [Problem(f"check:{name}", text, 30 * MIN)]
        problems += found
        if dry:
            print(f"{name:14} " + ("; ".join(p.text for p in found) or "ok"))
    try:
        events = new_events(state, now)
    except Exception as e:
        events = []
        print(f"could not read new events: {type(e).__name__}", file=sys.stderr)
    if dry:
        print(f"{'events':14} " + ("; ".join(text for _, text in events) or "none"))
        return 1 if problems else 0

    known = state.setdefault("events", {})
    for key, text in events:
        if send(text):
            known[key] = now
    state["events"] = {k: t for k, t in known.items() if now - t < 7 * DAY}
    for key, text in decide(state, problems, now):
        if send(text):
            mark_sent(state, key, problems, now)
    state["last_run"] = now
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)
    return 0


if __name__ == "__main__":
    sys.exit(main())
