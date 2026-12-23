# macOS Mothership (menu bar app)

The Mac install is a **menu bar app** shipped as a DMG — not shell scripts.

## What you get

- **PhoneHome Mothership.app** in `/Applications`
- **UFO icon** in the menu bar — like other server tools
- **Start at login** via System Settings (registered by the app)
- Opens **http://127.0.0.1:8787** for setup; config in `~/.phonehome/`
- **No Gatekeeper prompt**: release DMGs are signed with our Developer ID and notarized by Apple (see below)

## Install (parents)

1. Download **`PhoneHome-Mothership-*-macos.dmg`** from [GitHub Releases](https://github.com/trevlars/PhoneHome/releases)
2. Open the DMG → drag **PhoneHome Mothership** to **Applications**
3. Launch from Applications (if macOS asks: right-click → **Open**, once)
4. Click the **UFO icon** in the menu bar → **Preferences** → **DuckDNS** subdomain + token → **Test & apply** → **Save & restart**

HTTPS for phones (recommended):

1. Create a free hostname at [duckdns.org](https://www.duckdns.org)
2. Paste **subdomain** + **token** in Preferences → **Test & apply DuckDNS**
3. Forward your HTTPS port (default **8443**) to this Mac and terminate TLS in front of `:8787` (Caddy + Let’s Encrypt is the usual path)

Alternative (no router ports — URL may change with quick tunnels):

```bash
brew install cloudflared
cloudflared tunnel --url http://127.0.0.1:8787
```

Paste the `https://….trycloudflare.com` URL under **Other HTTPS URL** in Preferences.

## Build locally

```bash
brew install xcodegen
./macos/Scripts/build-macos-app.sh --dmg
open macos/build/PhoneHome-Mothership-*.dmg
```

Xcode builds the bundle unsigned, the server tree + Node.js are embedded, then the finished
app is signed with the best identity in your keychain: **Developer ID Application** →
**Apple Development** → **ad-hoc**. Ad-hoc builds launch fine (Apple silicon requires at least
that) but show Apple’s “unidentified developer” prompt once.

Version comes from `MOTHERSHIP_VERSION`, else the `vX.Y.Z` git tag on CI, else `package.json`.

## Release signing (maintainers)

The Developer ID key never goes to GitHub: no signing secrets are stored there, and CI never
attaches an unsigned Mac build to a release. Tag `v*` makes CI attach the Linux and Windows
bundles; the macOS DMG and the darwin-arm64 zip are built, signed and notarized on the
maintainer's Mac afterwards:

```bash
SIGNING_KEYCHAIN=path/to/signing.keychain-db \
NOTARY_API_KEY_PATH=path/to/AuthKey.p8 NOTARY_API_KEY_ID=… NOTARY_API_ISSUER=… \
  ./macos/Scripts/publish-notarized-mac.sh vX.Y.Z
```

The script builds both files from the tag, signs every Mach-O with the hardened runtime and a
timestamp, notarizes both, staples the DMG, uploads them to the release, checks GitHub's
sha256 against the local files, and updates the release notes.

- Keep the Developer ID identity in its own keychain and point `SIGNING_KEYCHAIN` at it.
  Do **not** add that keychain to the user keychain search list: an extra keychain there made
  every other identity's `codesign` on the Mac fail ("unable to build chain to self-signed root").
- The script refuses to run while another `xcodebuild` is running (one build at a time).
- CI's macOS jobs still build an ad-hoc DMG and zip as workflow artifacts, for testing only. To
  test the Mac build without tagging, run **macOS Mothership app** from the Actions tab.

## App icon

The UFO app icon and menu bar glyph are generated from `web/src/ufo.svg`:

```bash
pip3 install cairosvg pillow
python3 web/scripts/generate-icons.py
```

This also regenerates the rotary-phone web/iOS icons from `web/src/rotary-phone-source.svg`.

## Dev: run from Xcode without bundling

```bash
export PHONEHOME_DEV_ROOT="$PWD"
open macos/PhoneHomeMothership.xcodeproj
```

Uses system `node` and repo `deploy/phonehome-supervisor.mjs`.

## Legacy zip installer

The `.zip` + `.command` bundle remains for CI/Linux parity but is **deprecated on Mac** — use the DMG.
