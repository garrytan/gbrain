#!/bin/bash
set -u
W=/var/tmp/p8/wt-c1; cd $W
L=/var/tmp/p8/logs/c1-rerun; mkdir -p $L
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
export TMPDIR=/var/tmp/p8/tmp
echo "head $(git rev-parse --short=10 HEAD)"; git status --short
sum() { awk '/test result:/{for(i=1;i<=NF;i++){if($i=="passed;")p+=$(i-1);if($i=="failed;")f+=$(i-1);if($i=="ignored;")g+=$(i-1)}} END{print "passed="p" failed="f" ignored="g}' "$1"; grep -aE "^test .* FAILED$" "$1"; }
$CG $W "$C bun run rust:build > $L/build.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-c1-head.node"; echo "build rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/build.log
/var/tmp/p8/scripts/c1-run.sh /var/tmp/p8/addons/p8-c1-head.node gbrain_test_c1h $L/parity.log > $L/parity.summary 2>&1; echo "parity rc=$?"; grep -a "=== TOTAL" $L/parity.log; echo "non-rust errors: $(grep -a '^error:' $L/parity.log | grep -vc '^error: \[rust\]')"
$CG $W "cd rust && $C cargo test -p gbrain-store > $L/store-all.log 2>&1"; echo "store-all rc=$?"; grep -a "Compiling gbrain-store" $L/store-all.log; sum $L/store-all.log
$CG $W "cd rust && $C cargo test -p gbrain-napi > $L/napi-all.log 2>&1"; echo "napi-all rc=$?"; sum $L/napi-all.log
node rust/scripts/check-store-boundaries.mjs > $L/store-boundaries.log 2>&1; echo "store-boundaries rc=$?"; tail -1 $L/store-boundaries.log
bun test test/rust-engine-store-boundaries.test.ts > $L/store-boundary-tests.log 2>&1; echo "store-boundary tests rc=$?"; grep -aE "^\s*[0-9]+ (pass|fail)" $L/store-boundary-tests.log; grep -a "(fail)" $L/store-boundary-tests.log | sort -u
bun run check:module-size > $L/module-size.log 2>&1; echo "module-size rc=$?"
bun run check:function-size > $L/function-size.log 2>&1; echo "function-size rc=$?"
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $L/tsc.log 2>&1; echo "tsc rc=$?"
git status --short
