#!/usr/bin/env bash
# =============================================================================
# james-backup-conf-tar-test.sh - guards the conf-tar atomicity fix in
# scripts/james-backup.sh (audits 6ea962ab/74423869): a failed or corrupt
# james-conf tar must NEVER leave a james-conf_<TS>.tar.gz behind and must
# NEVER be pushed off-device.
#
# Scenarios (tar stubbed on PATH):
#   [fail]     tar czf writes a partial file and exits non-zero
#   [corrupt]  tar czf exits 0 but the archive is not valid gzip
#   [ok]       tar czf produces a valid archive (control)
#   [mvfail]   tar succeeds but the rename (mv) fails (mv stubbed on PATH)
#   [sigterm]  tar czf sends SIGTERM to the script mid-creation (interrupted)
#
# Asserts in every failure scenario: exit 0 (WARN path continues), no
# james-conf_*.tar.gz, no leftover .partial, WARN logged, and the rsync
# invocation never names a james-conf or .partial file.
#
# No network, no docker, no real off-device host. docker/ssh/rsync/tar are
# stubbed on PATH; the fleet encryption lib is stubbed via BACKUP_LIB.
# Run with: bash scripts/tests/james-backup-conf-tar-test.sh
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(cd "${HERE}/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/jb-conf-tar-test.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT

BIN="${WORK}/bin"; mkdir -p "${BIN}"
STUB_LIB="${WORK}/backup-lib.sh"
REAL_MV="$(command -v mv)"

# --- stub fleet encryption lib ----------------------------------------------
cat > "${STUB_LIB}" <<'EOF'
dump_encrypted(){
  local dir="$3" out="$6"
  printf 'DUMP' > "${dir}/${out}"
  DUMP_ENCRYPTED_ARTIFACT="${dir}/${out}"
  return 0
}
EOF

# --- stub external commands ---------------------------------------------------
printf '#!/bin/sh\ncase "$1" in\n inspect) exit 0;;\n run) printf DATA;;\n *) exit 0;;\nesac\n' > "${BIN}/docker"
printf '#!/bin/sh\nexit 0\n' > "${BIN}/ssh"
# rsync: record every operand it was asked to push, then succeed.
printf '#!/bin/sh\nfor a in "$@"; do printf "%%s\\n" "$a" >> "${STUB_RSYNC_LOG}"; done\nexit 0\n' > "${BIN}/rsync"
# tar: `czf <out>` honors STUB_TAR_MODE (fail | corrupt | ok | sigterm);
# `-tzf <archive>` verifies with the real gzip, like the real tar -tzf would.
# sigterm simulates an interrupted creation: the partial is on disk and the
# script process is sent SIGTERM while tar is "running".
cat > "${BIN}/tar" <<'EOF'
#!/bin/sh
case "$1" in
  czf)
    out="$2"
    case "${STUB_TAR_MODE:-ok}" in
      fail)    printf 'PARTIAL-GARBAGE' > "${out}"; exit 1 ;;
      corrupt) printf 'not a gzip stream' > "${out}"; exit 0 ;;
      sigterm) printf 'PARTIAL-GARBAGE' > "${out}"; kill -TERM "${PPID}" 2>/dev/null; exit 0 ;;
      *)       printf 'CONF-CONTENT' | gzip -c > "${out}"; exit 0 ;;
    esac
    ;;
  -tzf) gzip -t "$2" >/dev/null 2>&1 ;;
  *) exit 0 ;;
esac
EOF
# mv: fails when STUB_MV_FAIL=1 (simulates a failed rename), else real mv.
printf '#!/bin/sh\nif [ "${STUB_MV_FAIL:-0}" = 1 ]; then echo "mv: stub: rename failed" >&2; exit 1; fi\nexec %s "$@"\n' "${REAL_MV}" > "${BIN}/mv"
chmod +x "${BIN}/docker" "${BIN}/ssh" "${BIN}/rsync" "${BIN}/tar" "${BIN}/mv"
export PATH="${BIN}:${PATH}"
export BACKUP_LIB="${STUB_LIB}"

PASS=0; FAIL=0
ok(){ echo "  PASS: $*"; PASS=$((PASS+1)); }
no(){ echo "  FAIL: $*"; FAIL=$((FAIL+1)); }
check(){ if [ "$1" = yes ]; then ok "$2"; else no "$2"; fi; }

# run_scenario <mode>: runs james-backup.sh with the tar stub in <mode>;
# sets RC, LOG (script output), RSYNC_LOG (operands rsync was given).
run_scenario(){
  local mode="$1" tag
  tag="$(echo "${mode}" | tr 'a-z' 'A-Z')"
  JDIR="${WORK}/james-${mode}"
  rm -rf "${JDIR}"
  RSYNC_LOG="${WORK}/rsync-${mode}.log"; rm -f "${RSYNC_LOG}"
  STUB_TAR_MODE="${mode}" STUB_MV_FAIL="${MODE_MV_FAIL:-0}" STUB_RSYNC_LOG="${RSYNC_LOG}" JAMES_BACKUP_DIR="${JDIR}" \
    bash "${SCRIPTS}/james-backup.sh" >"${WORK}/${mode}.log" 2>&1
  RC=$?; LOG="${WORK}/${mode}.log"; RSYNC_LOG="${RSYNC_LOG}"
}

