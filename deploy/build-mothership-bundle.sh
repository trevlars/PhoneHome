#!/usr/bin/env bash
# Build a portable PhoneHome Mothership bundle (hub + bridge + embedded Node.js).
# Run on the target OS/arch (or CI). Output: dist/phonehome-mothership-<platform>.tar.gz|.zip
#
# Usage:
#   ./deploy/build-mothership-bundle.sh
#   MOTHERSHIP_PLATFORM=linux-x64 ./deploy/build-mothership-bundle.sh
#
# Version: MOTHERSHIP_VERSION > git tag vX.Y.Z (GitHub Actions) > package.json.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="${MOTHERSHIP_VERSION:-}"
if [[ -z "$VERSION" && "${GITHUB_REF_TYPE:-}" == "tag" && "${GITHUB_REF_NAME:-}" == v* ]]; then
  VERSION="${GITHUB_REF_NAME#v}"
fi
if [[ -z "$VERSION" ]]; then
  VERSION="$(node -p "require('./package.json').version")"
fi
NODE_VERSION="${NODE_VERSION:-22.14.0}"
OUT_DIR="${OUT_DIR:-$ROOT/dist}"
PLATFORM="${MOTHERSHIP_PLATFORM:-}"

detect_platform() {
  case "$(uname -s)" in
    Linux)
      case "$(uname -m)" in
        x86_64|amd64) echo "linux-x64" ;;
        aarch64|arm64) echo "linux-arm64" ;;
        *) echo "unsupported" ;;
      esac
      ;;
    Darwin)
      case "$(uname -m)" in
        arm64) echo "darwin-arm64" ;;
        x86_64) echo "darwin-x64" ;;
        *) echo "unsupported" ;;
      esac
      ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) echo "win-x64" ;;
    *) echo "unsupported" ;;
  esac
}

if [[ -z "$PLATFORM" ]]; then
  PLATFORM="$(detect_platform)"
fi
if [[ "$PLATFORM" == "unsupported" ]]; then
  echo "unsupported platform — set MOTHERSHIP_PLATFORM manually" >&2
  exit 1
fi

STAGE="$OUT_DIR/stage-$PLATFORM"
BUNDLE="$STAGE/phonehome-mothership"
ARCHIVE_BASE="phonehome-mothership-v${VERSION}-${PLATFORM}"

node_dist() {
  case "$1" in
    linux-x64) echo "linux-x64" ;;
    linux-arm64) echo "linux-arm64" ;;
    darwin-arm64) echo "darwin-arm64" ;;
    darwin-x64) echo "darwin-x64" ;;
    win-x64) echo "win-x64" ;;
    *) echo "unknown" ;;
  esac
}

NODE_ARCH="$(node_dist "$PLATFORM")"
NODE_TARBALL="node-v${NODE_VERSION}-${NODE_ARCH}"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}.tar.xz"
WIN_ZIP="node-v${NODE_VERSION}-win-x64.zip"

echo "==> Building PhoneHome Mothership v${VERSION} for ${PLATFORM}"

rm -rf "$STAGE"
mkdir -p "$BUNDLE"

echo "==> npm install + build (server + web only — not control/gateway)"
cd "$ROOT"
# The control plane (push-relay tokens) and APNs gateway are separate deployables; compiling
# them here pulls native deps (and breaks Windows runners that lack a matching VS).
npm ci --workspace=server --workspace=web --include-workspace-root
# Compile from scratch: tsc never deletes output, so an old server/dist keeps
# files the current sources no longer produce (compiled tests, removed modules).
rm -rf "$ROOT/server/dist"
npm run build -w server
(cd bridged && npm ci --omit=dev)

echo "==> Copy app tree"
# Only files git tracks (deploy/deploy-tarball.sh), never untracked or
# gitignored ones such as local credentials (deploy/storefront.local.env),
# logs, or agent and editor files. A bundle built from a working checkout used
# to carry all of those. The trees excluded here are not part of the hub.
bash "$ROOT/deploy/deploy-tarball.sh" "$ROOT" \
  --exclude mobile --exclude hardware --exclude hub-os --exclude lab \
  --exclude coverage --exclude control --exclude gateway \
  | tar -x -f - -C "$BUNDLE"
# web/public is built inside the bundle from the tracked web/src, so strays in
# this checkout's web/src or web/public stay out.
(cd "$BUNDLE/web" && node build.mjs)
mkdir -p "$BUNDLE/server/dist"
cp -R "$ROOT/server/dist/." "$BUNDLE/server/dist/"
if [[ ! -f "$BUNDLE/server/dist/index.js" ]]; then
  echo "error: server/dist/index.js missing after build — aborting bundle" >&2
  exit 1
fi

echo "==> Production node_modules"
cd "$BUNDLE"
# Bundle is mothership-only — trim workspaces so install does not pull control/gateway.
node -e '
const fs=require("fs");
const j=JSON.parse(fs.readFileSync("package.json","utf8"));
j.workspaces=["server","web"];
if(j.scripts){delete j.scripts["dev:gateway"];delete j.scripts["dev:control"];}
fs.writeFileSync("package.json",JSON.stringify(j,null,2)+"\n");
'
# Lockfile still lists control/gateway; regenerate for the trimmed tree.
rm -f package-lock.json
npm install --omit=dev --no-audit --no-fund
(cd bridged && npm ci --omit=dev)

