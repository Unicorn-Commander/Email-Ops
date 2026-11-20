#!/usr/bin/env bash
# =============================================================================
# James (MX) backup - your-host. The mail store: james-dev-postgres holds mailboxes
# + message blobs (whole DB ~9MB); james-dev/conf holds Sieve/keystore/config;
# james-dev-data volume holds runtime state. Logical pg_dump (custom, restorable)
# + tarballs, verified, rotated, pushed OFF-DEVICE to your-prod-host over Tailscale.
# =============================================================================
set -euo pipefail
# Fleet encryption lib (P-00084/00956ffc): the pg dump leaves this script only
# as AES-256 .dump.gpg. Passphrase /home/deploy/.fleet-backup-pass; escrow:
# Vaultwarden "UC fleet - DB backup passphrase (your-prod-host+your-host)".
# shellcheck source=/dev/null
source "${BACKUP_LIB:-/home/deploy/backup-lib.sh}"
TS="$(date +%Y%m%d-%H%M%S)"
DIR="${JAMES_BACKUP_DIR:-/home/deploy/backups/james}"
OFFSITE_SSH="deploy@your-prod-host"
OFFSITE_DIR="/home/deploy/backups/email-ops-offsite/james"
RETENTION_DAYS=14
KEEP_MIN=3
mkdir -p "${DIR}"
log(){ echo "$(date '+%Y-%m-%d %H:%M:%S') [james-backup] $*"; }
fail(){ log "ERROR: $*"; exit 1; }

# rotate <dir> <name-pattern>...: delete backups older than RETENTION_DAYS but
# ALWAYS keep the newest ${KEEP_MIN} local backups regardless of age. Prints the
# number deleted. Newest-first so the keep-floor is the most recent files.
rotate(){
  local dir="$1"; shift
  local -a expr=()
  local first=1 n
  for n in "$@"; do
    [ "${first}" -eq 1 ] || expr+=( -o )
    expr+=( -name "${n}" )
    first=0
  done
  local f kept=0 deleted=0
  while IFS= read -r f; do
    [ -n "${f}" ] || continue
    if [ "${kept}" -lt "${KEEP_MIN}" ]; then kept=$((kept+1)); continue; fi
    if [ -n "$(find "${f}" -mtime +"${RETENTION_DAYS}" -print 2>/dev/null)" ]; then
      rm -f "${f}" && deleted=$((deleted+1))
    fi
  done < <(find "${dir}" \( "${expr[@]}" \) -type f -printf '%T@ %p\n' 2>/dev/null | sort -rn | cut -d' ' -f2-)
  echo "${deleted}"
}

docker inspect james-dev-postgres >/dev/null 2>&1 || fail "james-dev-postgres not found"

# 1. Postgres dump (mailboxes + message blobs) - encrypted + verified by the
# lib (full decrypt MDC + pg_restore --list inside james-dev-postgres);
# user/db resolved from the container's POSTGRES_USER/POSTGRES_DB env.
if ! dump_encrypted "james-pg" "james-dev-postgres" "${DIR}" "" "" "james-pg_${TS}.dump"; then
  fail "encrypted pg dump failed"
fi
PGF="${DUMP_ENCRYPTED_ARTIFACT}"
log "pg dump OK: ${PGF} ($(du -h "${PGF}" | cut -f1))"

# 2. Config (Sieve scripts, keystores, mailetcontainer, etc.) - muut-owned bind mount
# Written to a hidden .partial name and gzip-verified (tar -tzf) before the
# rename, so a failed/interrupted tar can never leave a james-conf_<TS>.tar.gz
# for the off-device rsync below to ship. The dot-prefixed partial also cannot
# match the rsync glob (james-*_"${TS}".*) or the rotation find (-name 'james-*').
# An EXIT/INT/TERM trap removes the .partial if the script dies any other way
# (failed rename under set -e, SIGTERM mid-tar), so no orphan can persist
# forever past rotation.
CFGF="${DIR}/james-conf_${TS}.tar.gz"
CFGF_PARTIAL="${DIR}/.james-conf_${TS}.tar.gz.partial"
conf_partial_cleanup(){ [ -z "${CFGF_PARTIAL:-}" ] || rm -f "${CFGF_PARTIAL}"; return 0; }
trap conf_partial_cleanup EXIT
trap 'conf_partial_cleanup; exit 130' INT
trap 'conf_partial_cleanup; exit 143' TERM
if tar czf "${CFGF_PARTIAL}" --ignore-failed-read --exclude=jmxremote.password --exclude=jmxremote.access -C /home/deploy james-dev/conf 2>/dev/null \
   && tar -tzf "${CFGF_PARTIAL}" >/dev/null 2>&1; then
  # set -e: a failed rename exits non-zero here and the EXIT trap removes the
  # .partial, same as any other death; CFGF_PARTIAL is cleared only once the
  # rename has actually landed.
  mv "${CFGF_PARTIAL}" "${CFGF}"
  CFGF_PARTIAL=""
  log "conf tar OK ($(du -h "${CFGF}" | cut -f1))"
else
  rm -f "${CFGF_PARTIAL}"
  log "WARN: conf tar skipped (partial removed, never shipped)"
fi

# 3. Runtime data volume (sovereign mailbox store: message bodies + attachments).
# Tar it via a throwaway container (root INSIDE) streaming to stdout, so host-side
# root ownership on the docker volume can't block it - the old direct host-path tar
# ran as muut and silently skipped every backup with "perms". Output stays muut-owned.
DATAF="${DIR}/james-data_${TS}.tar.gz"
if docker run --rm -v james-dev-data:/data:ro alpine tar czf - -C /data . > "${DATAF}" 2>/dev/null \
   && [ -s "${DATAF}" ]; then
  log "data-volume tar OK ($(du -h "${DATAF}" | cut -f1))"
else
  rm -f "${DATAF}"; log "WARN: data-volume tar FAILED (docker/volume)"
fi

# 4. Off-DEVICE push to your-prod-host. Rotation is gated on this succeeding: a local
# backup is only eligible for deletion once a copy is confirmed off-device.
if ssh -o BatchMode=yes -o ConnectTimeout=10 "${OFFSITE_SSH}" "mkdir -p '${OFFSITE_DIR}'" 2>/dev/null \
   && rsync -aq --exclude='*.partial' -e "ssh -o BatchMode=yes -o ConnectTimeout=10" "${DIR}"/james-*_"${TS}".* "${OFFSITE_SSH}:${OFFSITE_DIR}/" 2>/dev/null; then
  log "off-device push OK -> ${OFFSITE_SSH}:${OFFSITE_DIR}/"
else
  fail "off-device push failed (local backups retained; rotation skipped)"
fi

# 5. Rotate - only reached after a successful off-device copy this run.
DEL="$(rotate "${DIR}" 'james-*')"
if [ "${DEL}" -gt 0 ]; then log "rotated ${DEL} old backup(s)"; fi
log "done. $(find "${DIR}" -name 'james-pg_*.dump*' | wc -l | tr -d ' ') pg dump(s) retained"
