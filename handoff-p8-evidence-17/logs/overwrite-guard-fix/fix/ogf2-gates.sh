#!/bin/bash
set -u
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
T=test/engine-parity/empty-overwrite-guard.test.ts
PG=postgresql://postgres:postgres@127.0.0.1:5442
export TMPDIR=/var/tmp/p8/tmp
# ---- untouched master 1cbb948a85 (test file copied in, uncommitted) ----
M=/var/tmp/p8/wt-m1cb; LM=/var/tmp/p8/logs/overwrite-guard-fix/master
cd $M; echo "master $(git rev-parse HEAD)"; git status --short
$CG $M "$C bun run rust:build > $LM/addon-build.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-m1cb.node"; echo "master build rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $LM/addon-build.log
sha256sum /var/tmp/p8/addons/p8-m1cb.node
PGURL=$PG/gbrain_test_p8g_d /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-m1cb.node $LM/parity-master.log $T > $LM/runner.log 2>&1; echo "master parity rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $LM/parity-master.log
# ---- fix on wt-ogf (uncommitted on ed60c9dda6) ----
W=/var/tmp/p8/wt-ogf; L=/var/tmp/p8/logs/overwrite-guard-fix/r2
cd $W; echo "head $(git rev-parse --short HEAD) (fix uncommitted)"; git diff --stat
$CG $W "cd rust && $C cargo test -p gbrain-store --lib pages::tests:: > $L/native-green-pages.log 2>&1"; echo "native-green pages rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED" $L/native-green-pages.log
$CG $W "cd rust && $C cargo test -p gbrain-store --lib js_trim > $L/native-green-jstrim.log 2>&1"; echo "js_trim rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED|^test " $L/native-green-jstrim.log
$CG $W "cd rust && $C cargo test -p gbrain-store --lib link_queries:: > $L/native-green-linkq.log 2>&1"; echo "link_queries rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED" $L/native-green-linkq.log
$CG $W "cd rust && $C cargo test -p gbrain-store --test pages > $L/native-green-it-pages.log 2>&1"; echo "it pages rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED" $L/native-green-it-pages.log
$CG $W "$C bun run rust:build > $L/addon-build.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ogf2.node"; echo "build rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build.log
PGURL=$PG/gbrain_test_p8g_e /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ogf2.node $L/parity-green.log $T > $L/runner-green.log 2>&1; echo "parity-green rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-green.log
cp rust/crates/gbrain-store/src/pages.rs /var/tmp/p8/ogf2-pages.fixed
trap 'cp /var/tmp/p8/ogf2-pages.fixed /var/tmp/p8/wt-ogf/rust/crates/gbrain-store/src/pages.rs' EXIT
python3 - <<'PY'
p='rust/crates/gbrain-store/src/pages.rs'
s=open(p).read()
a='    crate::pg_input::js_trim(text).is_empty()'
assert s.count(a)==1; open(p,'w').write(s.replace(a,'    text.trim().is_empty()'))
PY
echo "revert:"; git diff --stat
$CG $W "cd rust && $C cargo test -p gbrain-store --lib pages::tests::the_empty_overwrite_guard_trims_like_javascript > $L/native-revert.log 2>&1"; echo "native-revert rc=$?"; grep -aE "Compiling gbrain-store|test result|panicked" $L/native-revert.log
$CG $W "$C bun run rust:build > $L/addon-build-rev.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ogf2-rev.node"; echo "build-rev rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build-rev.log
cp /var/tmp/p8/ogf2-pages.fixed rust/crates/gbrain-store/src/pages.rs; trap - EXIT
echo "restored:"; git diff --stat
PGURL=$PG/gbrain_test_p8g_f /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ogf2-rev.node $L/parity-revert.log $T > $L/runner-revert.log 2>&1; echo "parity-revert rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-revert.log
$CG $W "cd rust && cargo fmt -p gbrain-store --check > $L/fmt.log 2>&1"; echo "fmt rc=$?"
$CG $W "cd rust && $C cargo clippy -p gbrain-store -p gbrain-napi --all-targets --all-features --locked -- -D warnings > $L/clippy.log 2>&1"; echo "clippy rc=$?"; grep -aE "^error|^warning" $L/clippy.log | sort | uniq -c
node rust/scripts/check-store-boundaries.mjs > $L/store-boundaries.log 2>&1; echo "store-boundaries rc=$?"; tail -1 $L/store-boundaries.log
bun test test/rust-engine-store-boundaries.test.ts > $L/store-boundary-tests.log 2>&1; echo "store-boundary tests rc=$?"; grep -aE "^\s*[0-9]+ (pass|fail)" $L/store-boundary-tests.log
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $L/tsc.log 2>&1; echo "tsc rc=$?"
git status --short
