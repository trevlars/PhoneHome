#!/usr/bin/env bash
# Sync Stage 1 app into a Proxmox LXC and restart the service.
# Usage: ./deploy/proxmox-rsync.sh [pve-ssh] [ctid]
#
# Calling-infrastructure guards (.cursor/rules/calling-infrastructure.mdc):
#   - One deploy at a time (lock directory on the PVE host).
#   - Refuses uncommitted changes in deployed paths so what is live is always a
#     commit. PHONEHOME_DEPLOY_DIRTY=1 overrides for a lab-only experiment.
#   - Ships only files git tracks (deploy/deploy-tarball.sh). Untracked and
#     gitignored files, such as local credentials and build output, never
#     reach the CT.
#   - Waits for FreePBX to report zero active channels before restarting
#     services or reloading FreePBX (PHONEHOME_DEPLOY_WAIT_SECS, default 300).
#     PHONEHOME_DEPLOY_FORCE=1 skips the wait and drops live calls.
#   - HT801 check-sync makes each adapter re-provision and restart, and the first
#     calls after that have lost the house uplink. It only runs with
#     PHONEHOME_ATA_SYNC=1, for provisioning changes.
#   - FreePBX: bridged/freepbx is rendered with this site's SIP host and
#     local_net (deploy/freepbx-overlay.mjs) and compared with what is live on
#     the FreePBX CT. Only files that differ are pushed, and Asterisk reloads only
#     when one of its configs really changed (comments are ignored).
#     Every run also checks that Asterisk's RTP ports match the router forward,
#     and stops before the service restart if it cannot make them match.
#     PHONEHOME_FREEPBX_SYNC=1 pushes every Asterisk file and reloads anyway;
#     PHONEHOME_FREEPBX_SYNC=skip leaves FreePBX and the PVE helpers alone;
#     FREEPBX_LOCAL_NET=<cidr,...|none> replaces local_net (default: keep live).
set -euo pipefail

PVE="${1:-}"
CTID="${2:-}"
FREEPBX_CT="${FREEPBX_CT:-}"
if [[ -z "$PVE" || -z "$CTID" || -z "$FREEPBX_CT" ]]; then
  echo "usage: FREEPBX_CT=<freepbx-ctid> $0 <user@proxmox-host> <phonehome-ctid>" >&2
  echo "Example: FREEPBX_CT=200 $0 root@192.168.1.2 201" >&2
  exit 1
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

DEPLOY_LOCK=/run/phonehome-deploy.lock
if ! ssh "$PVE" "find $DEPLOY_LOCK -maxdepth 0 -mmin +45 -exec rm -rf {} + 2>/dev/null; mkdir $DEPLOY_LOCK 2>/dev/null"; then
  echo "Could not take $DEPLOY_LOCK on $PVE: another PhoneHome deploy is running (or SSH failed)." >&2
  exit 1
fi
FREEPBX_TMP=""
trap 'ssh "$PVE" "rm -rf $DEPLOY_LOCK" >/dev/null 2>&1 || true; [[ -n "$FREEPBX_TMP" ]] && rm -rf "$FREEPBX_TMP"' EXIT

DEPLOY_REV="$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
# web/public is build output; web/storefront-pages is the marketing site (not served by the CT).
DIRTY="$(git -C "$ROOT" status --porcelain -- server web bridged deploy gateway control package.json package-lock.json \
  ':(exclude)web/public' ':(exclude)web/storefront-pages' 2>/dev/null || true)"
if [[ -n "$DIRTY" ]]; then
  if [[ "${PHONEHOME_DEPLOY_DIRTY:-0}" != "1" ]]; then
    echo "Refusing to deploy uncommitted changes (what is live must be a commit):" >&2
    echo "$DIRTY" >&2
    echo "Commit your own changes first. Never deploy another agent's work in progress." >&2
    echo "Lab-only experiment: PHONEHOME_DEPLOY_DIRTY=1 (stamped +dirty on the CT)." >&2
    exit 1
  fi
  DEPLOY_REV="${DEPLOY_REV}+dirty"
