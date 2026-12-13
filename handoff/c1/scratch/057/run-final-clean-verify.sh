#!/usr/bin/env bash
# Owner-authorized final aggregate; preserves all prior verification logs.
set +e
set -o pipefail
export PATH="$HOME/.bun/bin:$PATH"
export GBRAIN_VERIFY_MAX_PARALLEL=1 GBRAIN_VERIFY_TIMEOUT=600 TMPDIR=/var/tmp
bun run verify > /var/tmp/c1/057/final-clean-verify.log 2>&1
rc=$?
printf '\nFINAL_CLEAN_VERIFY_EXIT_CODE=%s\n' "$rc" >> /var/tmp/c1/057/final-clean-verify.log
exit "$rc"
