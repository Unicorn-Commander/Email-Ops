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
# docker: `inspect` always OK; `run` (the Garage aws-cli push) honors
# STUB_DOCKER_RUN_FAIL so a test can force the Garage copy to fail.
printf '#!/bin/sh\ncase "$1" in\n inspect) exit 0;;\n run) printf DATA; exit "${STUB_DOCKER_RUN_FAIL:-0}";;\n *) exit 0;;\nesac\n' > "${BIN}/docker"
printf '#!/bin/sh\nexit "${STUB_SSH_FAIL:-0}"\n'   > "${BIN}/ssh"
# rsync: records that it ran (STUB_RSYNC_MARKER) then honors STUB_RSYNC_FAIL.
printf '#!/bin/sh\n[ -n "${STUB_RSYNC_MARKER:-}" ] && : > "${STUB_RSYNC_MARKER}"\nexit "${STUB_RSYNC_FAIL:-0}"\n' > "${BIN}/rsync"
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
# backup.sh with BOTH copies configured (Garage off-box + rsync off-device).
# Garage runs on your-host (not off-device), so rotation must hinge on rsync alone.
echo "== backup.sh (Garage + rsync) =="
export BACKUP_S3_BUCKET="emailops-backups"
export BACKUP_S3_ENDPOINT="http://garage.your-host.example.com:3900"
export BACKUP_S3_ACCESS_KEY_ID="GK_test_key"
export BACKUP_S3_SECRET_ACCESS_KEY="GK_test_secret"

echo "[a] Garage OK + rsync unset -> exit 0, NO file deleted"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
( unset BACKUP_OFFSITE_SSH; STUB_DOCKER_RUN_FAIL=0 EMAIL_OPS_BACKUP_DIR="${BDIR}" \
    bash "${SCRIPTS}/backup.sh" internal >"${WORK}/g_a.log" 2>&1 )
rc=$?
check "$([ "${rc}" -eq 0 ] && echo yes || echo no)" "exit 0 when Garage OK and rsync unset (rc=${rc})"
check "$([ "$(old_present "${BDIR}")" -eq 5 ] && echo yes || echo no)" "no dump deleted with no off-device copy (Garage only)"
if grep -q "no off-device target: rotation skipped" "${WORK}/g_a.log"; then ok "WARNING: no off-device target logged"; else no "WARNING: no off-device target logged"; fi

echo "[b] Garage fail + rsync OK -> rsync still runs, exit non-zero, nothing deleted"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
RSYNC_MARKER="${WORK}/rsync_ran_b"; rm -f "${RSYNC_MARKER}"
STUB_DOCKER_RUN_FAIL=1 STUB_RSYNC_FAIL=0 STUB_RSYNC_MARKER="${RSYNC_MARKER}" \
  EMAIL_OPS_BACKUP_DIR="${BDIR}" bash "${SCRIPTS}/backup.sh" internal >"${WORK}/g_b.log" 2>&1
rc=$?
check "$([ -e "${RSYNC_MARKER}" ] && echo yes || echo no)" "rsync still attempted after Garage failure"
check "$([ "${rc}" -ne 0 ] && echo yes || echo no)" "exit non-zero when a configured copy (Garage) failed (rc=${rc})"
check "$([ "$(old_present "${BDIR}")" -eq 5 ] && echo yes || echo no)" "no dump deleted when Garage failed"
if grep -q "ERROR" "${WORK}/g_b.log"; then ok "logs ERROR naming the failed copy"; else no "logs ERROR naming the failed copy"; fi

echo "[c] Garage OK + rsync OK -> rotation runs (newest 3 kept)"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
STUB_DOCKER_RUN_FAIL=0 STUB_RSYNC_FAIL=0 EMAIL_OPS_BACKUP_DIR="${BDIR}" \
  bash "${SCRIPTS}/backup.sh" internal >"${WORK}/g_c.log" 2>&1
rc=$?
check "$([ "${rc}" -eq 0 ] && echo yes || echo no)" "exit 0 when both copies succeed (rc=${rc})"
check "$([ -e "${BDIR}/emailops_OLD5.dump" ] && echo yes || echo no)" "newest old dump kept despite age"
check "$([ ! -e "${BDIR}/emailops_OLD1.dump" ] && echo yes || echo no)" "oldest dump rotated away"
check "$([ ! -e "${BDIR}/emailops_OLD2.dump" ] && echo yes || echo no)" "2nd-oldest rotated (new dump + OLD5 + OLD4 = newest 3)"

echo "[d] Garage OK + rsync fail -> exit non-zero, nothing deleted"
rm -rf "${BDIR}"; seed "${BDIR}" emailops_OLD 5
STUB_DOCKER_RUN_FAIL=0 STUB_RSYNC_FAIL=1 EMAIL_OPS_BACKUP_DIR="${BDIR}" \
  bash "${SCRIPTS}/backup.sh" internal >"${WORK}/g_d.log" 2>&1
rc=$?
check "$([ "${rc}" -ne 0 ] && echo yes || echo no)" "exit non-zero when off-device rsync failed (rc=${rc})"
check "$([ "$(old_present "${BDIR}")" -eq 5 ] && echo yes || echo no)" "no dump deleted when rsync failed"
if grep -q "ERROR" "${WORK}/g_d.log"; then ok "logs ERROR on rsync failure"; else no "logs ERROR on rsync failure"; fi

# ===========================================================================
echo
echo "RESULT: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
