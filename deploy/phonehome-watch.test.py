#!/usr/bin/env python3
"""Unit tests for phonehome-watch (no Proxmox required)."""

from __future__ import annotations

import contextlib
import importlib.util
import io
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("phonehome_watch", ROOT / "phonehome-watch.py")
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)
MIN = 60


def soft(call: str, label: str, sent: int, heard: int, app: int = 251) -> str:
    return (
        f"[bridged] RTP summary {label} call={call} sustained=no deltaWebToFxs=250 deltaFxsToWeb=0 "
        f"webrtcIn={app} sipOut={sent} fxsIn={heard} webrtcOut={heard} webActive=65 fxsActive=0"
    )


def house(call: str, label: str, caller: int, callee: int, sent: int = 300) -> str:
    return (
        f"[bridged] ATA↔ATA RTP summary {label} call={call} sustained=no callerRx={caller}(+0) "
        f"callerTx={sent}(+250) calleeRx={callee}(+0) calleeTx={sent}(+250) callerLoss=0/0"
    )


class SilentCallsTest(unittest.TestCase):
    """Log lines copied from real calls, Oct-Dec 2026."""

    def test_softphone_call_the_house_phone_never_answered_with_audio(self) -> None:
        log = "\n".join([soft("call_a", "5s", 248, 0), soft("call_a", "pre-hangup", 839, 0)])
        self.assertEqual(MOD.silent_calls(log), {"call_a": "house phone"})

    def test_call_whose_app_never_connected(self) -> None:
        # Oct 6: only the spoken caller name (65 packets) reached the handset.
        log = "\n".join([soft("call_h", "5s", 65, 250, app=0), soft("call_h", "pre-hangup", 65, 342, app=0)])
        self.assertEqual(MOD.silent_calls(log), {"call_h": "app"})
        muted_late = "\n".join([soft("call_i", "5s", 250, 250, app=9), soft("call_i", "pre-hangup", 260, 700, app=9)])
        self.assertEqual(MOD.silent_calls(muted_late), {})

    def test_normal_call_and_one_whose_audio_started_late(self) -> None:
        log = "\n".join(
            [
                soft("call_b", "5s", 250, 252),
                soft("call_b", "pre-hangup", 900, 890),
                soft("call_c", "5s", 250, 0),
                soft("call_c", "pre-hangup", 900, 610),
            ]
        )
        self.assertEqual(MOD.silent_calls(log), {})

    def test_house_to_house_call_with_one_dead_leg(self) -> None:
        log = "\n".join([house("call_d", "5s", 1223, 0), house("call_d", "final", 228, 0)])
        self.assertEqual(MOD.silent_calls(log), {"call_d": "house phone"})

    def test_a_leg_that_hung_up_first_reports_zero_at_the_end_and_is_fine(self) -> None:
        log = "\n".join([house("call_e", "5s", 1078, 311), house("call_e", "final", 0, 8493)])
        self.assertEqual(MOD.silent_calls(log), {})

    def test_calls_still_up_or_too_short_to_judge(self) -> None:
        log = "\n".join([soft("call_f", "5s", 500, 0), house("call_g", "final", 0, 0, sent=69)])
        self.assertEqual(MOD.silent_calls(log), {})


