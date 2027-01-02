#!/usr/bin/env bash
# Runs inside the relay container (deploy/relay-lxc.sh calls it): installs one
# release, restarts the two services, and checks that both answer.
set -euo pipefail
REV="${1:?usage: install-release.sh <revision>}"
APP=/opt/phonehome-relay
REL="$APP/releases/$REV"
ETC=/etc/phonehome-relay
command -v node >/dev/null || { echo "Node 22 is not installed here (docs/push-relay-proxmox.md)." >&2; exit 1; }
for f in "$ETC/relay.env" "$ETC/apns-key.p8" "$ETC/push-token-key.pem"; do
  [[ -f "$f" ]] || { echo "Missing $f: see one-time setup in docs/push-relay-proxmox.md." >&2; exit 1; }
done
id phonehome-relay >/dev/null 2>&1 || useradd --system --home-dir /var/lib/phonehome-relay --shell /usr/sbin/nologin phonehome-relay
install -d -o phonehome-relay -g phonehome-relay -m 700 /var/lib/phonehome-relay /var/lib/phonehome-relay/control
chown root:phonehome-relay "$ETC" "$ETC/relay.env" "$ETC/apns-key.p8" "$ETC/push-token-key.pem"
chmod 750 "$ETC"
chmod 640 "$ETC/relay.env" "$ETC/apns-key.p8" "$ETC/push-token-key.pem"
cd "$REL"
npm ci --omit=dev --no-audit --no-fund -w @phonehome/push-gateway -w @phonehome/control >/dev/null
install -m 644 deploy/relay/phonehome-push-gateway.service deploy/relay/phonehome-relay-control.service /etc/systemd/system/
ln -sfn "$REL" "$APP/current"
systemctl daemon-reload
systemctl enable --quiet phonehome-push-gateway phonehome-relay-control
systemctl restart phonehome-push-gateway phonehome-relay-control
echo "$REV" > "$APP/DEPLOYED_REVISION"
ls -1dt "$APP"/releases/* | tail -n +4 | xargs -r rm -rf
g="" c=""
for _ in $(seq 1 30); do
  g="$(curl -fsS http://127.0.0.1:8789/health 2>/dev/null || true)"
  c="$(curl -fsS http://127.0.0.1:8791/health 2>/dev/null || true)"
  [[ -n "$g" && -n "$c" ]] && break
  sleep 0.5
done
echo "gateway: ${g:-NOT ANSWERING}"
echo "control: ${c:-NOT ANSWERING}"
[[ -n "$g" && -n "$c" ]]
