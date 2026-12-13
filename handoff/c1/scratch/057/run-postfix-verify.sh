#!/usr/bin/env bash
# Owner-authorized post-fix aggregate. Do not reuse or overwrite final-verify.log.
set +e
set -o pipefail
export PATH="$HOME/.bun/bin:$PATH"
export GBRAIN_VERIFY_MAX_PARALLEL=1 GBRAIN_VERIFY_TIMEOUT=600 TMPDIR=/var/tmp
bun run verify > /var/tmp/c1/057/postfix-verify.log 2>&1
rc=$?
printf '\nPOSTFIX_VERIFY_EXIT_CODE=%s\n' "$rc" >> /var/tmp/c1/057/postfix-verify.log
exit "$rc"