class ParsingTest(unittest.TestCase):
    def test_rtp_range(self) -> None:
        self.assertEqual(
            MOD.rtp_range("  Port start:      10000\n  Port end:        20000\n"), "10000-20000"
        )
        self.assertIsNone(MOD.rtp_range("Unable to connect to remote asterisk"))

    def test_registered_needs_an_answering_contact(self) -> None:
        contacts = (
            "  Contact:  2002/sip:2002@192.0.2.1:38556;transport=TLS;x- e36b8f0107 Avail        53.858\n"
            "  Contact:  2003/sip:2003@192.0.2.1:38546;transport=TLS;x- 448ac2f387 Unavail         nan\n"
        )
        self.assertEqual(MOD.registered(contacts), {"2002"})

    def test_cleartext_sip_blocked(self) -> None:
        nft = (
            "table inet phonehome_sip {\n\tchain input {\n\t\ttype filter hook input priority filter - 10; policy accept;\n"
            "\t\tudp dport 5060 ip saddr != { 10.0.0.0/8, 127.0.0.0/8 } counter packets 12 bytes 900 drop\n\t}\n}\n"
        )
        old = "-A INPUT -p udp -m udp --dport 5060 -j PHONEHOME_SIP_LAN\n-A PHONEHOME_SIP_LAN -j DROP\n"
        # What was left after a FreePBX restart on Dec 14.
        wiped = "-P INPUT ACCEPT\n-A INPUT -j fail2ban-SIP\n-A INPUT -j fail2ban-recidive\n"
        self.assertTrue(MOD.cleartext_sip_blocked(nft))
        self.assertTrue(MOD.cleartext_sip_blocked(old))
        self.assertFalse(MOD.cleartext_sip_blocked(wiped))
        self.assertFalse(MOD.cleartext_sip_blocked(""))

    def test_stale_media_looks_at_every_remote_block_and_no_home_block(self) -> None:
        conf = "\n".join(
            f"; PhoneHome ATA {ext} ({mode})\n[{ext}](+)\nmedia_encryption=sdes\nmedia_address={ip}\nrtp_keepalive=15\n"
            for ext, mode, ip in (
                ("2001", "home", "192.168.2.105"),
                ("2002", "remote", "203.0.113.7"),
                ("2003", "remote", "203.0.113.70"),
                ("2004", "remote", "198.51.100.9"),
            )
        )
        self.assertEqual(MOD.stale_media(conf, "203.0.113.7"), ["2003", "2004"])
        self.assertEqual(MOD.stale_media(conf, "192.0.2.1"), ["2002", "2003", "2004"])

    def test_backup_ok(self) -> None:
        good = "INFO: Starting Backup of VM 122 (lxc)\nINFO: Finished Backup of VM 122 (00:00:25)\n"
        self.assertTrue(MOD.backup_ok(good, "122"))
        self.assertFalse(MOD.backup_ok(good, "121"))
        self.assertFalse(MOD.backup_ok("ERROR: Backup of VM 122 failed - no space left\n", "122"))

    def test_full_pools(self) -> None:
        lvs = "  pve   data    69.66\n  wd-vg wd-thin 91.04\n"
        self.assertEqual(MOD.full_pools(lvs), [("wd-vg/wd-thin", 91)])


class DecideTest(unittest.TestCase):
    def run_at(self, state: dict, now: float, *problems) -> list[str]:
        due = MOD.decide(state, list(problems), now)
        for key, _ in due:
            MOD.mark_sent(state, key, list(problems), now)
        return [text for _, text in due]

    def test_alerts_once_after_the_grace_period_then_says_fixed(self) -> None:
        p, state = MOD.Problem("phone:2002", "House phone 2002 is offline.", 30 * MIN), {}
        self.assertEqual(self.run_at(state, 0, p), [])
        self.assertEqual(self.run_at(state, 29 * MIN, p), [])
        self.assertEqual(self.run_at(state, 30 * MIN, p), ["House phone 2002 is offline."])
        self.assertEqual(self.run_at(state, 35 * MIN, p), [])
        self.assertEqual(self.run_at(state, 40 * MIN), ["Fixed: House phone 2002 is offline."])
        self.assertEqual(self.run_at(state, 45 * MIN), [])

    def test_the_nightly_internet_reset_stays_quiet(self) -> None:
        p, state = MOD.Problem("public", "Unreachable.", 20 * MIN), {}
        sent = [self.run_at(state, t * MIN, p) for t in (0, 5)] + [self.run_at(state, 10 * MIN)]
        self.assertEqual(sent, [[], [], []])
        # The next night starts a new grace period.
        self.assertEqual(self.run_at(state, 24 * 60 * MIN, p), [])

    def test_no_grace_alerts_at_once_and_reminds_daily(self) -> None:
        p, state = MOD.Problem("rtp", "No audio."), {}
        self.assertEqual(self.run_at(state, 0, p), ["No audio."])
        self.assertEqual(self.run_at(state, MOD.REMIND - 1, p), [])
        self.assertEqual(self.run_at(state, MOD.REMIND, p), ["Still not fixed: No audio."])

    def test_an_undelivered_alert_is_tried_again(self) -> None:
        p, state = MOD.Problem("rtp", "No audio."), {}
        self.assertEqual(MOD.decide(state, [p], 0), [("rtp", "No audio.")])
        self.assertEqual(MOD.decide(state, [p], 300), [("rtp", "No audio.")])

    def test_an_undelivered_fixed_message_is_tried_again(self) -> None:
        p, state = MOD.Problem("rtp", "No audio."), {}
        self.run_at(state, 0, p)
        self.assertEqual(MOD.decide(state, [], 300), [("rtp", "Fixed: No audio.")])
        self.assertEqual(self.run_at(state, 600), ["Fixed: No audio."])
        self.assertEqual(self.run_at(state, 900), [])