# assert_no_ship: nothing conf-shaped exists locally or was handed to rsync.
assert_no_ship(){
  local label="$1"
  local n_conf n_partial n_push
  n_conf=0; for f in "${JDIR}"/james-conf_*.tar.gz; do [ -e "${f}" ] && n_conf=$((n_conf+1)); done
  n_partial=0; for f in "${JDIR}"/.james-conf_*.partial "${JDIR}"/*.partial; do [ -e "${f}" ] && n_partial=$((n_partial+1)); done
  # ignore rsync option args (e.g. --exclude=*.partial); count real operands only
  n_push="$(grep -v -e '^-' -e ':' "${RSYNC_LOG}" 2>/dev/null | grep -c -e 'james-conf' -e '\.partial' || true)"
  check "$([ "${n_conf}" -eq 0 ] && echo yes || echo no)" "${label}: no james-conf_*.tar.gz left behind"
  check "$([ "${n_partial}" -eq 0 ] && echo yes || echo no)" "${label}: no .partial file left behind"
  check "$([ "${n_push:-0}" -eq 0 ] && echo yes || echo no)" "${label}: rsync never given a conf or .partial file"
}

# ===========================================================================
echo "== james-backup.sh conf tar: failed tar =="
run_scenario fail
check "$([ "${RC}" -eq 0 ] && echo yes || echo no)" "WARN path continues, exit 0 (rc=${RC})"
assert_no_ship "fail"
if grep -q "WARN: conf tar skipped" "${LOG}"; then ok "logs WARN: conf tar skipped"; else no "logs WARN: conf tar skipped"; fi
if grep -q "off-device push OK" "${LOG}"; then ok "other artifacts still pushed (pg/data)"; else no "other artifacts still pushed (pg/data)"; fi

echo "== james-backup.sh conf tar: corrupt archive (tar exits 0, gzip -t fails) =="
run_scenario corrupt
check "$([ "${RC}" -eq 0 ] && echo yes || echo no)" "WARN path continues, exit 0 (rc=${RC})"
assert_no_ship "corrupt"
if grep -q "WARN: conf tar skipped" "${LOG}"; then ok "logs WARN: conf tar skipped"; else no "logs WARN: conf tar skipped"; fi

echo "== james-backup.sh conf tar: success (control) =="
run_scenario ok
check "$([ "${RC}" -eq 0 ] && echo yes || echo no)" "exit 0 on success (rc=${RC})"
check "$([ -e "$(ls "${JDIR}"/james-conf_*.tar.gz 2>/dev/null | head -1)" ] && echo yes || echo no)" "valid conf tar renamed into place"
check "$([ ! -e "$(ls "${JDIR}"/.james-conf_*.partial 2>/dev/null | head -1)" ] && echo yes || echo no)" "no .partial left after success"
if grep -q "james-conf" "${RSYNC_LOG}"; then ok "conf tar included in off-device push"; else no "conf tar included in off-device push"; fi

echo "== james-backup.sh conf tar: rename (mv) failure (ROUND 2, FINISHER-68) =="
MODE_MV_FAIL=1 run_scenario mvfail; MODE_MV_FAIL=0
check "$([ "${RC}" -ne 0 ] && echo yes || echo no)" "failed rename exits non-zero (rc=${RC})"
assert_no_ship "mvfail"
if [ ! -s "${RSYNC_LOG}" ]; then ok "nothing pushed after failed rename"; else no "nothing pushed after failed rename"; fi

echo "== james-backup.sh conf tar: SIGTERM during creation (ROUND 2, FINISHER-68) =="
run_scenario sigterm
check "$([ "${RC}" -ne 0 ] && echo yes || echo no)" "SIGTERM interrupts script, exit non-zero (rc=${RC})"
n_p=0; for f in "${JDIR}"/.james-conf_*.partial "${JDIR}"/*.partial; do [ -e "${f}" ] && n_p=$((n_p+1)); done
check "$([ "${n_p}" -eq 0 ] && echo yes || echo no)" "SIGTERM: no .partial left behind"
n_c=0; for f in "${JDIR}"/james-conf_*.tar.gz; do [ -e "${f}" ] && n_c=$((n_c+1)); done
check "$([ "${n_c}" -eq 0 ] && echo yes || echo no)" "SIGTERM: no james-conf_*.tar.gz left behind"

# ===========================================================================
echo
echo "RESULT: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
