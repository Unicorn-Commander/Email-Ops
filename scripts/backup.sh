#!/usr/bin/env bash
# =============================================================================
# Email-Ops - DB backup (your-host). Covers BOTH stacks: internal + prod.
#   usage: backup.sh <internal|prod>
# Logical pg_dump (custom format) as the OWNER role (BYPASSRLS, captures every
# workspace's rows - the NOBYPASSRLS app role would dump nothing under live RLS),
# verified restorable, rotated locally, pushed off-box to Garage. Mirrors the
# customer-ops/majiks backup idiom. Secrets referenced by env-var name only.
# NOTE: message BODIES live in James, not here - this protects app state
# (workspaces, memberships, mailbox_accounts, message metadata, cleanup batches,
# archive refs). James is backed up separately.
# =============================================================================
set -euo pipefail

STACK="${1:-}"
case "$STACK" in
  internal) CONTAINER="email-ops-postgres";      S3_PREFIX="internal" ;;
  prod)     CONTAINER="email-ops-prod-postgres"; S3_PREFIX="prod" ;;
  *) echo "usage: $0 <internal|prod>"; exit 2 ;;
esac
DB_NAME="emailops"
DB_USER="email_ops_admin"     # OWNER role (BYPASSRLS)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Off-box S3/Garage config (bucket, endpoint, key) - mode-600, gitignored.
# shellcheck source=/dev/null
[ -f "${SCRIPT_DIR}/.backup.env" ] && { set -a; . "${SCRIPT_DIR}/.backup.env"; set +a; }
# Fleet encryption lib (P-00084/00956ffc): dumps leave this script only as
# AES-256 .dump.gpg. Passphrase /home/deploy/.fleet-backup-pass; escrow:
# Vaultwarden "UC fleet - DB backup passphrase (your-prod-host+your-host)".
# shellcheck source=/dev/null
source "${BACKUP_LIB:-/home/deploy/backup-lib.sh}"

BACKUP_DIR="${EMAIL_OPS_BACKUP_DIR:-/home/deploy/backups/email-ops-db/${S3_PREFIX}}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
KEEP_MIN=3
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_FILE="${BACKUP_DIR}/emailops_${TS}.dump"
LOG_PREFIX="[email-ops-backup:${S3_PREFIX}]"
log(){ echo "$(date '+%Y-%m-%d %H:%M:%S') ${LOG_PREFIX} $*"; }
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

command -v docker >/dev/null 2>&1 || fail "docker not on PATH"
docker inspect "${CONTAINER}" >/dev/null 2>&1 || fail "container ${CONTAINER} not found"
mkdir -p "${BACKUP_DIR}"

log "pg_dump ${DB_NAME} (role ${DB_USER}) from ${CONTAINER} (encrypted)..."
# dump_encrypted verifies per run: full decrypt (gpg MDC) + pg_restore --list
# in the db container. Unverified output is deleted and the run fails.
if ! dump_encrypted "email-ops-${S3_PREFIX}" "${CONTAINER}" "${BACKUP_DIR}" "${DB_USER}" "${DB_NAME}" "emailops_${TS}.dump"; then
  fail "encrypted dump failed"
fi
BACKUP_FILE="${DUMP_ENCRYPTED_ARTIFACT}"
log "dump OK: ${BACKUP_FILE} ($(du -h "${BACKUP_FILE}" | cut -f1))"

# A local dump is only eligible for rotation once a copy is confirmed OFF-DEVICE
# in THIS run. Garage is "off-box" but lives on your-host itself (CHANGELOG.md), so
# it is NOT off-device; only the rsync to your-prod-host is. Every configured copy is
# attempted regardless of the other's result; rotation runs ONLY when the rsync
# off-device copy succeeds. Any configured copy that fails is logged as an ERROR
# and exits non-zero AFTER all attempts, with rotation skipped.
GARAGE_FAILED=0
RSYNC_OK=0
RSYNC_FAILED=0
RSYNC_CONFIGURED=0