class PhonesTest(unittest.TestCase):
    def test_a_phone_unplugged_before_the_watch_started_is_not_reported(self) -> None:
        online = "Contact:  2002/sip:x@192.0.2.1 aa Avail 5\nContact:  2003/sip:x@192.0.2.1 bb Avail 5\n"
        state: dict = {}
        MOD.ct = lambda *_: online
        self.assertEqual(MOD.check_phones(state), [])
        MOD.ct = lambda *_: online.splitlines()[0]
        self.assertEqual([p.key for p in MOD.check_phones(state)], ["phone:2003"])


class SupervisorTest(unittest.TestCase):
    def test_reports_asterisk_running_without_safe_asterisk(self) -> None:
        MOD.ct = lambda *_: "165867\n"
        self.assertEqual(MOD.check_supervisor({}), [])

        def none_found(*_):
            raise MOD.subprocess.CalledProcessError(1, "pgrep")

        MOD.ct = none_found
        self.assertEqual([p.key for p in MOD.check_supervisor({})], ["supervisor"])


class MediaCacheTest(unittest.TestCase):
    def test_lingering_media_reads_the_cleaners_dry_run(self) -> None:
        self.assertEqual(MOD.lingering_media("would delete 2 cached item(s) and 1 unreferenced file(s)\n"), 3)
        self.assertEqual(MOD.lingering_media("would delete 0 cached item(s) and 0 unreferenced file(s)\n"), 0)
        with self.assertRaises(ValueError):
            MOD.lingering_media("phonehome-media-cache-clean: Asterisk did not answer")

    def test_alerts_only_when_played_audio_lingers(self) -> None:
        MOD.ct = lambda *_: "would delete 0 cached item(s) and 0 unreferenced file(s)\n"
        self.assertEqual(MOD.check_media_cache({}), [])
        MOD.ct = lambda *_: "would delete 2 cached item(s) and 0 unreferenced file(s)\n"
        problems = MOD.check_media_cache({})
        self.assertEqual([p.key for p in problems], ["media-cache"])
        self.assertIn("kept 2 played audio", problems[0].text)


class TurnTest(unittest.TestCase):
    CONF = (
        "listening-port=3479\nrealm=kids-landline.local\nuser-quota=12\nlt-cred-mech\n"
        "user=kidslandline:s3cret-pass\nuser=other:0x{key}\n"
    )

    def settings(self) -> dict:
        key = MOD.hashlib.md5(b"other:kids-landline.local:hashed-pass").hexdigest()
        return MOD.turn_settings(self.CONF.format(key=key))

    def test_reads_port_realm_quota_and_users(self) -> None:
        s = self.settings()
        self.assertEqual((s["port"], s["realm"], s["quota"], s["rest_api"]), (3479, "kids-landline.local", 12, False))
        self.assertEqual(sorted(s["users"]), ["kidslandline", "other"])
        self.assertEqual(MOD.turn_settings("lt-cred-mech\n")["port"], 3478)

    def test_login_matches_plain_and_hashed_users(self) -> None:
        s = self.settings()
        self.assertTrue(MOD.turn_login_matches(s, "kidslandline", "s3cret-pass"))
        self.assertFalse(MOD.turn_login_matches(s, "kidslandline", "old-pass"))
        self.assertTrue(MOD.turn_login_matches(s, "other", "hashed-pass"))
        self.assertFalse(MOD.turn_login_matches(s, "other", "wrong"))
        self.assertFalse(MOD.turn_login_matches(s, "nobody", "s3cret-pass"))


