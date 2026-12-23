#!/usr/bin/env bash
# Deploy PhoneHome control (push-relay tokens) onto lab CT 122 (free — existing box).
# The signing key keeps its old file name, host-license.pem; control reads it via
# PUSH_TOKEN_PRIVATE_KEY_FILE (an existing control.env's HOST_LICENSE_PRIVATE_KEY_FILE
# line also still works).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PVE="${PVE_HOST:-}"
CTID="${CONTROL_CTID:-}"
if [[ -z "$PVE" || -z "$CTID" ]]; then
  echo "Set PVE_HOST and CONTROL_CTID. Example: PVE_HOST=root@192.168.1.2 CONTROL_CTID=201 $0" >&2
  exit 1
fi
REMOTE_DIR="/opt/phonehome-control"
DATA_DIR="/var/lib/phonehome-control"
LOCAL_SECRETS="${HOME}/.phonehome-control"

[[ -f "$LOCAL_SECRETS/host-license.pem" ]] || {
  echo "Missing $LOCAL_SECRETS/host-license.pem (the push-token signing key) — generate an Ed25519 key first" >&2
  exit 1
}

echo "==> Build control"
(cd "$ROOT" && npm run build -w @phonehome/control) || (cd "$ROOT/control" && npm run build)

echo "==> Pack + push"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/control/dist"
cp "$ROOT/control/package.json" "$TMP/control/"
rsync -a "$ROOT/control/dist/" "$TMP/control/dist/"
tar -C "$TMP" -czf "$TMP/bundle.tgz" control
scp -q "$TMP/bundle.tgz" "$LOCAL_SECRETS/host-license.pem" "$LOCAL_SECRETS/host-license.pub" "$PVE:/tmp/"
ssh "$PVE" "pct push ${CTID} /tmp/bundle.tgz /tmp/bundle.tgz
pct push ${CTID} /tmp/host-license.pem /tmp/host-license.pem
pct push ${CTID} /tmp/host-license.pub /tmp/host-license.pub"

ssh "$PVE" "pct exec ${CTID} -- bash -s" <<REMOTE
set -euo pipefail
REMOTE_DIR="${REMOTE_DIR}"
DATA_DIR="${DATA_DIR}"
mkdir -p "\$DATA_DIR" "\$REMOTE_DIR"
chmod 700 "\$DATA_DIR"
cp /tmp/host-license.pem "\$DATA_DIR/host-license.pem"
cp /tmp/host-license.pub "\$DATA_DIR/host-license.pub"
chmod 600 "\$DATA_DIR/host-license.pem"

rm -rf "\$REMOTE_DIR.new"
mkdir -p "\$REMOTE_DIR.new"
tar -xzf /tmp/bundle.tgz -C "\$REMOTE_DIR.new"
cd "\$REMOTE_DIR.new/control"
npm install --omit=dev --no-audit --no-fund
rm -rf "\$REMOTE_DIR.bak"
[[ -d "\$REMOTE_DIR" ]] && mv "\$REMOTE_DIR" "\$REMOTE_DIR.bak" || true
mv "\$REMOTE_DIR.new" "\$REMOTE_DIR"

if [[ ! -f "\$DATA_DIR/control.env" ]]; then
  cat > "\$DATA_DIR/control.env" <<EOF
PORT=8791
CONTROL_DATA_DIR=\${DATA_DIR}
PUSH_TOKEN_PRIVATE_KEY_FILE=\${DATA_DIR}/host-license.pem
EOF
  chmod 600 "\$DATA_DIR/control.env"
else
  # Ensure the signing key path is present (either name works).
  grep -qE "^(PUSH_TOKEN|HOST_LICENSE)_PRIVATE_KEY_FILE=" "\$DATA_DIR/control.env" || \
    echo "PUSH_TOKEN_PRIVATE_KEY_FILE=\${DATA_DIR}/host-license.pem" >> "\$DATA_DIR/control.env"
fi

cat > "\$REMOTE_DIR/control/start.sh" <<'START'
#!/usr/bin/env bash
set -euo pipefail
DATA_DIR=/var/lib/phonehome-control
set -a
# shellcheck disable=SC1091
source "\$DATA_DIR/control.env"
set +a
# Control reads the signing key from *_PRIVATE_KEY_FILE itself.
exec /usr/bin/node /opt/phonehome-control/control/dist/index.js
START
chmod +x "\$REMOTE_DIR/control/start.sh"

cat > /etc/systemd/system/phonehome-control.service <<'UNIT'
[Unit]
Description=PhoneHome control plane
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/phonehome-control/control
ExecStart=/opt/phonehome-control/control/start.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable phonehome-control
systemctl restart phonehome-control
sleep 1
systemctl is-active phonehome-control
curl -sf http://127.0.0.1:8791/health
echo
REMOTE

echo "==> Done."
echo "==> Health: ssh ${PVE} pct exec ${CTID} -- curl -s http://127.0.0.1:8791/health"