fi
echo "==> Deploying $DEPLOY_REV to CT $CTID via $PVE"

# Counts SIP call legs (HT801s, trunks). Orphaned UnicastRTP ExternalMedia legs
# are not calls; bridged ends those itself on startup.
freepbx_call_legs() {
  local out
  out="$(ssh -n "$PVE" "pct exec $FREEPBX_CT -- asterisk -rx 'core show channels concise'" 2>/dev/null)" || {
    echo unknown
    return 0
  }
  grep -c '^PJSIP/' <<<"$out" || true
}

# Calls PhoneHome has open, ringing or answered. App-to-app calls never reach
# Asterisk, and an app call to a house phone rings here before Asterisk has a leg.
# Rows older than 3 hours are left over from a crash, not calls. A CT without the
# database (first install) or without sqlite3 has none to protect.
hub_open_calls() {
  local out
  out="$(ssh "$PVE" "pct exec $CTID -- sh -s" <<'EOS' 2>/dev/null
db=/var/lib/kids-landline/kids-landline.db
if [ ! -f "$db" ] || ! command -v sqlite3 >/dev/null 2>&1; then echo 0; exit 0; fi
sqlite3 -readonly "$db" "SELECT COUNT(*) FROM call_logs WHERE ended_at IS NULL AND julianday(started_at) > julianday('now', '-3 hours')"
EOS
)" || {
    echo unknown
    return 0
  }
  [[ "$out" =~ ^[0-9]+$ ]] && echo "$out" || echo unknown
}

# Restarting kids-landline/phonehome-bridge or reloading FreePBX drops live family calls.
wait_for_no_calls() {
  local action="$1" limit="${PHONEHOME_DEPLOY_WAIT_SECS:-300}" waited=0 active open
  if [[ "${PHONEHOME_DEPLOY_FORCE:-0}" == "1" ]]; then
    echo "PHONEHOME_DEPLOY_FORCE=1: not checking for live calls before $action"
    return 0
  fi
  while :; do
    active="$(freepbx_call_legs)"
    open="$(hub_open_calls)"
    [[ "$active" == "0" && "$open" == "0" ]] && return 0
    if (( waited >= limit )); then
      echo "Refusing to $action: ${active} SIP call leg(s) on FreePBX CT $FREEPBX_CT and ${open} open call(s) in PhoneHome after ${waited}s." >&2
      echo "Retry when the lines are idle. PHONEHOME_DEPLOY_FORCE=1 drops live calls; only with Cameron's OK." >&2
      exit 1
    fi
    echo "Waiting for live calls to end before $action (${active} SIP call leg(s), ${open} open in PhoneHome, ${waited}s/${limit}s)"
    sleep 10
    waited=$((waited + 10))
  done
}

wait_for_no_calls "start the deploy"

echo "==> Pre-deploy analog media smoke (blocks bridged regressions)"
"$ROOT/deploy/phonehome-media-smoke.sh"

echo "==> Building web assets locally"
(cd "$ROOT" && npm run build -w web)

# FreePBX plan. Nothing on FreePBX or the PVE host changes here, and a site
# that cannot be rendered stops the deploy before the CT is touched.
# Never copy the checked-in example values (mothership.example, an example
# local_net) over a working FreePBX, and reload only when an Asterisk config
# would really change: each full reload risks an Asterisk crash that drops every
# family's calls and registrations (Oct 4: res_digium_phone reload, pjproject
# assert).
FREEPBX_MODE="${PHONEHOME_FREEPBX_SYNC:-0}"
FREEPBX_PUSHES=""
FREEPBX_RELOAD=no
FREEPBX_HELPERS=""
SIP_HOST=""
CT_IP=""
list_or_none() { if [[ -n "$1" ]]; then cut -f"$2" <<<"$1" | paste -sd' ' -; else echo none; fi; }
if [[ "$FREEPBX_MODE" == "skip" ]]; then
  echo "==> PHONEHOME_FREEPBX_SYNC=skip: FreePBX CT $FREEPBX_CT and the PVE helpers stay as they are"
