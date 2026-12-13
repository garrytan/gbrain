#!/usr/bin/env bash
# Launch only after explicit GO at the final pushed head.
# Run this script with run_in_background=true and timeout_seconds=7200.
set +e
set -o pipefail
export PATH="$HOME/.bun/bin:$PATH"
: "${GBRAIN_VERIFY_MAX_PARALLEL:=1}"
: "${GBRAIN_VERIFY_TIMEOUT:=600}"
export GBRAIN_VERIFY_MAX_PARALLEL GBRAIN_VERIFY_TIMEOUT TMPDIR=/var/tmp
bun run verify > /var/tmp/c1/057/final-verify.log 2>&1
rc=$?
printf '\nFINAL_VERIFY_EXIT_CODE=%s\n' "$rc" >> /var/tmp/c1/057/final-verify.log
exit "$rc"
