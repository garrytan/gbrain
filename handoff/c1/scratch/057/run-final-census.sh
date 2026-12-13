#!/usr/bin/env bash
# Launch only after explicit GO and after final verify outcome is recorded.
# Preserves the entire raw process output in final-census.log; never replace it.
set +e
set -o pipefail
export PATH="$HOME/.bun/bin:$PATH"
raw=/var/tmp/c1/057/final-census.log
run_census() {
  set -euo pipefail
  {
    bash scripts/ci-census-tests.sh
    printf '%s\n' \
      test/engine-parity/c1-carry-revision-tokens.test.ts \
      test/engine-parity/c1-carry-retrieval-state.test.ts \
      test/engine-parity/c1-carry-doctor-soak.test.ts \
      test/c1-doctor-crasher-evidence.test.ts \
      test/c1-doctor-falseok-evidence.test.ts \
      test/c1-doctor-git-evidence.test.ts \
      test/c1-doctor-shared-evidence.test.ts \
      test/engine-parity/c1-doctor-served-routes.test.ts
  } | LC_ALL=C sort -u > /var/tmp/c1/057/final-census-files.txt
  printf 'CENSUS_FILE_COUNT=%s\n' "$(wc -l < /var/tmp/c1/057/final-census-files.txt)"
  unset DATABASE_URL GBRAIN_DATABASE_URL GBRAIN_SHARD_WEIGHTS_DIR
  . scripts/lib/test-env.sh
  ensure_pglite_snapshot census
  sed 's#^#./#' /var/tmp/c1/057/final-census-files.txt | xargs -n 100000 -x bun test --timeout=120000 --max-concurrency=4
}
run_census >"$raw" 2>&1
rc=$?
printf '\nFINAL_CENSUS_EXIT_CODE=%s\n' "$rc" >>"$raw"
tail -80 "$raw"
exit "$rc"