else
  echo "==> FreePBX plan: render this site's overlay and compare it with CT $FREEPBX_CT"
  # The SIP name kids-landline runs with. Drop-ins set it as
  # Environment=SIP_PUBLIC_HOST=..., so read the running service first.
  SIP_HOST="$(ssh "$PVE" "pct exec $CTID -- bash -s" <<'EOS'
pid="$(systemctl show -p MainPID --value kids-landline 2>/dev/null || true)"
host=""
if [[ -n "$pid" && "$pid" != "0" && -r "/proc/$pid/environ" ]]; then
  host="$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^SIP_PUBLIC_HOST=//p' | head -1)"
fi
if [[ -z "$host" ]]; then
  host="$(cat /var/lib/kids-landline/phonehome.env /etc/systemd/system/kids-landline.service.d/*.conf 2>/dev/null \
    | sed -nE 's/^(Environment=)?"?SIP_PUBLIC_HOST="?([^" ]+).*/\2/p' | tail -1)"
fi
printf '%s\n' "$host"
EOS
)"
  CT_IP="$(ssh -n "$PVE" "pct exec $CTID -- hostname -I" | awk '{print $1}')"
  FREEPBX_TMP="$(mktemp -d "${TMPDIR:-/tmp}/phonehome-freepbx.XXXXXX")"
  mkdir -p "$FREEPBX_TMP/live"
  FREEPBX_FILES="$(node "$ROOT/deploy/freepbx-overlay.mjs" files)"
  while IFS=$'\t' read -r name dest _kind _perms; do
    rc=0
    ssh -n "$PVE" "pct exec $FREEPBX_CT -- sh -c '[ -e $dest ] || exit 3; cat $dest'" \
      > "$FREEPBX_TMP/live/$name" || rc=$?
    if [[ "$rc" == 3 ]]; then
      rm -f "$FREEPBX_TMP/live/$name"
    elif [[ "$rc" != 0 ]]; then
      echo "Could not read $dest from FreePBX CT $FREEPBX_CT (exit $rc). Not deploying." >&2
      exit 1
    fi
  done <<<"$FREEPBX_FILES"
  PLAN_ARGS=(plan --repo "$ROOT/bridged/freepbx" --live "$FREEPBX_TMP/live" --out "$FREEPBX_TMP/out" --sip-host "$SIP_HOST")
  if [[ -n "${FREEPBX_LOCAL_NET:-}" ]]; then PLAN_ARGS+=(--local-net "$FREEPBX_LOCAL_NET"); fi
  if [[ "$FREEPBX_MODE" == "1" ]]; then PLAN_ARGS+=(--force); fi
  if ! FREEPBX_PLAN="$(node "$ROOT/deploy/freepbx-overlay.mjs" "${PLAN_ARGS[@]}")"; then
    echo "Refusing to deploy: the FreePBX overlay could not be rendered for this site (see above)." >&2
    echo "PHONEHOME_FREEPBX_SYNC=skip deploys the app and leaves FreePBX untouched." >&2
    exit 1
  fi
  FREEPBX_PUSHES="$(awk -F'\t' '$1 == "push"' <<<"$FREEPBX_PLAN")"
  FREEPBX_RELOAD="$(awk -F'\t' '$1 == "reload" {print $2}' <<<"$FREEPBX_PLAN")"
  # Helpers that the PVE syncd and FreePBX run: repo file|where|dest|mode.
  while IFS='|' read -r src where dest mode; do
    want="$(shasum -a 256 "$ROOT/deploy/$src" | cut -d' ' -f1)"
    if [[ "$where" == pve ]]; then
      have="$(ssh -n "$PVE" "sha256sum $dest 2>/dev/null | cut -d' ' -f1" || true)"
    else
      have="$(ssh -n "$PVE" "pct exec $FREEPBX_CT -- sha256sum $dest 2>/dev/null | cut -d' ' -f1" || true)"
    fi
    if [[ "$want" != "$have" ]]; then
      FREEPBX_HELPERS+="${src}"$'\t'"${where}"$'\t'"${dest}"$'\t'"${mode}"$'\n'
    fi
  done <<'HELPERS'
