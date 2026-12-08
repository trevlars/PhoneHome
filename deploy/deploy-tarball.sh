#!/usr/bin/env bash
# Write to stdout the tar stream that deploy/proxmox-rsync.sh extracts into
# /opt/kids-landline on the Mothership CT.
#
# The stream holds only files git tracks (commits plus anything staged) that
# exist in the working tree, minus the trees the CT never uses. Untracked and
# gitignored files are never shipped. They used to be: local credentials
# (mobile/scripts/asc.env, the Play service-account key,
# deploy/storefront.local.env), provisioning profiles, IPAs, logs and editor
# files rode along and stayed on the CT, because extraction never deletes.
# Anything stray under web/src was also published, since the CT's web build
# copies every file there into web/public.
#
# A new file in a lab experiment (PHONEHOME_DEPLOY_DIRTY=1) ships once it is
# staged with `git add`.
#
# The release bundle (deploy/build-mothership-bundle.sh) and the macOS app
# stage (macos/Scripts/stage-mothership-resources.sh) build from this stream
# too, passing more --exclude options to leave out the trees they do not ship.
#
# usage: deploy/deploy-tarball.sh <repo-root> [--exclude <pattern>]... > tree.tar
set -euo pipefail

root="${1:?usage: $0 <repo-root> [--exclude <pattern>]...}"
shift
cd "$root"

# No macOS AppleDouble (._*) entries in the stream.
export COPYFILE_DISABLE=1

# Exclusions come before -T: GNU tar applies them only to names that follow.
# Native and desktop trees are not needed on the CT and once made the stream
# so large that SSH broke mid-tar. Favicons live under web/src and are copied
# to web/public by the web build, so do not exclude *.png / *.ico / favicon*.
git ls-files -z --cached |
  while IFS= read -r -d '' f; do
    if [[ -e "$f" || -L "$f" ]]; then printf '%s\0' "$f"; fi
  done |
  tar -c -f - \
    --exclude .git \
    --exclude .cursor \
    --exclude node_modules \
    --exclude data \
    --exclude macos \
    --exclude 'mobile/build' \
    --exclude 'mobile/ios' \
    --exclude 'mobile/app-store' \
    --exclude 'mobile/android/.gradle' \
    --exclude 'mobile/android/build' \
    --exclude 'mobile/android/app/build' \
    --exclude 'mobile/android/local.properties' \
    --exclude 'mobile/android/app/google-services.json' \
    --exclude '*.mobileprovision' \
    --exclude '**/node_modules' \
    --exclude '**/data' \
    --exclude '**/DerivedData' \
    --exclude '**/._*' \
    --exclude '._*' \
    "$@" \
    --null -T -
