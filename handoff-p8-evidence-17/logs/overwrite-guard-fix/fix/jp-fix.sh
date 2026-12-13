#!/bin/bash
# jsonb_param fix gates on paths2 (fix uncommitted at HEAD c5df818e3f). Touch-safe via cg.sh.
set -u
W=/var/tmp/p8/wt-paths2; cd $W
L=/var/tmp/p8/logs/rawvalue/paths2-jp
PG=postgresql://postgres:postgres@127.0.0.1:5442
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_PROFILE_TEST_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
ADDON=rust/target/addon/gbrain_engine.linux-x64-glibc.node
PAR="test/engine-parity/page-purge-journal-direct.test.ts test/engine-parity/claim-lifecycle-direct.test.ts test/engine-parity/lane-claim-direct.test.ts test/engine-parity/persistence.test.ts"
echo "head $(git rev-parse --short HEAD)"; git status --short
git diff -- rust/crates/gbrain-store/src/persistence.rs > /var/tmp/p8/jp-fix.patch
echo "== fix patch"; cat /var/tmp/p8/jp-fix.patch
# 1. addon at the fix
$CG $W "$C bun run rust:build > $L/addon-fix-build.log 2>&1"; rc=$?; echo "addon fix rc=$rc"; grep -a "Compiling gbrain-store" $L/addon-fix-build.log
[ $rc -eq 0 ] && cp $ADDON /var/tmp/p8/addons/p8-jp.node || { echo BUILD-FAIL; exit 1; }
PGURL=$PG/gbrain_test_p8j_a /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-jp.node $L/parity-fix-green.log $PAR; echo "parity fix rc=$?"
# addon-key's red cases with the paths2 addon (runs from the addon-key worktree)
(cd /var/tmp/p8/wt-ak && PGURL=$PG/gbrain_test_p8j_c /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-jp.node $L/addon-key-with-jp.log test/engine-parity/part8-addon-key.test.ts); echo "addon-key with jp rc=$?"
# 2. revert only the fix hunk, rebuild, run red, restore
git apply -R /var/tmp/p8/jp-fix.patch; echo "reverted dirty=$(git status --short -- rust/crates/gbrain-store/src/persistence.rs | wc -l)"
$CG $W "$C bun run rust:build > $L/addon-rev-build.log 2>&1"; rc=$?; echo "addon rev rc=$rc"; grep -a "Compiling gbrain-store" $L/addon-rev-build.log
[ $rc -eq 0 ] && cp $ADDON /var/tmp/p8/addons/p8-jp-rev.node
git apply /var/tmp/p8/jp-fix.patch
git diff --quiet -- rust/crates/gbrain-store/src/persistence.rs && echo "RESTORE MISMATCH" || echo "fix restored"
PGURL=$PG/gbrain_test_p8j_b /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-jp-rev.node $L/parity-fix-revert.log test/engine-parity/page-purge-journal-direct.test.ts; echo "parity revert rc=$?"
# 3. native store all, fmt, clippy
$CG $W "cd rust && $C cargo test -p gbrain-store --no-fail-fast > $L/native-store-all.log 2>&1"; echo "store-all rc=$?"; grep -a "Compiling gbrain-store" $L/native-store-all.log; grep -aE 'test result: FAILED|^test .* FAILED$' $L/native-store-all.log; grep -aE 'test result' $L/native-store-all.log | awk '{p+=$4; f+=$6} END {print "store total passed="p" failed="f}'
(cd rust && cargo fmt --all -- --check) > $L/fmt.log 2>&1; echo "fmt rc=$?"
$CG $W "cd rust && $C cargo clippy -p gbrain-store -p gbrain-napi --all-targets --all-features --locked -- -D warnings > $L/clippy.log 2>&1"; echo "clippy rc=$?"; grep -aE '^(warning|error)' $L/clippy.log | sort | uniq -c; grep -aE -A3 '^error' $L/clippy.log | grep -a -- '-->' | sort | uniq
# 4. static gates
flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $L/tsc.log 2>&1; echo "tsc rc=$?"
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
git status --short
echo ALL-DONE