phonehome-set-sip-secret.py|pve|/usr/local/sbin/phonehome-set-sip-secret|755
phonehome-freepbx-syncd.py|pve|/usr/local/sbin/phonehome-freepbx-syncd|755
phonehome-freepbx-syncd.service|pve|/etc/systemd/system/phonehome-freepbx-syncd.service|644
sync-phonehome-sip-cert.sh|pve|/usr/local/sbin/sync-phonehome-sip-cert.sh|755
phonehome-watch.py|pve|/usr/local/sbin/phonehome-watch|755
phonehome-watch.service|pve|/etc/systemd/system/phonehome-watch.service|644
phonehome-watch.timer|pve|/etc/systemd/system/phonehome-watch.timer|644
phonehome-restore-test.sh|pve|/usr/local/sbin/phonehome-restore-test|755
phonehome-restore-test.service|pve|/etc/systemd/system/phonehome-restore-test.service|644
phonehome-restore-test.timer|pve|/etc/systemd/system/phonehome-restore-test.timer|644
phonehome-set-sip-secret.py|freepbx|/usr/local/sbin/phonehome-set-sip-secret|755
phonehome-media-cache-clean.py|freepbx|/usr/local/sbin/phonehome-media-cache-clean|755
phonehome-media-cache-clean.service|freepbx|/etc/systemd/system/phonehome-media-cache-clean.service|644
phonehome-media-cache-clean.timer|freepbx|/etc/systemd/system/phonehome-media-cache-clean.timer|644
HELPERS
  FREEPBX_HELPERS="${FREEPBX_HELPERS%$'\n'}"
  echo "FreePBX files to push: $(list_or_none "$FREEPBX_PUSHES" 2). Asterisk reload: $FREEPBX_RELOAD."
  echo "FreePBX helpers to install: $(list_or_none "$FREEPBX_HELPERS" 1,2 | tr '\t' '@')."
fi

echo "==> Sync to CT $CTID via $PVE"
# The data dir holds the family DB, its backups, voicemails and avatars. Keep it
# root-only, as proxmox-lxc-setup.sh and docker-entrypoint.sh already do; a dir
# made by an older mkdir here stayed 755 and let coturn's user read all of it.
ssh "$PVE" "pct exec $CTID -- mkdir -p /opt/kids-landline /var/lib/kids-landline && pct exec $CTID -- chmod 700 /var/lib/kids-landline"

# Only files git tracks are shipped, never untracked or gitignored ones (local
# credentials, build output, logs). The file list and the excluded trees are in
# deploy/deploy-tarball.sh. Extraction never deletes, so a file removed from the
# repo stays on the CT until someone removes it there.
"$ROOT/deploy/deploy-tarball.sh" "$ROOT" | ssh -o ServerAliveInterval=10 -o ServerAliveCountMax=12 "$PVE" \
    "pct exec $CTID -- tar -C /opt/kids-landline -xf -"

ssh "$PVE" "pct exec $CTID -- bash -s" <<'REMOTE'
set -e
cd /opt/kids-landline
npm install
npm run build -w web
npm run build -w server
if [[ -d bridged ]]; then
  (cd bridged && npm install --omit=dev)
fi
if [[ ! -f /var/lib/kids-landline/bridge.env ]]; then
  umask 077
  SECRET=$(openssl rand -base64 32 | tr -d '=+/' | cut -c1-40)
  ARI_PASS=$(openssl rand -base64 24 | tr -d '=+/' | cut -c1-24)
  cat > /var/lib/kids-landline/bridge.env <<EOF
