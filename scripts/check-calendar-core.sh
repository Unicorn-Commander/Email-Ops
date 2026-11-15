#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} != --offline || $# -ne 1 ]]; then
  echo 'usage: check-calendar-core.sh --offline' >&2
  exit 2
fi

cd "$(dirname "$0")/.."
if [[ ! -x backend/node_modules/.bin/jest || ! -x backend/node_modules/.bin/tsc || ! -x backend/node_modules/.bin/prisma ]]; then
  echo 'locked backend packages must be installed before offline checks' >&2
  exit 2
fi

mapfile -t wrong < <(find backend/src backend/test -type f -name 'calendar-*.test.ts' -print | sort)
if (( ${#wrong[@]} )); then
  printf 'calendar test naming error: use *.spec.ts: %s\n' "${wrong[@]}" >&2
  exit 2
fi
mapfile -t specs < <(find backend/src backend/test -type f -name 'calendar-*.spec.ts' -print | sort)
if (( ${#specs[@]} == 0 )); then
  echo 'no calendar-*.spec.ts suite found' >&2
  exit 2
fi

(cd backend && ./node_modules/.bin/prisma generate)
if ! npm --prefix backend run lint -- --no-fix; then
  echo 'backend lint reported the existing nonblocking backlog' >&2
fi
(cd backend && ./node_modules/.bin/tsc --noEmit -p tsconfig.json)
npm --prefix backend run test:unit -- --maxWorkers=4
for spec in "${specs[@]}"; do
  relative=${spec#backend/}
  if [[ $relative == *integration.spec.ts ]]; then
    continue
  fi
  npm --prefix backend run test:unit -- --maxWorkers=4 --runTestsByPath "$relative"
done

if printf '%s\n' "${specs[@]}" | grep -q 'integration\.spec\.ts$'; then
  if [[ -z ${TEST_DATABASE_URL:-} || $TEST_DATABASE_URL != *'host='* ||
        -z ${CALENDAR_MIGRATION_DATABASE_URL:-} || $CALENDAR_MIGRATION_DATABASE_URL != *'host='* ]]; then
    echo 'integration checks require explicit scratch PostgreSQL Unix-socket application and migration URLs' >&2
    exit 2
  fi
  (cd backend && DATABASE_URL="$CALENDAR_MIGRATION_DATABASE_URL" ./node_modules/.bin/prisma migrate deploy)
  TEST_DATABASE_URL="$CALENDAR_MIGRATION_DATABASE_URL" npm --prefix backend run test:integration -- --maxWorkers=2
  for spec in "${specs[@]}"; do
    if [[ $spec == *integration.spec.ts ]]; then
      npm --prefix backend run test:integration -- --maxWorkers=2 --runTestsByPath "${spec#backend/}"
    fi
  done
fi
git diff --check
