#!/usr/bin/env bash
# Copy Caddy's Let's Encrypt cert for the public SIP hostname onto FreePBX's
# Asterisk TLS files, then restart Asterisk so it serves the new one.
#
# Runs on the Proxmox host (root) from phonehome-sip-cert-sync.timer, daily.
# It pushes and restarts only when Caddy's cert or key differs from FreePBX's
# copy, and only once no call is up. If a call is still up after
# SIP_CERT_SYNC_IDLE_WAIT seconds, or Asterisk does not answer, it changes
# nothing and exits 75, and the next run tries again.
#
# Why a restart and not `module reload res_pjsip.so`: reloading rebuilds the TLS
# listener while phones are connected to it, and that corrupts pjproject's memory
# pools. Asterisk then dies with "unhandled exception PJLIB/No memory" seconds
# to hours later, which can be in the middle of a call. 8 of the 9 crashes from
# Nov 10 to Dec 4, 2026 came the same morning as such a reload. A restart on idle
# lines takes a few seconds, and phones register again within about a minute.
# Do not add a reload back here, and never `fwconsole reload`.
#
# SIP_HOST defaults to SIP_PUBLIC_HOST. The unit reads both it and FREEPBX_CT
# from /etc/phonehome/freepbx-syncd.env, which deploy/proxmox-rsync.sh writes.
#
# Usage:
#   ./deploy/sync-phonehome-sip-cert.sh                      (env from the unit)
#   SIP_HOST=mothership.example FREEPBX_CT=121 ./deploy/sync-phonehome-sip-cert.sh
#   SIP_CERT_SYNC_FORCE=1   push and restart even if unchanged (still waits for idle lines)
set -euo pipefail

SIP_HOST="${SIP_HOST:-${SIP_PUBLIC_HOST:-}}"
if [[ -z "$SIP_HOST" ]]; then
  echo "SIP_HOST is required (your PUBLIC_BASE_URL / SIP_PUBLIC_HOST hostname)" >&2
  echo "Example: SIP_HOST=phonehome.example.com $0" >&2
  exit 1
fi
FREEPBX_CT="${FREEPBX_CT:-121}"
IDLE_WAIT="${SIP_CERT_SYNC_IDLE_WAIT:-600}"
POLL="${SIP_CERT_SYNC_POLL:-15}"
RESTART_WAIT="${SIP_CERT_SYNC_RESTART_WAIT:-90}"
CADDY_CERT_DIR="${CADDY_CERT_DIR:-/var/lib/caddy/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/${SIP_HOST}}"
SRC_CRT="${CADDY_CERT_DIR}/${SIP_HOST}.crt"
SRC_KEY="${CADDY_CERT_DIR}/${SIP_HOST}.key"
DEST_DIR="${ASTERISK_KEYS_DIR:-/etc/asterisk/keys}"
DEST_CRT="${DEST_DIR}/phonehome-sip.crt"
DEST_KEY="${DEST_DIR}/phonehome-sip.key"
DEST_PEM="${DEST_DIR}/phonehome-sip.pem"
DEFER=75

if [[ ! -r "$SRC_CRT" || ! -r "$SRC_KEY" ]]; then
  echo "error: Caddy LE material not readable:" >&2
  echo "  $SRC_CRT" >&2
  echo "  $SRC_KEY" >&2
  exit 1
fi

# Refuse to install a self-signed / non-public leaf
issuer="$(openssl x509 -in "$SRC_CRT" -noout -issuer 2>/dev/null || true)"
if [[ "$issuer" != *"Let's Encrypt"* && "$issuer" != *"ISRG"* && "${ALLOW_NON_LE:-0}" != "1" ]]; then
  echo "error: expected Let's Encrypt issuer, got: $issuer" >&2
  echo "set ALLOW_NON_LE=1 to override" >&2
  exit 1
fi

ct() { pct exec "$FREEPBX_CT" -- "$@"; }