BRIDGE_SECRET=${SECRET}
ARI_URL=http://127.0.0.1:8088
ARI_USER=phonehome
ARI_PASS=${ARI_PASS}
ARI_APP=phonehome
PHONEHOME_URL=http://127.0.0.1:8787
PHONEHOME_WS=ws://127.0.0.1:8787/ws
EXT_MEDIA_HOST=127.0.0.1
EXT_MEDIA_PORT_BASE=14000
EOF
  echo "Created /var/lib/kids-landline/bridge.env"
  echo "Edit ARI_URL and EXT_MEDIA_HOST. Set the FreePBX ARI user to the ARI_PASS in that file. The password was not printed."
fi
mkdir -p /etc/systemd/system/kids-landline.service.d
if [[ ! -f /var/lib/kids-landline/phonehome.env ]]; then
  echo "Hint: run deploy/phonehome-init.sh on this CT (or copy phonehome.env) for PUBLIC_BASE_URL / SIP_PUBLIC_HOST"
fi
cat > /etc/systemd/system/kids-landline.service.d/bridge.conf <<'EOF'
[Service]
EnvironmentFile=-/var/lib/kids-landline/phonehome.env
EnvironmentFile=-/var/lib/kids-landline/bridge.env
EnvironmentFile=-/var/lib/kids-landline/freepbx-sync.env
Environment=BRIDGE_URL=http://127.0.0.1:8790
EOF
if [[ ! -f /etc/systemd/system/kids-landline.service ]]; then
  cp /opt/kids-landline/deploy/kids-landline.service /etc/systemd/system/kids-landline.service
  systemctl enable kids-landline
fi
cp /opt/kids-landline/deploy/phonehome-bridge.service /etc/systemd/system/phonehome-bridge.service
systemctl daemon-reload
systemctl enable kids-landline phonehome-bridge
REMOTE

# FreePBX runs before the service restart: kids-landline re-syncs every line
# through phonehome-set-sip-secret on start, so the new helper must be live first.
# Only what the plan above found different is installed, and Asterisk reloads
# only when one of its configs changed.
if [[ "$FREEPBX_MODE" != "skip" ]]; then
  if [[ -n "$FREEPBX_PUSHES" || -n "$FREEPBX_HELPERS" ]]; then
    wait_for_no_calls "update FreePBX"
  fi

  SYNCD_RESTART=0
  CACHE_CLEAN=0
  if [[ -n "$FREEPBX_HELPERS" ]]; then
    echo "==> FreePBX helpers"
    while IFS=$'\t' read -r src where dest mode; do
      scp -q "$ROOT/deploy/$src" "$PVE:/tmp/phonehome-helper.$src"
      if [[ "$where" == pve ]]; then
        ssh -n "$PVE" "install -m $mode /tmp/phonehome-helper.$src $dest && rm -f /tmp/phonehome-helper.$src"
        if [[ "$src" == phonehome-freepbx-syncd.* ]]; then SYNCD_RESTART=1; fi
      else
        ssh -n "$PVE" "pct push $FREEPBX_CT /tmp/phonehome-helper.$src $dest --perms 0$mode && rm -f /tmp/phonehome-helper.$src"
        if [[ "$src" == phonehome-media-cache-clean.* ]]; then CACHE_CLEAN=1; fi
      fi
      echo "installed $src -> $where:$dest"
    done <<<"$FREEPBX_HELPERS"
  fi

  # Syncd settings on the PVE host. Missing PHONEHOME_PUBLIC_MEDIA_IP /
  # SIP_PUBLIC_HOST here used to create remote extensions that ring with no
  # audio (SDP advertised the FreePBX LAN IP), so a failed public lookup keeps
  # the address that is already there instead of dropping it.
  echo "==> FreePBX syncd settings (SIP host and public media IP for remote adapters)"
  SYNCD_ENV="$(ssh "$PVE" "SIP_HOST='$SIP_HOST' FREEPBX_CT='$FREEPBX_CT' PHONEHOME_CT='$CTID' CT_IP='$CT_IP' bash -s" <<'SYNC'