class StunProbeTest(unittest.TestCase):
    """Against small local servers: one answers like coturn, one stays silent."""

    def serve_udp(self, answer: bool, same_tx: bool = True) -> int:
        sock = MOD.socket.socket(MOD.socket.AF_INET, MOD.socket.SOCK_DGRAM)
        sock.bind(("127.0.0.1", 0))
        sock.settimeout(5)
        self.addCleanup(sock.close)

        def loop() -> None:
            try:
                while True:
                    data, addr = sock.recvfrom(2048)
                    if answer:
                        tx = data[8:20] if same_tx else bytes(12)
                        sock.sendto(MOD.struct.pack("!HHI12s", 0x0101, 0, MOD.STUN_COOKIE, tx), addr)
            except OSError:
                pass

        threading.Thread(target=loop, daemon=True).start()
        return sock.getsockname()[1]

    def serve_tcp(self) -> int:
        server = MOD.socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)

        def accept() -> None:
            try:
                conn, _ = server.accept()
                with conn:
                    data = conn.recv(2048)
                    conn.sendall(MOD.struct.pack("!HHI12s", 0x0101, 0, MOD.STUN_COOKIE, data[8:20]))
            except OSError:
                pass

        threading.Thread(target=accept, daemon=True).start()
        return server.getsockname()[1]

    def test_a_server_that_answers(self) -> None:
        self.assertTrue(MOD.stun_probe("127.0.0.1", self.serve_udp(True), "udp", 0.5))
        self.assertTrue(MOD.stun_probe("127.0.0.1", self.serve_tcp(), "tcp", 0.5))

    def test_silence_a_stranger_or_a_closed_port_is_down(self) -> None:
        self.assertFalse(MOD.stun_probe("127.0.0.1", self.serve_udp(False), "udp", 0.2))
        self.assertFalse(MOD.stun_probe("127.0.0.1", self.serve_udp(True, same_tx=False), "udp", 0.2))
        closed = MOD.socket.create_server(("127.0.0.1", 0))
        port = closed.getsockname()[1]
        closed.close()
        self.assertFalse(MOD.stun_probe("127.0.0.1", port, "tcp", 0.5))


class CheckTurnTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        conf = Path(tmp.name) / "turnserver.conf"
        conf.write_text("realm=r\nuser=kidslandline:right\n")
        saved = (MOD.TURN_CONF, MOD.stun_probe, MOD.hub_environment)
        self.addCleanup(lambda: setattr_all(saved))
        MOD.TURN_CONF = conf
        MOD.stun_probe = lambda *_: True
        self.env = {"TURN_URLS": "turn:example:3478", "TURN_USERNAME": "kidslandline", "TURN_CREDENTIAL": "right"}
        MOD.hub_environment = lambda: self.env

    def test_healthy(self) -> None:
        self.assertEqual(MOD.check_turn({}), [])

    def test_not_answering(self) -> None:
        MOD.stun_probe = lambda _host, _port, proto: proto == "udp"
        problems = MOD.check_turn({})
        self.assertEqual([p.key for p in problems], ["turn"])
        self.assertIn("over TCP", problems[0].text)

    def test_a_password_the_relay_does_not_know(self) -> None:
        self.env["TURN_CREDENTIAL"] = "rotated-on-one-side-only"
        self.assertEqual([p.key for p in MOD.check_turn({})], ["turn-login"])

    def test_no_turn_on_this_host_or_on_the_server(self) -> None:
        self.env.pop("TURN_URLS")
        self.assertEqual(MOD.check_turn({}), [])
        MOD.TURN_CONF = Path("/nonexistent/turnserver.conf")
        self.assertEqual(MOD.check_turn({}), [])


def setattr_all(saved) -> None:
    MOD.TURN_CONF, MOD.stun_probe, MOD.hub_environment = saved


# journalctl -o short-unix lines copied from CT 122 (Dec 14 2026 Asterisk restart).
RESTART_WHILE_ASTERISK_DOWN = """\
1797271167.902805 kids-landline node[942]: [bridged] PhoneHome http://127.0.0.1:8787  ARI http://10.0.5.105:8088 app=phonehome
1797271167.915975 kids-landline node[942]: [bridged] fatal Error: connect ECONNREFUSED 10.0.5.105:8088
1797271167.915975 kids-landline node[942]:     at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1638:16) {
1797271167.915975 kids-landline node[942]:   code: 'ECONNREFUSED',
1797271167.930000 kids-landline systemd[1]: phonehome-bridge.service: Main process exited, code=exited, status=1/FAILURE
1797271167.930001 kids-landline systemd[1]: phonehome-bridge.service: Failed with result 'exit-code'.
1797271171.100000 kids-landline node[960]: [bridged] Asterisk did not come back: connection closed. Exiting so the service manager starts a fresh bridge.
1797271171.200000 kids-landline systemd[1]: phonehome-bridge.service: Failed with result 'exit-code'.
"""


