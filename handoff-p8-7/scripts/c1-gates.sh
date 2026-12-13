#!/bin/bash
set -u
W=/var/tmp/p8/wt-c1; cd $W
L=/var/tmp/p8/logs/c1
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
PG=postgresql://postgres:postgres@127.0.0.1:5442
export TMPDIR=/var/tmp/p8/tmp
echo "head $(git rev-parse --short HEAD), fix uncommitted"; git diff --stat
# ---- green already run: green-2.log (35/10) with p8-c1.node ----
# ---- revert: fix reversed in the working tree, then restored ----
git apply -R /var/tmp/p8/c1-fix.patch || exit 3
trap 'cd /var/tmp/p8/wt-c1 && git apply /var/tmp/p8/c1-fix.patch' EXIT
echo "revert tree:"; git diff --stat
$CG $W "$C bun run rust:build > $L/addon-build-rev.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-c1-rev.node"; echo "build-rev rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build-rev.log
git apply /var/tmp/p8/c1-fix.patch; trap - EXIT
echo "restored:"; git diff --stat; cmp <(git diff) /var/tmp/p8/c1-fix.patch && echo restored-identical
/var/tmp/p8/scripts/c1-run.sh /var/tmp/p8/addons/p8-c1-rev.node gbrain_test_c1v $L/revert.log > $L/revert.summary 2>&1; echo "parity-revert rc=$?"; grep -aE "=== TOTAL" $L/revert.log
$CG $W "cd rust && $C cargo test -p gbrain-store > $L/native-store-all.log 2>&1"; echo "store-all rc=$?"; grep -aE "Compiling gbrain-store" $L/native-store-all.log; awk '/test result:/{for(i=1;i<=NF;i++){if($i=="passed;")p+=$(i-1);if($i=="failed;")f+=$(i-1)}} END{print "passed="p" failed="f}' $L/native-store-all.log; grep -aE "^test .* FAILED$|^---- " $L/native-store-all.log | head
$CG $W "cd rust && $C cargo test -p gbrain-napi > $L/native-napi-all.log 2>&1"; echo "napi-all rc=$?"; awk '/test result:/{for(i=1;i<=NF;i++){if($i=="passed;")p+=$(i-1);if($i=="failed;")f+=$(i-1)}} END{print "passed="p" failed="f}' $L/native-napi-all.log; grep -aE "^test .* FAILED$" $L/native-napi-all.log | head
$CG $W "cd rust && cargo fmt -p gbrain-store -p gbrain-napi --check > $L/fmt.log 2>&1"; echo "fmt rc=$?"
$CG $W "cd rust && $C cargo clippy -p gbrain-store -p gbrain-napi --all-targets --all-features --locked -- -D warnings > $L/clippy.log 2>&1"; echo "clippy rc=$?"; grep -aE "^error|^warning|-->" $L/clippy.log | head
node rust/scripts/check-store-boundaries.mjs > $L/store-boundaries.log 2>&1; echo "store-boundaries rc=$?"; tail -1 $L/store-boundaries.log
bun test test/rust-engine-store-boundaries.test.ts > $L/store-boundary-tests.log 2>&1; echo "store-boundary tests rc=$?"; grep -aE "^\s*[0-9]+ (pass|fail)" $L/store-boundary-tests.log
bun run check:module-size > $L/module-size.log 2>&1; echo "module-size rc=$?"
bun run check:function-size > $L/function-size.log 2>&1; echo "function-size rc=$?"
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $L/tsc.log 2>&1; echo "tsc rc=$?"
git status --short