# Off-box push to Garage (aws-cli container joins unicorn-network to reach it).
if [ -n "${BACKUP_S3_BUCKET:-}" ] && [ -n "${BACKUP_S3_ENDPOINT:-}" ] \
   && [ -n "${BACKUP_S3_ACCESS_KEY_ID:-}" ] && [ -n "${BACKUP_S3_SECRET_ACCESS_KEY:-}" ]; then
  KEY="${S3_PREFIX}/$(basename "${BACKUP_FILE}")"
  if docker run --rm --network "${BACKUP_S3_NETWORK:-unicorn-network}" \
        -e AWS_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID}" \
        -e AWS_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY}" \
        -e AWS_DEFAULT_REGION="${BACKUP_S3_REGION:-us-east-1}" \
        -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required \
        -v "${BACKUP_DIR}:/backups:ro" amazon/aws-cli:latest \
        s3 cp "/backups/$(basename "${BACKUP_FILE}")" "s3://${BACKUP_S3_BUCKET}/${KEY}" \
           --endpoint-url "${BACKUP_S3_ENDPOINT}" >/dev/null 2>&1; then
    log "off-box Garage push OK -> s3://${BACKUP_S3_BUCKET}/${KEY}"
  else
    log "ERROR: off-box Garage push failed (local dump retained)"
    GARAGE_FAILED=1
  fi
else
  log "off-box Garage target not configured - skipped"
fi

# --- Genuine off-DEVICE copy: rsync to your-prod-host over Tailscale ------------------
if [ -n "${BACKUP_OFFSITE_SSH:-}" ]; then
  RSYNC_CONFIGURED=1
  DEST="${BACKUP_OFFSITE_DIR:-/home/deploy/backups/email-ops-offsite}/${S3_PREFIX}"
  if ssh -o BatchMode=yes -o ConnectTimeout=10 "${BACKUP_OFFSITE_SSH}" "mkdir -p ${DEST}" 2>/dev/null \
     && rsync -aq -e "ssh -o BatchMode=yes -o ConnectTimeout=10" "${BACKUP_FILE}" "${BACKUP_OFFSITE_SSH}:${DEST}/" 2>/dev/null; then
    log "off-device copy OK -> ${BACKUP_OFFSITE_SSH}:${DEST}/"
    RSYNC_OK=1
  else
    log "ERROR: off-device rsync failed (local + garage copies retained)"
    RSYNC_FAILED=1
  fi
fi

# --- Decide: any configured copy failed -> non-zero exit, no rotation -----------
FAILED_TARGETS=""
if [ "${GARAGE_FAILED}" -eq 1 ]; then FAILED_TARGETS="garage"; fi
if [ "${RSYNC_FAILED}" -eq 1 ]; then
  if [ -n "${FAILED_TARGETS}" ]; then FAILED_TARGETS="${FAILED_TARGETS}+rsync"; else FAILED_TARGETS="rsync"; fi
fi
if [ -n "${FAILED_TARGETS}" ]; then
  fail "off-device copy failed (${FAILED_TARGETS}); rotation skipped (local backups retained)"
fi

# --- Rotation: only after a successful genuine off-device (rsync) copy ----------
if [ "${RSYNC_CONFIGURED}" -eq 0 ]; then
  log "WARNING: no off-device target: rotation skipped (local backups retained)"
elif [ "${RSYNC_OK}" -eq 1 ]; then
  DEL="$(rotate "${BACKUP_DIR}" 'emailops_*.dump' 'emailops_*.dump.gpg')"
  if [ "${DEL}" -gt 0 ]; then log "rotated ${DEL} old dump(s)"; fi
fi
log "done. $(find "${BACKUP_DIR}" \( -name 'emailops_*.dump' -o -name 'emailops_*.dump.gpg' \) | wc -l | tr -d ' ') local dump(s) retained"
