#!/usr/bin/env bash
# Weekly proof that the PhoneHome backups restore (docs/hosting.md).
#
# Restores the newest vzdump archive of the PhoneHome and FreePBX containers into a
# throwaway container, checks the data inside, then destroys the copy. The copy is
# never started: it would take the real container's address. Its network is removed
# right after the restore all the same.
#
# Writes the result to $PHONEHOME_RESTORE_TEST_STATE for phonehome-watch, which
# alerts when it failed or is more than 8 days old. Prints counts and archive names
# only, never family data.
#
# Env (from /etc/phonehome/*.env): PHONEHOME_CT, FREEPBX_CT.
# Optional: PHONEHOME_RESTORE_TEST_ID (default 998), PHONEHOME_RESTORE_TEST_STORAGE
# (default local-lvm), PHONEHOME_RESTORE_TEST_STATE.
set -euo pipefail

PHONEHOME_CT="${PHONEHOME_CT:?PHONEHOME_CT is required}"
FREEPBX_CT="${FREEPBX_CT:?FREEPBX_CT is required}"
TEMP_ID="${PHONEHOME_RESTORE_TEST_ID:-998}"
STORAGE="${PHONEHOME_RESTORE_TEST_STORAGE:-local-lvm}"
STATE="${PHONEHOME_RESTORE_TEST_STATE:-/var/lib/phonehome/restore-test.json}"
WORK=""
RESTORED=""
RESULTS=()

exec 9>/run/lock/phonehome-restore-test.lock
flock -n 9 || { echo "another restore test is running"; exit 0; }

cleanup() {
  if [[ -n "$RESTORED" ]]; then
    pct unmount "$TEMP_ID" >/dev/null 2>&1 || true
    pct destroy "$TEMP_ID" --purge 1 >/dev/null 2>&1 || echo "WARNING: could not destroy temporary container $TEMP_ID"
    RESTORED=""
  fi
  if [[ -n "$WORK" ]]; then
    rm -rf "$WORK"
    WORK=""
  fi
}
trap cleanup EXIT

# Newest successful archive for a container, from its vzdump log.
newest_archive() {
  local ctid="$1" log="/var/log/vzdump/lxc-$1.log"
  [[ -f "$log" ]] || return 1
  grep -q "Finished Backup of VM $ctid" "$log" || return 1
  grep -q "ERROR:" "$log" && return 1
  sed -nE "s/.*creating vzdump archive '([^']+)'.*/\1/p" "$log" | tail -1
}

json_escape() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"; }

record() { # ct ok archive detail
  RESULTS+=("{\"ct\": \"$1\", \"ok\": $2, \"archive\": $(json_escape "$3"), \"detail\": $(json_escape "$4")}")
  echo "CT $1: $([[ "$2" == true ]] && echo ok || echo FAILED) — $4"
}

restore_copy() { # archive; sets ROOT or RESTORE_ERR
  ROOT=""
  RESTORE_ERR=""
  if ! pvesh get /cluster/nextid --vmid "$TEMP_ID" >/dev/null 2>&1; then
    RESTORE_ERR="ID $TEMP_ID is in use; refusing to touch it"
    return 1
  fi
  # The ID was free, so anything at it from here on is this script's copy.
  RESTORED=1
  local err
  if ! err="$(pct restore "$TEMP_ID" "$1" --storage "$STORAGE" --unique 1 2>&1 >/dev/null)"; then
    RESTORE_ERR="pct restore: $(printf '%s' "$err" | tail -1)"
    return 1
  fi
  # Never let the copy start or reach the network.
  local nets
  nets="$(pct config "$TEMP_ID" | sed -nE 's/^(net[0-9]+):.*/\1/p' | paste -sd, -)"
  if [[ -n "$nets" ]]; then pct set "$TEMP_ID" --delete "$nets" >/dev/null; fi
  pct set "$TEMP_ID" --onboot 0 --description "PhoneHome restore test, deleted after the check" >/dev/null
  pct mount "$TEMP_ID" >/dev/null
  ROOT="/var/lib/lxc/$TEMP_ID/rootfs"
  [[ -d "$ROOT" ]] || { RESTORE_ERR="mount path missing"; return 1; }
}

