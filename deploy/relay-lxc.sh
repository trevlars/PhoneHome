#!/usr/bin/env bash
# Deploy PhoneHome's push relay (push gateway + control) into its own Proxmox LXC.
# The relay serves other people's Motherships and is reached only through a
# Cloudflare Tunnel; see docs/push-relay-proxmox.md for the one-time setup.
#
#   ./deploy/relay-lxc.sh <user@proxmox-host> <relay-ctid>
#
# It never touches the family hub, FreePBX or any adapter. It refuses uncommitted
# changes in what it deploys (PHONEHOME_DEPLOY_DIRTY=1 overrides, stamped +dirty).
set -euo pipefail
HOST="${1:?usage: deploy/relay-lxc.sh <user@proxmox-host> <relay-ctid>}"
CT="${2:?usage: deploy/relay-lxc.sh <user@proxmox-host> <relay-ctid>}"
[[ "$CT" =~ ^[0-9]+$ ]] || { echo "relay-ctid must be a number" >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -n "$(git status --porcelain -- gateway control deploy/relay deploy/relay-lxc.sh package.json package-lock.json)" ]]; then
  if [[ "${PHONEHOME_DEPLOY_DIRTY:-}" != 1 ]]; then
    echo "Refusing to deploy uncommitted changes in gateway/, control/ or deploy/relay/." >&2
    exit 1
  fi
  DIRTY="+dirty"
fi
[[ -x node_modules/.bin/tsc ]] || { echo "Run npm ci first." >&2; exit 1; }

REV="$(git rev-parse --short=12 HEAD)${DIRTY:-}"
echo "Building gateway and control at $REV..."
npm run build -w @phonehome/push-gateway -w @phonehome/control >/dev/null

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar -czf "$TMP/relay.tgz" package.json package-lock.json server/package.json web/package.json \
  gateway/package.json gateway/dist control/package.json control/dist deploy/relay

echo "Installing into CT $CT..."
scp -q "$TMP/relay.tgz" "$HOST:/tmp/phonehome-relay.tgz"
# shellcheck disable=SC2029 # REV and CT are expanded here on purpose.
ssh "$HOST" "set -e
pct push $CT /tmp/phonehome-relay.tgz /tmp/phonehome-relay.tgz
rm -f /tmp/phonehome-relay.tgz
pct exec $CT -- bash -c 'set -e
rel=/opt/phonehome-relay/releases/$REV
rm -rf \"\$rel\" && mkdir -p \"\$rel\"
tar -xzf /tmp/phonehome-relay.tgz -C \"\$rel\" && rm -f /tmp/phonehome-relay.tgz
bash \"\$rel/deploy/relay/install-release.sh\" \"$REV\"'"
echo "Relay at $REV is live in CT $CT."