# Compare digests only; key material never leaves either side for this.
want="$(cat "$SRC_CRT" "$SRC_KEY" | sha256sum | cut -d' ' -f1)"
have="$(ct sh -c 'cat "$1" "$2" 2>/dev/null | sha256sum' sh "$DEST_CRT" "$DEST_KEY" | cut -d' ' -f1)" || {
  echo "error: could not read the current cert on CT ${FREEPBX_CT}" >&2
  exit 1
}
if [[ "$have" == "$want" && "${SIP_CERT_SYNC_FORCE:-0}" != "1" ]]; then
  echo "SIP TLS cert for ${SIP_HOST} is unchanged on CT ${FREEPBX_CT}: no push, no restart."
  exit 0
fi

# Count live SIP call legs; fails if Asterisk does not answer.
pjsip_legs() {
  local out
  out="$(ct asterisk -rx 'core show channels concise' 2>/dev/null)" || return 1
  grep -c '^PJSIP/' <<<"$out" || true
}

waited=0
while :; do
  if ! legs="$(pjsip_legs)"; then
    echo "Asterisk on CT ${FREEPBX_CT} did not answer; changed nothing, the next run retries." >&2
    exit "$DEFER"
  fi
  [[ "$legs" == 0 ]] && break
  if (( waited >= IDLE_WAIT )); then
    echo "${legs} SIP call leg(s) still up after ${waited}s; changed nothing, the next run retries." >&2
    exit "$DEFER"
  fi
  sleep "$POLL"
  waited=$((waited + POLL))
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Full chain as presented by Caddy (leaf + intermediates)
cp -f "$SRC_CRT" "$tmp/phonehome-sip.crt"
cp -f "$SRC_KEY" "$tmp/phonehome-sip.key"
cat "$tmp/phonehome-sip.crt" "$tmp/phonehome-sip.key" >"$tmp/phonehome-sip.pem"
chmod 640 "$tmp/phonehome-sip.crt" "$tmp/phonehome-sip.key" "$tmp/phonehome-sip.pem"

ct mkdir -p "$DEST_DIR"
pct push "$FREEPBX_CT" "$tmp/phonehome-sip.crt" "$DEST_CRT"
pct push "$FREEPBX_CT" "$tmp/phonehome-sip.key" "$DEST_KEY"
pct push "$FREEPBX_CT" "$tmp/phonehome-sip.pem" "$DEST_PEM"
ct chown asterisk:asterisk "$DEST_CRT" "$DEST_KEY" "$DEST_PEM"
ct chmod 640 "$DEST_CRT" "$DEST_KEY" "$DEST_PEM"

# Seconds since Asterisk started, or nothing when it does not answer.
uptime_s() {
  ct asterisk -rx 'core show uptime seconds' 2>/dev/null | sed -nE 's/^System uptime: ([0-9]+).*/\1/p'
}

# `core restart now` cuts this CLI connection too, so its exit status says
# nothing. A smaller uptime is the proof that the new process is answering.
before="$(uptime_s || true)"
ct asterisk -rx 'core restart now' >/dev/null 2>&1 || true
waited=0
while :; do
  sleep 1
  waited=$((waited + 1))
  now="$(uptime_s || true)"
  if [[ -n "$now" ]] && (( now < ${before:-0} || now <= waited )); then break; fi
  if (( waited >= RESTART_WAIT )); then
    echo "error: Asterisk on CT ${FREEPBX_CT} did not restart within ${RESTART_WAIT}s." >&2
    echo "The new cert files are in place and load on Asterisk's next start. Not running fwconsole reload." >&2
    exit 1
  fi
done

echo "synced LE cert for ${SIP_HOST} → CT ${FREEPBX_CT}:${DEST_CRT} (Asterisk restarted, back after ${waited}s)"
{ ct openssl x509 -in "$DEST_CRT" -noout -subject -issuer -dates -ext subjectAltName 2>/dev/null || true; } | sed 's/^/  /'