set -euo pipefail
ENV=/etc/phonehome/freepbx-syncd.env
mkdir -p /etc/phonehome
# System DNS is often a LAN rewrite of the public SIP name (AdGuard -> mothership).
# That address must not be stored as PHONEHOME_PUBLIC_MEDIA_IP.
is_private_ipv4() {
  local ip="$1"
  [[ "$ip" =~ ^10\. ]] && return 0
  [[ "$ip" =~ ^192\.168\. ]] && return 0
  [[ "$ip" =~ ^172\.(1[6-9]|2[0-9]|3[0-1])\. ]] && return 0
  [[ "$ip" =~ ^127\. ]] && return 0
  return 1
}
MEDIA_IP=""
for dns in 1.1.1.1 8.8.8.8; do
  cand="$(dig +short +time=2 +tries=1 A "$SIP_HOST" @"$dns" 2>/dev/null | awk '/^[0-9]+(\.[0-9]+){3}$/ {print; exit}')"
  if [[ -n "$cand" ]] && ! is_private_ipv4 "$cand"; then
    MEDIA_IP="$cand"
    break
  fi
done
if [[ -z "$MEDIA_IP" && -f "$ENV" ]]; then
  MEDIA_IP="$(sed -n 's/^PHONEHOME_PUBLIC_MEDIA_IP=//p' "$ENV" | tail -1)"
  echo "WARN: public A for $SIP_HOST was missing or private. Keeping PHONEHOME_PUBLIC_MEDIA_IP from $ENV." >&2
fi
if [[ -f "$ENV" ]]; then
  BASE="$(grep -vE '^(SIP_PUBLIC_HOST|PHONEHOME_SIP_PUBLIC_HOST|PHONEHOME_PUBLIC_MEDIA_IP|PHONEHOME_SIP_PUBLIC_IP|FREEPBX_CT|PHONEHOME_CT)=' "$ENV" || true)"
else
  PVE_IP="$(hostname -I | awk '{print $1}')"
  BASE="FREEPBX_SYNC_BIND_HOST=0.0.0.0
FREEPBX_SYNC_BIND_PORT=8797
FREEPBX_SYNC_TOKEN_FILE=/etc/phonehome/sync.token
FREEPBX_SYNC_ALLOWED=${CT_IP},${PVE_IP},127.0.0.1
PHONEHOME_SET_SIP_SECRET=/usr/local/sbin/phonehome-set-sip-secret"
fi
WANT="$(
  if [[ -n "$BASE" ]]; then printf '%s\n' "$BASE"; fi
  echo "FREEPBX_CT=$FREEPBX_CT"
  echo "PHONEHOME_CT=$PHONEHOME_CT"
  echo "SIP_PUBLIC_HOST=$SIP_HOST"
  echo "PHONEHOME_SIP_PUBLIC_HOST=$SIP_HOST"
  if [[ -n "$MEDIA_IP" ]]; then echo "PHONEHOME_PUBLIC_MEDIA_IP=$MEDIA_IP"; fi
)"
if [[ "$WANT" != "$(cat "$ENV" 2>/dev/null || true)" ]]; then
  (umask 077 && printf '%s\n' "$WANT" > "$ENV.tmp")
  mv "$ENV.tmp" "$ENV"
  echo "changed (public media IP: ${MEDIA_IP:+kept or resolved}${MEDIA_IP:-UNRESOLVED})"
else
  echo "unchanged"