check_phonehome() { # rootfs -> detail, nonzero on failure
  local root="$1" db="$1/var/lib/kids-landline/kids-landline.db" ok
  [[ -f "$db" ]] || { echo "family database missing"; return 1; }
  # Open a copy so SQLite applies the WAL the backup caught, as a real restore would.
  cp -p "$db" "$WORK/db"
  [[ -f "$db-wal" ]] && cp -p "$db-wal" "$WORK/db-wal"
  ok="$(sqlite3 "$WORK/db" 'PRAGMA integrity_check;' 2>&1 | head -1)"
  [[ "$ok" == ok ]] || { echo "family database integrity check: $ok"; return 1; }
  local households lines
  households="$(sqlite3 "$WORK/db" 'SELECT count(*) FROM households;')"
  lines="$(sqlite3 "$WORK/db" 'SELECT count(*) FROM lines;')"
  [[ "$households" -ge 1 ]] || { echo "family database has no households"; return 1; }
  local control="$root/var/lib/phonehome-control/control.db"
  if [[ -f "$control" ]]; then
    cp -p "$control" "$WORK/control"
    [[ -f "$control-wal" ]] && cp -p "$control-wal" "$WORK/control-wal"
    ok="$(sqlite3 "$WORK/control" 'PRAGMA integrity_check;' 2>&1 | head -1)"
    [[ "$ok" == ok ]] || { echo "control database integrity check: $ok"; return 1; }
  fi
  local rev="unknown"
  [[ -f "$root/opt/kids-landline/DEPLOYED_REVISION" ]] && rev="$(cut -d' ' -f1 "$root/opt/kids-landline/DEPLOYED_REVISION")"
  echo "databases intact: $households households, $lines lines, revision $rev"
}

# Whether a file exists inside the restored tree. FreePBX links some configs with
# absolute targets, which on the host would point outside the copy.
in_root() { # root path
  local root="$1" p="$2" i t
  for i in 1 2 3 4 5 6; do
    if [[ -L "$root$p" ]]; then
      t="$(readlink "$root$p")"
      if [[ "$t" == /* ]]; then p="$t"; else p="$(dirname "$p")/$t"; fi
    else
      [[ -s "$root$p" ]]
      return
    fi
  done
  return 1
}

check_freepbx() { # rootfs -> detail, nonzero on failure
  local root="$1" f d
  for f in /etc/freepbx.conf /etc/asterisk/asterisk.conf /etc/asterisk/extensions.conf /etc/asterisk/pjsip.conf; do
    in_root "$root" "$f" || { echo "missing $f"; return 1; }
  done
  for d in asterisk asteriskcdrdb; do
    [[ -n "$(ls -A "$root/var/lib/mysql/$d" 2>/dev/null)" ]] || { echo "FreePBX database $d missing"; return 1; }
  done
  echo "FreePBX config and databases present"
}

for ctid in "$PHONEHOME_CT" "$FREEPBX_CT"; do
  archive="$(newest_archive "$ctid" || true)"
  if [[ -z "$archive" || ! -f "$archive" ]]; then
    record "$ctid" false "" "no successful backup archive found"
    continue
  fi
  name="$(basename "$archive")"
  if ! restore_copy "$archive"; then
    record "$ctid" false "$name" "restore failed: $RESTORE_ERR"
    cleanup
    continue
  fi
  # Database copies go here; cleanup removes the dir whatever happens.
  WORK="$(mktemp -d /var/tmp/phonehome-restore-test.XXXXXX)"
  chmod 700 "$WORK"
  if [[ "$ctid" == "$PHONEHOME_CT" ]]; then
    detail="$(check_phonehome "$ROOT")" && ok=true || ok=false
  else
    detail="$(check_freepbx "$ROOT")" && ok=true || ok=false
  fi
  record "$ctid" "$ok" "$name" "$detail"
  cleanup
done

all=true
for r in "${RESULTS[@]}"; do [[ "$r" == *'"ok": false'* ]] && all=false; done
mkdir -p "$(dirname "$STATE")"
tmp="$STATE.tmp"
printf '{"at": %s, "ok": %s, "results": [%s]}\n' "$(date +%s)" "$all" "$(IFS=,; echo "${RESULTS[*]}")" > "$tmp"
mv "$tmp" "$STATE"
[[ "$all" == true ]]
