#!/usr/bin/env python3
"""Unit tests for phonehome-watch (no Proxmox required)."""

from __future__ import annotations

import importlib.util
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


if __name__ == "__main__":
    unittest.main()
