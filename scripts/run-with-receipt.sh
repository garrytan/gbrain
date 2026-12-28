#!/usr/bin/env bash
# scripts/run-with-receipt.sh — run one named `bun test` invocation and record
# its executed-test receipt (X2) when GBRAIN_TEST_RECEIPT_DIR is set.
#
# CI jobs that call `bun test` directly (the slow lanes, Tier 1, Tier 2, the
# JSONB parity guard) go through this wrapper so every bun invocation leaves a
# receipt like the runner scripts do. Receipt format and consumers:
# scripts/lib/test-env.sh (receipts_init) and scripts/ci-executed-counts.ts.
#
# Usage:
#   bash scripts/run-with-receipt.sh <lane> <tag> -- bun [--no-env-file] test --timeout=N [args] <files...>
#
# <lane> names the identity lane (unit, slow, tier1, ...); <tag> must be unique
# per invocation inside that lane. Test files are the *.test.ts arguments.
# GBRAIN_TEST_RECEIPT_ARM sets the receipt's arm, so matrix cells that run the
# same lane and file (one per OpenClaw version) stay separate identities.
# Without GBRAIN_TEST_RECEIPT_DIR the command runs unchanged. Exit code: the
# command's.

set -euo pipefail

bun_flag=""
if [ "${5:-}" = "--no-env-file" ]; then
  bun_flag=--no-env-file
  set -- "$1" "$2" "$3" "$4" "${@:6}"
fi
if [ "$#" -lt 5 ] || [ "$3" != "--" ] || [ "$4" != "bun" ] || [ "$5" != "test" ]; then
  echo "usage: bash scripts/run-with-receipt.sh <lane> <tag> -- bun [--no-env-file] test --timeout=N [args] <files...>" >&2
  exit 2
fi
lane="$1"
tag="$2"
shift 4

cd "$(dirname "$0")/.."
GBRAIN_TEST_RECEIPT_LANE="$lane"
arm="${GBRAIN_TEST_RECEIPT_ARM:-}"
unset GBRAIN_TEST_RECEIPT_ARM
. scripts/lib/test-env.sh
receipts_init "$lane" || exit 2

shift
files=()
has_timeout=0
for arg in "$@"; do
  case "$arg" in
    *.test.ts) files+=("${arg#./}") ;;
    --timeout|--timeout=*) has_timeout=1 ;;
  esac
done
if [ "$has_timeout" = "0" ]; then
  echo "run-with-receipt: pass an explicit --timeout (scripts/check-bun-test-timeout.sh explains why)" >&2
  exit 2
fi
if [ "${#files[@]}" -eq 0 ]; then
  echo "run-with-receipt: no *.test.ts file arguments; a receipt needs the files the invocation runs" >&2
  exit 2
fi

receipt_begin primary "$tag" "" "" "$arm" "${files[@]}"
rc=0
if [ -n "${TEST_RECEIPT_DIR:-}" ]; then
  GBRAIN_TEST_PERF_RECEIPT_DIR="$TEST_RECEIPT_DIR" bun $bun_flag test ${RECEIPT_ARGS[@]+"${RECEIPT_ARGS[@]}"} "$@" || rc=$?  # "$@" carries --timeout (refused above otherwise)
else
  bun $bun_flag test ${RECEIPT_ARGS[@]+"${RECEIPT_ARGS[@]}"} "$@" || rc=$?  # "$@" carries --timeout (refused above otherwise)
fi
receipt_end "$rc"
exit "$rc"
