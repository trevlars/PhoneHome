#!/usr/bin/env bash
# Build, sign, notarize and publish a release's macOS downloads from the maintainer's Mac.
#
#   SIGNING_KEYCHAIN=path/to/signing.keychain-db \
#   NOTARY_API_KEY_PATH=… NOTARY_API_KEY_ID=… NOTARY_API_ISSUER=… \
#     ./macos/Scripts/publish-notarized-mac.sh v0.1.18 [--no-dmg] [--no-zip] [--no-upload]
#
# The Developer ID key stays on this Mac: GitHub has no signing secrets, and CI never
# attaches unsigned Mac builds to a release. This script makes the two Mac files:
#   PhoneHome-Mothership-<version>-macos.dmg        menu bar app (built from the tag)
#   phonehome-mothership-v<version>-darwin-arm64.zip Terminal install (built from the tag)
# Every Mach-O inside is signed with the hardened runtime and a timestamp, both files are
# notarized, the DMG is stapled, and the uploads are checked against GitHub's sha256.
#
# The signing keychain is searched directly (codesign --keychain). Keep it out of the
# user's keychain search list: an extra keychain there breaks every other identity's
# codesign on the Mac ("unable to build chain to self-signed root").
set -euo pipefail

TAG="${1:?usage: publish-notarized-mac.sh <tag> [--no-dmg] [--no-zip] [--no-upload]}"
shift
DO_DMG=1 DO_ZIP=1 DO_UPLOAD=1
for arg in "$@"; do
  case "$arg" in
    --no-dmg) DO_DMG=0 ;;
    --no-zip) DO_ZIP=0 ;;
    --no-upload) DO_UPLOAD=0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

fail() { echo "error: $*" >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
REPO_SLUG="${GITHUB_REPOSITORY:-trevlars/PhoneHome}"

: "${SIGNING_KEYCHAIN:?set SIGNING_KEYCHAIN to the keychain holding the Developer ID identity}"
[[ -f "$SIGNING_KEYCHAIN" ]] || fail "SIGNING_KEYCHAIN not found: $SIGNING_KEYCHAIN"
: "${NOTARY_API_KEY_PATH:?}" "${NOTARY_API_KEY_ID:?}" "${NOTARY_API_ISSUER:?}"
if security list-keychains -d user | grep -qF "$(basename "$SIGNING_KEYCHAIN")"; then
  fail "the signing keychain is in the user search list; remove it first (it breaks other codesign)"
fi
IDENTITY="$(security find-identity -v -p codesigning "$SIGNING_KEYCHAIN" | awk -F'"' '/Developer ID Application/ { print $2; exit }')"
[[ -n "$IDENTITY" ]] || fail "no Developer ID Application identity in $SIGNING_KEYCHAIN (is it unlocked?)"
if [[ "$DO_DMG" -eq 1 ]] && pgrep -x xcodebuild >/dev/null; then
  fail "another xcodebuild is running; one build at a time on this Mac"
fi
git -C "$REPO" fetch -q origin "refs/tags/$TAG:refs/tags/$TAG" 2>/dev/null || true
git -C "$REPO" rev-parse -q --verify "refs/tags/$TAG" >/dev/null || fail "unknown tag $TAG"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/phonehome-mac-$TAG.XXXXXX")"
SRC="$WORK/src"
cleanup() {
  git -C "$REPO" worktree remove --force "$SRC" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
git -C "$REPO" worktree add -q --detach "$SRC" "refs/tags/$TAG"
VERSION="$(node -p "require('$SRC/package.json').version")"
[[ "v$VERSION" == "$TAG" ]] || fail "tag $TAG has package.json version $VERSION"
ENTITLEMENTS="$SRC/macos/Mothership/App/Mothership.entitlements"
OUT="$WORK/out"
mkdir -p "$OUT"
echo "==> $TAG ($VERSION), signing with: $IDENTITY"

notarize() {
  local file="$1" result id status
  result="$(xcrun notarytool submit "$file" --key "$NOTARY_API_KEY_PATH" --key-id "$NOTARY_API_KEY_ID" \
    --issuer "$NOTARY_API_ISSUER" --wait --output-format json)"
  id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id||""))')"
  status="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).status||""))')"
  echo "    notarization $id: $status"
  if [[ "$status" != "Accepted" ]]; then
    xcrun notarytool log "$id" --key "$NOTARY_API_KEY_PATH" --key-id "$NOTARY_API_KEY_ID" --issuer "$NOTARY_API_ISSUER" >&2 || true
    fail "notarization of $(basename "$file") was $status"
  fi
}