fi
SYNC
)"
  echo "freepbx-syncd.env: $SYNCD_ENV"
  if [[ "$SYNCD_ENV" == changed* ]]; then SYNCD_RESTART=1; fi
  if [[ "$SYNCD_RESTART" == 1 ]]; then
    ssh -n "$PVE" "systemctl daemon-reload && systemctl enable phonehome-freepbx-syncd >/dev/null 2>&1 && systemctl restart phonehome-freepbx-syncd"
  else
    ssh -n "$PVE" "systemctl enable --now phonehome-freepbx-syncd >/dev/null 2>&1 || true"
  fi
  echo "phonehome-freepbx-syncd: $(ssh -n "$PVE" "systemctl is-active phonehome-freepbx-syncd" || true)"
  # Alerts the host when calls, phones, backups or disks break (docs/hosting.md).
  ssh -n "$PVE" "systemctl daemon-reload && systemctl enable --now phonehome-watch.timer >/dev/null 2>&1 || true"
  echo "phonehome-watch.timer: $(ssh -n "$PVE" "systemctl is-active phonehome-watch.timer" || true)"
  # Restores the newest backups into a throwaway container every Sunday and checks them.
  ssh -n "$PVE" "systemctl daemon-reload && systemctl enable --now phonehome-restore-test.timer >/dev/null 2>&1 || true"
  echo "phonehome-restore-test.timer: $(ssh -n "$PVE" "systemctl is-active phonehome-restore-test.timer" || true)"
  # Asterisk keeps a copy of every prompt, greeting and message it plays. This
  # deletes them 10-15 minutes later (docs/privacy-security.md). A new or changed
  # cleaner runs at once, which also removes everything kept before it.
  if [[ "$CACHE_CLEAN" == 1 ]]; then
    ssh -n "$PVE" "pct exec $FREEPBX_CT -- sh -c 'systemctl daemon-reload && systemctl enable phonehome-media-cache-clean.timer >/dev/null 2>&1 && systemctl restart phonehome-media-cache-clean.timer && systemctl start phonehome-media-cache-clean.service'" \
      || echo "WARN: phonehome-media-cache-clean failed (journalctl -u phonehome-media-cache-clean in CT $FREEPBX_CT)" >&2
  else
    ssh -n "$PVE" "pct exec $FREEPBX_CT -- systemctl enable --now phonehome-media-cache-clean.timer >/dev/null 2>&1 || true"
  fi
  echo "phonehome-media-cache-clean.timer: $(ssh -n "$PVE" "pct exec $FREEPBX_CT -- systemctl is-active phonehome-media-cache-clean.timer" || true)"

  if [[ -n "$FREEPBX_PUSHES" ]]; then
    echo "==> FreePBX CT $FREEPBX_CT overlay: $(list_or_none "$FREEPBX_PUSHES" 2) (reload: $FREEPBX_RELOAD)"
    LANONLY=0
    while IFS=$'\t' read -r _push name dest _kind perms; do
      scp -q "$FREEPBX_TMP/out/$name" "$PVE:/tmp/phonehome-overlay.$name"
      ssh -n "$PVE" "pct push $FREEPBX_CT /tmp/phonehome-overlay.$name /tmp/phonehome-overlay.$name && rm -f /tmp/phonehome-overlay.$name"
      # An existing file keeps its owner and mode; a new one gets $perms.
      ssh -n "$PVE" "pct exec $FREEPBX_CT -- sh -c 'if [ -e $dest ]; then cat /tmp/phonehome-overlay.$name > $dest; else install -m $perms /tmp/phonehome-overlay.$name $dest; fi; rm -f /tmp/phonehome-overlay.$name'"
      if [[ "$name" == phonehome-sip-lanonly.* ]]; then LANONLY=1; fi
    done <<<"$FREEPBX_PUSHES"
    if [[ "$LANONLY" == 1 ]]; then
      # Cleartext SIP (UDP 5060) stays LAN-only even while the eero forwards it.
      ssh -n "$PVE" "pct exec $FREEPBX_CT -- sh -c 'systemctl daemon-reload; systemctl enable --now phonehome-sip-lanonly.service >/dev/null 2>&1 || true; /usr/local/sbin/phonehome-sip-lanonly.sh || true'"
    fi
    if [[ "$FREEPBX_RELOAD" == yes ]]; then
      ssh "$PVE" "pct exec $FREEPBX_CT -- bash -lc '
