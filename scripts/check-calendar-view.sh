#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" != "--offline" || "$#" -ne 1 ]]; then
  echo 'usage: check-calendar-view.sh --offline' >&2
  exit 2
fi

output=$(mktemp "${TMPDIR:-/tmp}/calendar-view.XXXXXX")
trap 'rm -f "$output"' EXIT
if ! npm --prefix frontend run test:components >"$output" 2>&1; then
  cat "$output"
  exit 1
fi
cat "$output"
if ! grep -Eq '^# tests [1-9][0-9]*$' "$output"; then
  echo 'Component harness ran zero tests.' >&2
  exit 1
fi