FILES=()
if [[ "$DO_DMG" -eq 1 ]]; then
  echo "==> menu bar app DMG"
  grep -q SIGNING_KEYCHAIN "$SRC/macos/Scripts/build-macos-app.sh" \
    || fail "$TAG's build-macos-app.sh predates SIGNING_KEYCHAIN; use --no-dmg and sign that DMG by hand"
  (cd "$SRC" && npm ci --no-audit --no-fund >/dev/null && SIGNING_KEYCHAIN="$SIGNING_KEYCHAIN" ./macos/Scripts/build-macos-app.sh --dmg)
  DMG="$SRC/macos/build/PhoneHome-Mothership-$VERSION-macos.dmg"
  [[ -f "$DMG" ]] || fail "no DMG at $DMG"
  codesign -dvv "$DMG" 2>&1 | grep -qF "Authority=$IDENTITY" || fail "DMG is not signed with $IDENTITY"
  notarize "$DMG"
  xcrun stapler staple -q "$DMG"
  spctl -a -t open --context context:primary-signature "$DMG"
  cp "$DMG" "$OUT/"
  FILES+=("$OUT/$(basename "$DMG")")
fi

if [[ "$DO_ZIP" -eq 1 ]]; then
  echo "==> Terminal install zip (darwin-arm64)"
  ZIP_NAME="phonehome-mothership-v$VERSION-darwin-arm64.zip"
  (cd "$SRC" && OUT_DIR="$WORK/bundle" MOTHERSHIP_PLATFORM=darwin-arm64 ./deploy/build-mothership-bundle.sh >/dev/null)
  [[ -f "$WORK/bundle/$ZIP_NAME" ]] || fail "bundle build did not write $ZIP_NAME"
  mkdir -p "$WORK/unzipped"
  ditto -x -k "$WORK/bundle/$ZIP_NAME" "$WORK/unzipped"
  ROOT_DIR="$(find "$WORK/unzipped" -mindepth 1 -maxdepth 1 -type d | head -1)"
  [[ -n "$ROOT_DIR" ]] || fail "unexpected zip layout"
  signed=0
  while IFS= read -r -d '' f; do
    case "$(file -b "$f")" in
      Mach-O*executable* | Mach-O*bundle* | Mach-O*shared\ library* | Mach-O\ universal*)
        if [[ "$f" == */node/bin/node ]]; then
          codesign --force --keychain "$SIGNING_KEYCHAIN" --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$f"
        else
          codesign --force --keychain "$SIGNING_KEYCHAIN" --options runtime --timestamp --sign "$IDENTITY" "$f"
        fi
        signed=$((signed + 1))
        ;;
    esac
  done < <(find "$ROOT_DIR" -type f -print0)
  echo "    signed $signed Mach-O files"
  NODE_BIN="$(find "$ROOT_DIR" -path '*/node/bin/node' -type f | head -1)"
  [[ -n "$NODE_BIN" ]] || fail "no node binary in the bundle"
  codesign --verify --strict "$NODE_BIN"
  (cd "$WORK/unzipped" && ditto -c -k --keepParent "$(basename "$ROOT_DIR")" "$OUT/$ZIP_NAME")
  notarize "$OUT/$ZIP_NAME"
  FILES+=("$OUT/$ZIP_NAME")
fi

[[ "${#FILES[@]}" -gt 0 ]] || { echo "nothing built"; exit 0; }
if [[ "$DO_UPLOAD" -eq 0 ]]; then
  KEEP="$REPO/macos/build/notarized-$TAG"
  mkdir -p "$KEEP"
  cp "${FILES[@]}" "$KEEP/"
  echo "==> not uploaded; kept in $KEEP"
  exit 0
fi

echo "==> upload to $TAG"
gh release upload "$TAG" "${FILES[@]}" --clobber -R "$REPO_SLUG"
for f in "${FILES[@]}"; do
  name="$(basename "$f")"
  want="sha256:$(shasum -a 256 "$f" | cut -d' ' -f1)"
  have="$(gh api "repos/$REPO_SLUG/releases/tags/$TAG" --jq ".assets[] | select(.name==\"$name\") | .digest")"
  [[ "$have" == "$want" ]] || fail "$name on GitHub is $have, expected $want"
  echo "    $name ok ($want)"
done

# Release notes: say the Mac files are signed and notarized (older CI text told people
# to right-click → Open, which notarized builds don't need).
BODY="$(gh release view "$TAG" -R "$REPO_SLUG" --json body --jq .body)"
NOTE="The macOS DMG and the darwin-arm64 zip are signed with Developer ID and notarized by Apple."
OLD="If macOS says it can’t verify the developer, right-click the app → **Open** (one time only)."
if [[ "$BODY" != *"$NOTE"* ]]; then
  if [[ "$BODY" == *"$OLD"* ]]; then
    BODY="${BODY//"$OLD"/$NOTE}"
  else
    BODY="$BODY"$'\n\n'"$NOTE"
  fi
  printf '%s\n' "$BODY" > "$WORK/notes.md"
  gh release edit "$TAG" -R "$REPO_SLUG" --notes-file "$WORK/notes.md" >/dev/null
  echo "==> release notes updated"
fi
echo "==> done: $TAG macOS downloads are signed, notarized and published"
