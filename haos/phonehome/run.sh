#!/usr/bin/with-contenv bashio
# shellcheck shell=bash
set -euo pipefail

DATA_DIR="${PHONEHOME_DATA_DIR:-/data/phonehome}"
mkdir -p "$DATA_DIR"

PUBLIC_URL="$(bashio::config 'public_base_url' || true)"

export DATA_DIR="$DATA_DIR"
export PHONEHOME_DATA_DIR="$DATA_DIR"
if [[ -n "$PUBLIC_URL" ]]; then
  export PUBLIC_BASE_URL="$PUBLIC_URL"
fi

bashio::log.info "Starting PhoneHome Mothership (data=${DATA_DIR})"
cd /opt/phonehome/server
exec node dist/index.js