set -e
mkdir -p /var/cache/asterisk
chown asterisk:asterisk /var/cache/asterisk
chmod 775 /var/cache/asterisk
asterisk -rx \"module reload app_flite.so\" >/dev/null 2>&1 || true
# Dialplan/flite/AOR overlays.
fwconsole reload
curl -sS -o /dev/null -w \"freepbx-media-health:%{http_code}\\n\" --connect-timeout 3 http://$CT_IP:8790/health || true
'"
    fi
  else
    echo "==> FreePBX CT $FREEPBX_CT overlay already matches this checkout: no FreePBX change, no reload."
  fi

  # Every deploy, even when nothing above changed. Any reload outside this script
  # could put Asterisk back on FreePBX's default 10000-20000 while the router only
  # forwards 10000-10200. The Dec 8 deploy skipped this with "no change", and
  # remote phones went on ringing with no audio. Reloads only res_rtp_asterisk,
  # and only when the live range is wrong.
  echo "==> RTP ports (must match the router's UDP forward)"
  ssh -n "$PVE" "pct exec $FREEPBX_CT -- /usr/local/sbin/phonehome-set-sip-secret --rtp-range"
fi

wait_for_no_calls "restart kids-landline and phonehome-bridge"

ssh "$PVE" "pct exec $CTID -- env DEPLOY_REV=$DEPLOY_REV bash -s" <<'REMOTE'
set -e
systemctl restart kids-landline
systemctl restart phonehome-bridge || systemctl start phonehome-bridge || true
sleep 2
systemctl is-active kids-landline
systemctl is-active phonehome-bridge || echo "bridge not active yet (check journalctl -u phonehome-bridge)"
curl -sS http://127.0.0.1:8787/api/health; echo
curl -sS http://127.0.0.1:8787/api/bridge/health; echo
curl -sS http://127.0.0.1:8790/health; echo
cat /var/lib/kids-landline/HOST_CODE.txt 2>/dev/null || true
printf '%s %s\n' "$DEPLOY_REV" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /opt/kids-landline/DEPLOYED_REVISION
echo "DEPLOYED_REVISION $(cat /opt/kids-landline/DEPLOYED_REVISION)"
REMOTE

if [[ "${PHONEHOME_ATA_SYNC:-0}" == "1" ]]; then
  echo "==> PHONEHOME_ATA_SYNC=1: HT801 check-sync (each idle adapter re-provisions and restarts; its registration drops)"
  ATA_EXTENSIONS="$(ssh "$PVE" "pct exec $CTID -- sqlite3 /var/lib/kids-landline/kids-landline.db \"SELECT sip_extension FROM ata_devices WHERE model = 'ht801' ORDER BY sip_extension;\"")"
  ACTIVE_CHANNELS="$(ssh -n "$PVE" "pct exec $FREEPBX_CT -- asterisk -rx 'core show channels concise'" 2>/dev/null || true)"
  while IFS= read -r ext; do
    [[ "$ext" =~ ^[0-9]+$ ]] || continue
    if grep -q "^PJSIP/${ext}-" <<<"$ACTIVE_CHANNELS"; then
      echo "skip $ext: in a call; re-run with PHONEHOME_ATA_SYNC=1 when it is idle"
      continue
    fi
    # -n keeps ssh from consuming the rest of the extension list from this loop.
    # Plain check-sync performs the config request. reboot=true alone can reboot
    # without fetching, leaving a stale configuration on the adapter.
    ssh -n "$PVE" "pct exec $FREEPBX_CT -- asterisk -rx 'pjsip send notify phonehome-check-sync endpoint $ext'" || true
  done <<<"$ATA_EXTENSIONS"
else
  echo "==> HT801s untouched. After an HT801 provisioning change, re-run with PHONEHOME_ATA_SYNC=1."
fi

echo "==> Done ($DEPLOY_REV)"