class CrashTest(unittest.TestCase):
    def test_exits_while_asterisk_is_down_are_not_crashes(self) -> None:
        self.assertEqual(MOD.crashes(RESTART_WHILE_ASTERISK_DOWN), {})

    def test_real_crashes_of_both_services(self) -> None:
        journal = RESTART_WHILE_ASTERISK_DOWN + (
            "1797300000.1 kids-landline node[990]: [bridged] softphone→ATA media up call=call_x\n"
            "1797300001.2 kids-landline systemd[1]: phonehome-bridge.service: Main process exited, code=dumped, status=11/SEGV\n"
            "1797300001.3 kids-landline systemd[1]: phonehome-bridge.service: Failed with result 'core-dump'.\n"
            "1797300050.4 kids-landline node[991]: TypeError: Cannot read properties of undefined\n"
            "1797300050.5 kids-landline systemd[1]: kids-landline.service: Failed with result 'exit-code'.\n"
            "1797300060.6 kids-landline systemd[1]: kids-landline.service: Failed with result 'exit-code'.\n"
            "1797300070.7 kids-landline systemd[1]: cron.service: Failed with result 'exit-code'.\n"
        )
        self.assertEqual(
            MOD.crashes(journal),
            {"phonehome-bridge": [1797300001], "kids-landline": [1797300050, 1797300060]},
        )

    def test_a_deploy_restart_is_not_a_crash(self) -> None:
        journal = (
            "1797300000.1 kids-landline systemd[1]: Stopping kids-landline.service - PhoneHome...\n"
            "1797300000.2 kids-landline systemd[1]: kids-landline.service: Deactivated successfully.\n"
            "1797300000.3 kids-landline systemd[1]: Started kids-landline.service - PhoneHome.\n"
        )
        self.assertEqual(MOD.crashes(journal), {})

    def test_crash_events_say_what_happened_once(self) -> None:
        saved = MOD.ct
        self.addCleanup(lambda: setattr(MOD, "ct", saved))
        MOD.ct = lambda *_: (
            "1797300050.5 kids-landline systemd[1]: kids-landline.service: Failed with result 'exit-code'.\n"
            "1797300060.6 kids-landline systemd[1]: kids-landline.service: Failed with result 'exit-code'.\n"
        )
        events = MOD.crash_events({"last_run": 1797300000}, 1797300300)
        self.assertEqual(len(events), 1)
        self.assertRegex(events[0][1], r"^The PhoneHome server crashed at \d\d:\d\d and was restarted \(2 times\)\.")
        state = {"last_run": 1797300000, "events": {events[0][0]: 1797300300}}
        self.assertEqual(MOD.crash_events(state, 1797300600), [])


class EventSourcesTest(unittest.TestCase):
    def test_one_unreadable_source_does_not_hide_the_others(self) -> None:
        saved = MOD.EVENT_SOURCES
        self.addCleanup(lambda: setattr(MOD, "EVENT_SOURCES", saved))

        def broken(_state, _now):
            raise MOD.subprocess.CalledProcessError(1, "journalctl")

        MOD.EVENT_SOURCES = (broken, lambda _s, _n: [("k", "text")])
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(MOD.new_events({}, 0), [("k", "text")])

    def test_turn_quota_refusals(self) -> None:
        journal = (
            "1797250000.1 pve turnserver[1303]: 1: : session 1: realm <r> user <u>: incoming packet ALLOCATE processed, error 486: Allocation Quota Reached\n"
            "1797250002.2 pve turnserver[1303]: 3: : session 2: realm <r> user <u>: incoming packet message processed, error 401: Unauthorized\n"
            "1797250003.3 pve turnserver[1303]: 4: : session 3: realm <r> user <u>: incoming packet ALLOCATE processed, error 486: Allocation Quota Reached\n"
        )
        self.assertEqual(MOD.turn_refusals(journal), [1797250000, 1797250003])


