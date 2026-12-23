#!/usr/bin/env bash
# Stage Node + Mothership server tree into the macOS app Resources folder.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MACOS_RES="$ROOT/macos/Mothership/Resources"
NODE_VERSION="${NODE_VERSION:-22.14.0}"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64) NODE_ARCH=darwin-arm64 ;;
  x86_64) NODE_ARCH=darwin-x64 ;;
  *) echo "unsupported arch: $ARCH" >&2; exit 1 ;;
esac

echo "==> npm build (server; web is built in the stage)"
cd "$ROOT"
npm ci --workspace=server --workspace=web --include-workspace-root
# Compile from scratch: tsc never deletes output, so an old server/dist keeps
# files the current sources no longer produce (compiled tests, removed modules).
rm -rf "$ROOT/server/dist"
npm run build -w server
(cd bridged && npm ci --omit=dev)

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

echo "==> stage mothership tree"
mkdir -p "$STAGE/mothership"
# Only files git tracks (deploy/deploy-tarball.sh), never untracked or
# gitignored ones such as local credentials (deploy/storefront.local.env),
# logs, or agent and editor files. A local app build used to carry all of
# those. The trees excluded here are not part of the hub.
bash "$ROOT/deploy/deploy-tarball.sh" "$ROOT" \
  --exclude mobile --exclude hardware --exclude hub-os --exclude lab \
  --exclude coverage --exclude control --exclude gateway \
  | tar -x -f - -C "$STAGE/mothership"
# web/public is built inside the stage from the tracked web/src, so strays in
# this checkout's web/src or web/public stay out.
(cd "$STAGE/mothership/web" && node build.mjs)
mkdir -p "$STAGE/mothership/server/dist"
rsync -a "$ROOT/server/dist/" "$STAGE/mothership/server/dist/"
if [[ ! -f "$STAGE/mothership/server/dist/index.js" ]]; then
  echo "error: server/dist/index.js missing after stage" >&2
  exit 1
fi

cd "$STAGE/mothership"
node -e '
const fs=require("fs");
const j=JSON.parse(fs.readFileSync("package.json","utf8"));
j.workspaces=["server","web"];
if(j.scripts){delete j.scripts["dev:gateway"];delete j.scripts["dev:control"];}
fs.writeFileSync("package.json",JSON.stringify(j,null,2)+"\n");
'
rm -f package-lock.json
npm install --omit=dev --no-audit --no-fund
(cd bridged && npm ci --omit=dev)

echo "==> embed Node.js $NODE_VERSION ($NODE_ARCH)"
curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${NODE_ARCH}.tar.xz" \
  | tar -xJ -C "$STAGE"
NODE_DIR="$STAGE/node-v${NODE_VERSION}-${NODE_ARCH}"

rm -rf "$MACOS_RES/mothership" "$MACOS_RES/node"
mkdir -p "$MACOS_RES"
mv "$STAGE/mothership" "$MACOS_RES/"
mv "$NODE_DIR" "$MACOS_RES/node"

echo "==> Resources ready at $MACOS_RES"
du -sh "$MACOS_RES"
test -f "$MACOS_RES/mothership/server/dist/index.js"
