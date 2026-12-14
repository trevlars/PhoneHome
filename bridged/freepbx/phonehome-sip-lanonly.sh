#!/bin/bash
# PhoneHome — cleartext SIP (UDP 5060) is LAN-only on the FreePBX CT.
#
# Install: /usr/local/sbin/phonehome-sip-lanonly.sh (run by
# phonehome-sip-lanonly.service at boot; deploy/proxmox-rsync.sh installs both).
#
# WHY: the eero forwards UDP 5060 to FreePBX, so internet SIP scanners reach the
# 0.0.0.0-udp transport directly (~2 pkts/s, 27k fail2ban bans). Nothing in
# PhoneHome uses UDP 5060: analog ATAs are SIP TLS 5061 (via the PVE socat proxy,
# source 192.168.2.31) and softphones are WebRTC through the hub. docs/privacy-security.md:
# cleartext SIP is never a production path. This drops it for public sources
# until the eero port forward itself is removed (docs/threat-model.md).
#
# The rule lives in its own nftables table. FreePBX runs `iptables -F` and
# `iptables -X` whenever it stops or starts, which silently deleted the earlier
# iptables version of this rule at every FreePBX restart and container reboot.
# iptables never touches other nftables tables. phonehome-watch alerts if the
# rule is missing.
#
# Idempotent: the table is replaced in one step, so there is no open moment.
set -euo pipefail

OLD_CHAIN=PHONEHOME_SIP_LAN

if command -v nft >/dev/null 2>&1; then
  nft -f - <<'NFT'
table inet phonehome_sip
delete table inet phonehome_sip
table inet phonehome_sip {
  chain input {
    type filter hook input priority -10; policy accept;
    meta nfproto ipv4 udp dport 5060 ip saddr != { 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } counter drop
    meta nfproto ipv6 udp dport 5060 ip6 saddr != { ::1, fc00::/7, fe80::/10 } counter drop
  }
}
NFT
  # Remove the earlier iptables version of the rule.
  iptables -D INPUT -p udp --dport 5060 -j "$OLD_CHAIN" 2>/dev/null || true
  iptables -F "$OLD_CHAIN" 2>/dev/null || true
  iptables -X "$OLD_CHAIN" 2>/dev/null || true
else
  # No nft: FreePBX restarts remove this, so run it again after each one.
  iptables -N "$OLD_CHAIN" 2>/dev/null || true
  iptables -F "$OLD_CHAIN"
  for net in 127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
    iptables -A "$OLD_CHAIN" -s "$net" -j RETURN
  done
  iptables -A "$OLD_CHAIN" -j DROP
  if ! iptables -C INPUT -p udp --dport 5060 -j "$OLD_CHAIN" 2>/dev/null; then
    iptables -I INPUT 1 -p udp --dport 5060 -j "$OLD_CHAIN"
  fi
fi

echo "phonehome-sip-lanonly: UDP 5060 accepts RFC1918/loopback only"
