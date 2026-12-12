#!/usr/bin/env bash
# Usage: gates.sh <worktree> <tag> [--no-verify]
# Runs part 8 gates; writes logs to /var/tmp/p8/logs/<tag>/ and a SUMMARY with rc per gate.
set -u
WT=${1:?worktree}; TAG=${2:?tag}; NOVERIFY=${3:-}
L=/var/tmp/p8/logs/$TAG; mkdir -p "$L"; : > "$L/SUMMARY"
cd "$WT" || exit 2
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
git -C "$WT" show origin/master:scripts/check-master-preserved.ts > /var/tmp/p8/mp-checker.ts
BR=$(git -C "$WT" branch --show-current)
run() { local name=$1; shift; ( "$@" ) > "$L/$name.log" 2>&1; local rc=$?; echo "$name $rc" >> "$L/SUMMARY"; }
run master-preserved bash -c "cd /var/tmp/p8 && bun --no-env-file /var/tmp/p8/mp-checker.ts --repo '$WT' --head HEAD --no-fetch --branch '$BR'"
run module-size bun run check:module-size
run function-size bun run check:function-size
run raw-sql-ratchet bun run check:engine-raw-sql-ratchet
run rust-ci-evidence bun test --timeout=60000 test/scripts/rust-ci-evidence.test.ts
run store-boundary node rust/scripts/check-store-boundaries.mjs
run store-boundary-tests bun test --timeout=60000 test/rust-engine-store-boundaries.test.ts
run postgres-lanes bun run check:postgres-lanes
run tsc flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck
if [ "$NOVERIFY" != "--no-verify" ]; then
  run verify env GBRAIN_VERIFY_TIMEOUT=600 bun run verify
  grep -E 'FAIL|✗|failed' "$L/verify.log" | grep -viE '^\s*$' | head -40 > "$L/verify-fails.txt"
fi
cat "$L/SUMMARY"