# Print a bsdtar, 7z or zip command that can write a zip, best first. GNU tar
# cannot: given -a and a .zip name it writes a plain tar. Git Bash puts GNU tar
# first in PATH, so every win-x64 "zip" through v0.1.15 was a tar that Windows
# could not open. macOS tar and Windows' own tar.exe are bsdtar.
zip_tool() {
  local t
  for t in tar bsdtar /c/Windows/System32/tar.exe; do
    if command -v "$t" >/dev/null 2>&1 && "$t" --version 2>/dev/null | grep -q bsdtar; then
      printf '%s\n' "$t"
      return 0
    fi
  done
  for t in 7z zip; do
    if command -v "$t" >/dev/null 2>&1; then
      printf '%s\n' "$t"
      return 0
    fi
  done
  return 1
}

# zip_dir <archive.zip> <dir>: zip <dir>, both relative to the current
# directory (Windows tools then need no path conversion), and check the result.
zip_dir() {
  local out="$1" dir="$2" tool
  tool="$(zip_tool)" || { echo "error: no zip tool found (bsdtar, 7z or zip)" >&2; return 1; }
  case "$tool" in
    7z) 7z a -tzip -bd "$out" "$dir" >/dev/null ;;
    zip) zip -qry "$out" "$dir" ;;
    *) "$tool" -a -cf "$out" "$dir" ;;
  esac
  # A zip begins with a local file header, "PK\3\4".
  if [[ "$(head -c 4 "$out" | od -An -tx1 | tr -d ' \n')" != "504b0304" ]]; then
    echo "error: $tool did not write a zip archive: $out" >&2
    return 1
  fi
  if command -v unzip >/dev/null 2>&1; then
    unzip -tq "$out" >/dev/null || { echo "error: $out fails unzip -t" >&2; return 1; }
  fi
  echo "==> zipped with $tool"
}

# unzip_here <archive.zip>: extract into the current directory with whatever
# this machine has. Git Bash on GitHub's Windows runners no longer ships unzip
# (the first v0.1.16 win-x64 build failed on it); bsdtar and 7z read zips too.
unzip_here() {
  local zip="$1" tool
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$zip"
    return
  fi
  tool="$(zip_tool)" || tool=""
  case "$tool" in
    7z) 7z x -y -bd "$zip" >/dev/null ;;
    zip | "")
      local py
      py="$(command -v python3 || command -v python)" || { echo "error: no unzip, bsdtar, 7z or python" >&2; return 1; }
      "$py" -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall()' "$zip"
      ;;
    *) "$tool" -xf "$zip" ;;
  esac
}

echo "==> Embed Node.js ${NODE_VERSION}"
mkdir -p "$BUNDLE/node"
if [[ "$PLATFORM" == "win-x64" ]]; then
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${WIN_ZIP}" -o "$STAGE/node.zip"
  (cd "$STAGE" && unzip_here node.zip)
  mv "$STAGE/${NODE_TARBALL}/"* "$BUNDLE/node/"
else
  curl -fsSL "$NODE_URL" | tar -xJ -C "$STAGE"
  mv "$STAGE/${NODE_TARBALL}"/* "$BUNDLE/node/"
fi

cp "$ROOT/deploy/mothership-bundle/INSTALL.md" "$BUNDLE/INSTALL.md"
cp "$ROOT/deploy/mothership-bundle/START HERE.txt" "$BUNDLE/START HERE.txt"
cp "$ROOT/deploy/mothership-bundle/install-mothership.sh" "$BUNDLE/install-mothership.sh"
cp "$ROOT/deploy/mothership-bundle/phonehome-bundle-init.sh" "$BUNDLE/deploy/mothership-bundle/phonehome-bundle-init.sh"
cp "$ROOT/deploy/mothership-bundle/phonehome-bundle-init.ps1" "$BUNDLE/deploy/mothership-bundle/phonehome-bundle-init.ps1"
chmod +x "$BUNDLE/install-mothership.sh" "$BUNDLE/deploy/mothership-bundle/"*.sh 2>/dev/null || true

if [[ "$PLATFORM" == "darwin-arm64" || "$PLATFORM" == "darwin-x64" ]]; then
  cp "$ROOT/deploy/mothership-bundle/Install PhoneHome Mothership.command" \
    "$BUNDLE/Install PhoneHome Mothership.command"
  chmod +x "$BUNDLE/Install PhoneHome Mothership.command"
fi

if [[ "$PLATFORM" == "win-x64" ]]; then
  cp "$ROOT/deploy/mothership-bundle/install-mothership.ps1" "$BUNDLE/install-mothership.ps1"
fi

mkdir -p "$OUT_DIR"
if [[ "$PLATFORM" == "win-x64" || "$PLATFORM" == darwin-* ]]; then
  # .zip — Finder- and Explorer-friendly.
  (cd "$STAGE" && zip_dir "${ARCHIVE_BASE}.zip" phonehome-mothership)
  mv "$STAGE/${ARCHIVE_BASE}.zip" "$OUT_DIR/${ARCHIVE_BASE}.zip"
  echo "==> Wrote $OUT_DIR/${ARCHIVE_BASE}.zip"
else
  tar -czf "$OUT_DIR/${ARCHIVE_BASE}.tar.gz" -C "$STAGE" phonehome-mothership
  echo "==> Wrote $OUT_DIR/${ARCHIVE_BASE}.tar.gz"
fi

rm -rf "$STAGE" "$STAGE/node.zip" 2>/dev/null || true
