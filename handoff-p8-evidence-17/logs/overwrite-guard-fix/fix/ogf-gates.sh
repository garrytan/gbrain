#!/bin/bash
set -u
W=/var/tmp/p8/wt-ogf; cd $W
L=/var/tmp/p8/logs/overwrite-guard-fix
CG=/var/tmp/p8/scripts/cg.sh
C="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
T=test/engine-parity/empty-overwrite-guard.test.ts
echo "head $(git rev-parse --short HEAD) (fix uncommitted)"; git diff --stat
$CG $W "cd rust && $C cargo test -p gbrain-store --lib pages::tests:: > $L/native-green-pages.log 2>&1"; echo "native-green pages rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED|trims_like" $L/native-green-pages.log
$CG $W "cd rust && $C cargo test -p gbrain-store --lib link_queries::tests::js_trim > $L/native-green-jstrim.log 2>&1"; echo "js_trim rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED" $L/native-green-jstrim.log
$CG $W "cd rust && $C cargo test -p gbrain-store --test pages > $L/native-green-it-pages.log 2>&1"; echo "it pages rc=$?"; grep -aE "Compiling gbrain-store|test result|FAILED" $L/native-green-it-pages.log
$CG $W "bun run rust:build > $L/addon-build.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ogf.node"; echo "build rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build.log
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8g_a /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ogf.node $L/parity-green.log $T > $L/runner-green.log 2>&1; echo "parity-green rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-green.log
cp rust/crates/gbrain-store/src/pages.rs /var/tmp/p8/ogf-pages.fixed
trap 'cp /var/tmp/p8/ogf-pages.fixed /var/tmp/p8/wt-ogf/rust/crates/gbrain-store/src/pages.rs' EXIT
python3 - <<'PY'
p='rust/crates/gbrain-store/src/pages.rs'
s=open(p).read()
a='    crate::link_queries::js_trim(text).is_empty()'
assert s.count(a)==1; open(p,'w').write(s.replace(a,'    text.trim().is_empty()'))
PY
echo "revert:"; git diff --stat
$CG $W "cd rust && $C cargo test -p gbrain-store --lib pages::tests::the_empty_overwrite_guard_trims_like_javascript > $L/native-revert.log 2>&1"; echo "native-revert rc=$?"; grep -aE "Compiling gbrain-store|test result|panicked" $L/native-revert.log
$CG $W "bun run rust:build > $L/addon-build-rev.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-ogf-rev.node"; echo "build-rev rc=$?"; grep -aE "Compiling gbrain-(store|napi)" $L/addon-build-rev.log
cp /var/tmp/p8/ogf-pages.fixed rust/crates/gbrain-store/src/pages.rs; trap - EXIT
echo "restored:"; git diff --stat
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8g_b /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-ogf-rev.node $L/parity-revert.log $T > $L/runner-revert.log 2>&1; echo "parity-revert rc=$?"; grep -aE "=== TOTAL|rust arm|\(fail\)" $L/parity-revert.log
$CG $W "cd rust && cargo fmt -p gbrain-store --check > $L/fmt.log 2>&1"; echo "fmt rc=$?"
$CG $W "cd rust && $C cargo clippy -p gbrain-store -p gbrain-napi --all-targets --all-features --locked -- -D warnings > $L/clippy.log 2>&1"; echo "clippy rc=$?"; grep -aE "^error|^warning" $L/clippy.log | sort | uniq -c
bun run check:regen-all > $L/regen.log 2>&1; echo "regen rc=$?"
git status --short