class DbCopiesTest(unittest.TestCase):
    def test_only_copies_count_never_the_live_database(self) -> None:
        names = (
            "kids-landline.db\nkids-landline.db-wal\nkids-landline.db-shm\nkids-landline.db-journal\n"
            "kids-landline.db.bak-delmom-20260925014136\nkids-landline.db.predeploy-20261208\n"
            "bridge.env.bak-20261214\nhost-license.json\n"
        )
        self.assertEqual(
            MOD.db_copies(names),
            ["kids-landline.db.bak-delmom-20260925014136", "kids-landline.db.predeploy-20261208"],
        )

    def test_alert_counts_copies_without_naming_anyone(self) -> None:
        saved = MOD.ct
        self.addCleanup(lambda: setattr(MOD, "ct", saved))
        MOD.ct = lambda *_: "kids-landline.db\n"
        self.assertEqual(MOD.check_db_copies({}), [])
        MOD.ct = lambda *_: "kids-landline.db.bak-tyler-cleanup-20260830063618\nkids-landline.db.bak-delmom-x\n"
        problems = MOD.check_db_copies({})
        self.assertEqual([p.key for p in problems], ["db-copies"])
        self.assertTrue(problems[0].text.startswith("2 copies of the family database"))
        self.assertNotRegex(problems[0].text, "tyler|delmom|bak-")
        MOD.ct = lambda *_: "kids-landline.db.predeploy-20261208\n"
        self.assertTrue(MOD.check_db_copies({})[0].text.startswith("A copy of the family database has sat"))


class BackupSpaceTest(unittest.TestCase):
    LOG = (
        "2026-12-22 01:30:05 INFO: creating vzdump archive "
        "'/mnt/disk/backups/dump/vzdump-lxc-121-2026_12_22-01_30_04.tar.zst'\n"
        "2026-12-22 01:31:09 INFO: archive file size: 4.84GB\n"
        "2026-12-22 01:31:10 INFO: Finished Backup of VM 121 (00:01:06)\n"
    )

    def test_archive_path_and_size_come_from_the_vzdump_log(self) -> None:
        path, size = MOD.archive_info(self.LOG)
        self.assertEqual(path, "/mnt/disk/backups/dump/vzdump-lxc-121-2026_12_22-01_30_04.tar.zst")
        self.assertEqual(size, int(4.84 * 1024 ** 3))
        self.assertEqual(MOD.archive_info("archive file size: 812MB\ncreating vzdump archive '/a/b.tar.zst'")[1], 812 * 1024 ** 2)
        self.assertIsNone(MOD.archive_info("INFO: starting new backup job"))

    def test_alerts_only_when_fewer_than_three_nights_fit(self) -> None:
        gb = 1024 ** 3
        self.assertIsNone(MOD.backup_space_problem(74 * gb, 6 * gb))
        self.assertIsNone(MOD.backup_space_problem(18 * gb, 6 * gb))
        problem = MOD.backup_space_problem(13 * gb, 6 * gb)
        self.assertEqual(problem.key, "backup-space")
        self.assertIn("room for about 2 more nights", problem.text)
        self.assertIn("about 1 more night of", MOD.backup_space_problem(7 * gb, 6 * gb).text)
        self.assertIsNone(MOD.backup_space_problem(1 * gb, 0))


class RestoreTestTest(unittest.TestCase):
    NOW = 1_800_000_000.0

    def result(self, ok: bool, days_ago: float, detail: str = "missing /etc/freepbx.conf") -> str:
        import json
        rows = [{"ct": "122", "ok": True, "detail": "databases intact"}, {"ct": "121", "ok": ok, "detail": detail}]
        return json.dumps({"at": self.NOW - days_ago * 86400, "ok": ok, "results": rows})

    def test_a_recent_pass_is_quiet(self) -> None:
        self.assertIsNone(MOD.restore_problem(self.result(True, 6.9), self.NOW))

    def test_never_ran_failed_stale_and_unreadable_alert(self) -> None:
        self.assertIn("never run", MOD.restore_problem(None, self.NOW).text)
        failed = MOD.restore_problem(self.result(False, 1), self.NOW)
        self.assertEqual(failed.text, "The weekly backup restore test failed. container 121: missing /etc/freepbx.conf.")
        self.assertIn("last passed 9 days ago", MOD.restore_problem(self.result(True, 9.2), self.NOW).text)
        self.assertIn("unreadable", MOD.restore_problem("{", self.NOW).text)

    def test_a_new_install_waits_for_the_first_weekly_run(self) -> None:
        self.assertIsNone(MOD.restore_problem(None, self.NOW, installed_at=self.NOW - 3600))
        self.assertIsNone(MOD.restore_problem(None, self.NOW, installed_at=self.NOW - 8 * 86400))
        late = MOD.restore_problem(None, self.NOW, installed_at=self.NOW - 8.5 * 86400)
        self.assertIn("never run", late.text)
        # A failed run still alerts at once, however new the install.
        self.assertIn("failed", MOD.restore_problem(self.result(False, 0.1), self.NOW, installed_at=self.NOW - 3600).text)


if __name__ == "__main__":
    unittest.main()
