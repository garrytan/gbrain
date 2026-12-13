#!/bin/bash
set -u
W=/var/tmp/p8/wt-ak; cd $W
L=/var/tmp/p8/logs/addon-key-fix
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
PG=postgresql://postgres:postgres@127.0.0.1:5442
T=test/engine-parity/part8-addon-key.test.ts
REL="test/engine-parity/claim-lifecycle-direct.test.ts test/engine-parity/effect-claim-stamp-direct.test.ts test/engine-parity/effect-settle-direct.test.ts test/engine-parity/journal-group-direct.test.ts test/engine-parity/journal-receipt-reads-direct.test.ts test/engine-parity/lane-claim-direct.test.ts test/engine-parity/page-purge-journal-direct.test.ts test/engine-parity/remirror-effects-direct.test.ts test/engine-parity/sync-admission-direct.test.ts test/engine-parity/sync-routing-job-admission-direct.test.ts test/engine-parity/worktree-admission-direct.test.ts test/engine-parity/persistence.test.ts test/engine-parity/retained-sources-direct.test.ts test/engine-parity/checkpoint-validation-direct.test.ts"
export TMPDIR=/var/tmp/p8/tmp
echo "head $(git rev-parse --short HEAD), fix uncommitted"; git diff --stat
# ---- green ----
$CG $W "$C bun run rust:build > $L/addon-build.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ak.node"; echo "build rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build.log
PGURL=$PG/gbrain_test_p8k_d /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ak.node $L/parity-green.log $T > $L/runner-green.log 2>&1; echo "parity-green rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-green.log
PGURL=$PG/gbrain_test_p8k_e /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ak.node $L/parity-related.log $REL > $L/runner-related.log 2>&1; echo "parity-related rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-related.log
# ---- revert: fix reversed in the working tree, then restored ----
git apply -R /var/tmp/p8/ak-fix.patch || exit 3
trap 'cd /var/tmp/p8/wt-ak && git apply /var/tmp/p8/ak-fix.patch' EXIT
echo "revert tree:"; git diff --stat
$CG $W "$C bun run rust:build > $L/addon-build-rev.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ak-rev.node"; echo "build-rev rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build-rev.log
git apply /var/tmp/p8/ak-fix.patch; trap - EXIT
echo "restored:"; git diff --stat; cmp <(git diff) /var/tmp/p8/ak-fix.patch && echo restored-identical
PGURL=$PG/gbrain_test_p8k_b /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ak-rev.node $L/parity-revert.log $T > $L/runner-revert.log 2>&1; echo "parity-revert rc=$?"; grep -aE "=== TOTAL|rust arm" $L/parity-revert.log
$CG $W "cd rust && $C cargo test -p gbrain-store > $L/native-store-all.log 2>&1"; echo "store-all rc=$?"; grep -aE "Compiling gbrain-store" $L/native-store-all.log; awk '/test result:/{for(i=1;i<=NF;i++){if($i=="passed;")p+=$(i-1);if($i=="failed;")f+=$(i-1)}} END{print "passed="p" failed="f}' $L/native-store-all.log; grep -aE "^test .* FAILED$|^---- " $L/native-store-all.log | head
$CG $W "cd rust && cargo fmt -p gbrain-store --check > $L/fmt.log 2>&1"; echo "fmt rc=$?"
$CG $W "cd rust && $C cargo clippy -p gbrain-store -p gbrain-napi --all-targets --all-features --locked -- -D warnings > $L/clippy.log 2>&1"; echo "clippy rc=$?"; grep -aE "^error|^warning|-->" $L/clippy.log | head
node rust/scripts/check-store-boundaries.mjs > $L/store-boundaries.log 2>&1; echo "store-boundaries rc=$?"; tail -1 $L/store-boundaries.log
bun test test/rust-engine-store-boundaries.test.ts > $L/store-boundary-tests.log 2>&1; echo "store-boundary tests rc=$?"; grep -aE "^\s*[0-9]+ (pass|fail)" $L/store-boundary-tests.log
bun run check:module-size > $L/module-size.log 2>&1; echo "module-size rc=$?"
bun run check:function-size > $L/function-size.log 2>&1; echo "function-size rc=$?"
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $L/tsc.log 2>&1; echo "tsc rc=$?"
git status --short
