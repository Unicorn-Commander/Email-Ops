#!/usr/bin/env bash
# =============================================================================
# backup-rotation-test.sh - guards the fail-closed backup rotation fix.
#
# Verifies, for BOTH scripts/james-backup.sh and scripts/backup.sh:
#   * off-device copy failure  -> script exits non-zero AND deletes nothing
#   * off-device copy success  -> old backups rotate BUT the newest 3 are kept
#   * (backup.sh) no off-device target -> rotation skipped, exit 0, nothing gone
#
# No network, no docker, no real off-device host: docker/ssh/rsync/tar are
# stubbed on PATH and the fleet encryption lib is stubbed via BACKUP_LIB.
# Run with: bash scripts/tests/backup-rotation-test.sh
# =============================================================================
# shellcheck disable=SC2016  # stub bodies must keep $1 / ${STUB_*} literal
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(cd "${HERE}/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/backup-rot-test.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT

BIN="${WORK}/bin"; mkdir -p "${BIN}"
STUB_LIB="${WORK}/backup-lib.sh"

# --- stub fleet encryption lib ---------------------------------------------
cat > "${STUB_LIB}" <<'EOF'
dump_encrypted(){
  local dir="$3" out="$6"
  printf 'DUMP' > "${dir}/${out}"
  DUMP_ENCRYPTED_ARTIFACT="${dir}/${out}"
  return 0
}
EOF

# --- stub external commands -------------------------------------------------
printf '#!/bin/sh\ncase "$1" in\n inspect) exit 0;;\n run) printf DATA; exit 0;;\n *) exit 0;;\nesac\n' > "${BIN}/docker"
printf '#!/bin/sh\nexit "${STUB_SSH_FAIL:-0}"\n'   > "${BIN}/ssh"
printf '#!/bin/sh\nexit "${STUB_RSYNC_FAIL:-0}"\n' > "${BIN}/rsync"
printf '#!/bin/sh\nexit 1\n'                        > "${BIN}/tar"
chmod +x "${BIN}/docker" "${BIN}/ssh" "${BIN}/rsync" "${BIN}/tar"
export PATH="${BIN}:${PATH}"
export BACKUP_LIB="${STUB_LIB}"

PASS=0; FAIL=0
ok(){ echo "  PASS: $*"; PASS=$((PASS+1)); }
no(){ echo "  FAIL: $*"; FAIL=$((FAIL+1)); }
check(){ if [ "$1" = yes ]; then ok "$2"; else no "$2"; fi; }

# seed <dir> <prefix> <count>: <count> backups all older than RETENTION_DAYS,
# named <prefix>1 (oldest) .. <prefix><count> (newest) by mtime.
seed(){
  local dir="$1" prefix="$2" count="$3" base ext n
  mkdir -p "${dir}"
  base=$(( $(date +%s) - 30*86400 ))
  ext="dump"
  n=1
  while [ "${n}" -le "${count}" ]; do
    touch -d "@$(( base + n*1000 ))" "${dir}/${prefix}${n}.${ext}"
    n=$((n+1))
  done
}
old_present(){ local d="$1" f n=0; for f in "${d}"/*OLD*; do [ -e "${f}" ] && n=$((n+1)); done; echo "${n}"; }

# ===========================================================================
echo "== james-backup.sh =="
JDIR="${WORK}/james"

echo "[failure] off-device rsync fails -> non-zero exit, nothing deleted"
rm -rf "${JDIR}"; seed "${JDIR}" james-pg_OLD 5
STUB_RSYNC_FAIL=1 JAMES_BACKUP_DIR="${JDIR}" bash "${SCRIPTS}/james-backup.sh" >"${WORK}/j1.log" 2>&1
rc=$?
check "$([ "${rc}" -ne 0 ] && echo yes || echo no)" "exit non-zero on off-device failure (rc=${rc})"
check "$([ "$(old_present "${JDIR}")" -eq 5 ] && echo yes || echo no)" "no backup deleted on off-device failure"
if grep -q "ERROR" "${WORK}/j1.log"; then ok "logs ERROR on off-device failure"; else no "logs ERROR on off-device failure"; fi

echo "[success] off-device rsync OK -> old rotate, newest 3 kept"
rm -rf "${JDIR}"; seed "${JDIR}" james-pg_OLD 5
STUB_RSYNC_FAIL=0 JAMES_BACKUP_DIR="${JDIR}" bash "${SCRIPTS}/james-backup.sh" >"${WORK}/j2.log" 2>&1
rc=$?
check "$([ "${rc}" -eq 0 ] && echo yes || echo no)" "exit zero on off-device success (rc=${rc})"
check "$([ -e "${JDIR}/james-pg_OLD5.dump" ] && echo yes || echo no)" "newest old backup kept despite age"
check "$([ ! -e "${JDIR}/james-pg_OLD1.dump" ] && echo yes || echo no)" "oldest backup rotated away"
check "$([ ! -e "${JDIR}/james-pg_OLD4.dump" ] && echo yes || echo no)" "4th-oldest rotated (only newest 3 survive)"

# ===========================================================================
echo "== backup.sh =="
BDIR="${WORK}/backup"
export BACKUP_OFFSITE_SSH="deploy@your-prod-host.example.com"
unset BACKUP_S3_BUCKET BACKUP_S3_ENDPOINT BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY

echo "[failure] off-device rsync fails -> non-zero exit, nothing deleted"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
STUB_RSYNC_FAIL=1 EMAIL_OPS_BACKUP_DIR="${BDIR}" bash "${SCRIPTS}/backup.sh" internal >"${WORK}/b1.log" 2>&1
rc=$?
check "$([ "${rc}" -ne 0 ] && echo yes || echo no)" "exit non-zero on off-device failure (rc=${rc})"
check "$([ "$(old_present "${BDIR}")" -eq 5 ] && echo yes || echo no)" "no dump deleted on off-device failure"
if grep -q "ERROR" "${WORK}/b1.log"; then ok "logs ERROR on off-device failure"; else no "logs ERROR on off-device failure"; fi

echo "[success] off-device rsync OK -> old rotate, newest 3 kept"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
STUB_RSYNC_FAIL=0 EMAIL_OPS_BACKUP_DIR="${BDIR}" bash "${SCRIPTS}/backup.sh" internal >"${WORK}/b2.log" 2>&1
rc=$?
check "$([ "${rc}" -eq 0 ] && echo yes || echo no)" "exit zero on off-device success (rc=${rc})"
check "$([ -e "${BDIR}/emailops_OLD5.dump" ] && echo yes || echo no)" "newest old dump kept despite age"
check "$([ -e "${BDIR}/emailops_OLD4.dump" ] && echo yes || echo no)" "2nd-newest old dump kept (newest 3 floor)"
check "$([ ! -e "${BDIR}/emailops_OLD1.dump" ] && echo yes || echo no)" "oldest dump rotated away"

echo "[local-only] no off-device target -> rotation skipped, exit 0, nothing deleted"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
( unset BACKUP_OFFSITE_SSH; EMAIL_OPS_BACKUP_DIR="${BDIR}" bash "${SCRIPTS}/backup.sh" internal >"${WORK}/b3.log" 2>&1 )
rc=$?
check "$([ "${rc}" -eq 0 ] && echo yes || echo no)" "exit zero when off-device not configured (rc=${rc})"
check "$([ "$(old_present "${BDIR}")" -eq 5 ] && echo yes || echo no)" "no dump deleted without an off-device copy"

# ===========================================================================
echo
echo "RESULT: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
