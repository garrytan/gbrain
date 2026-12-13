#!/bin/bash
set -u
D=/var/tmp/p8/logs/rawvalue/r2fix
PG=postgresql://postgres:postgres@127.0.0.1:5442
C="env CARGO_TARGET_DIR=/var/tmp/p8/wt-raw/rust/target CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_PROFILE_TEST_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
F=/var/tmp/p8/wt-r2fix; R=/var/tmp/p8/wt-r2fix-red
SEG=test/engine-parity/segmented-body.test.ts; EDGE=test/engine-parity/edge-inputs.test.ts
# 1. parity red at 26563e050b (pre-feature Rust, p8-routing.node)
cd $R && PGURL=$PG/gbrain_test_r2fixred /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-routing.node $D/parity-red-26563e.log $SEG; echo "parity-red-26563e rc=$?"
# 2. parity pre-fix / revert-red: final tree tests with the fd1b9af1c8 Rust (p8-floatrt.node = baca2c625e product)
cd $F && PGURL=$PG/gbrain_test_r2fixpre /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-floatrt.node $D/parity-prefix-floatrt.log $SEG $EDGE; echo "parity-prefix rc=$?"
# 3. parity green at c21919d7b1
cd $F && PGURL=$PG/gbrain_test_r2fixg /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-r2fix.node $D/parity-green.log $SEG $EDGE; echo "parity-green rc=$?"
cd $F && PGURL=$PG/gbrain_test_r2fixpce /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-r2fix.node $D/pce-alone.log test/engine-parity/pce-shared-helpers.test.ts; echo "pce rc=$?"
# 4. native revert-red at the final head
cd $F && git diff baca2c625e c21919d7b1 -- rust > /var/tmp/p8/r2fix.patch && git apply -R /var/tmp/p8/r2fix.patch
(cd rust && flock /var/tmp/p8/cargo.lock $C bash -c 'cargo clean -p gbrain-store; cargo test -p gbrain-store --lib part8_r2_') > $D/native-revert-red.log 2>&1; echo "revert-native rc=$?"; grep -aE 'FAILED|test result' $D/native-revert-red.log
git apply /var/tmp/p8/r2fix.patch; git diff --quiet c21919d7b1 && echo "restored clean" || echo "RESTORE MISMATCH"
# 5. CI rust checks at the final head
(cd rust && cargo fmt --check) > $D/fmt.log 2>&1; echo "fmt rc=$?"
(cd rust && flock /var/tmp/p8/cargo.lock $C bash -c 'cargo clean -p gbrain-store -p gbrain-napi -p gbrain-sim; cargo clippy --all-targets --all-features --locked -- -D warnings') > $D/clippy.log 2>&1; echo "clippy rc=$?"
(flock /var/tmp/p8/cargo.lock $C cargo test --manifest-path rust/Cargo.toml --locked -- --format=pretty --color=never) > $D/workspace-final.log 2>&1; echo "workspace-final rc=$?"; grep -aE '^\s+Running|test result' $D/workspace-final.log
(flock /var/tmp/p8/cargo.lock env CARGO_TARGET_DIR=/var/tmp/p8/bench-target CARGO_INCREMENTAL=0 cargo test --manifest-path rust/bench/Cargo.toml --locked -- --format=pretty --color=never) > $D/bench-crate-final.log 2>&1; echo "bench-crate rc=$?"; grep -aE 'test result' $D/bench-crate-final.log
bun scripts/ci-rust-coverage.ts > $D/ci-rust-coverage.log 2>&1; echo "ci-rust-coverage rc=$?"
# 6. workspace baseline at 26563e050b (no float_roundtrip, no fix) to name changed tests
(cd $R && flock /var/tmp/p8/cargo.lock $C bash -c 'cargo clean -p gbrain-store -p gbrain-napi -p gbrain-sim; cargo test --manifest-path rust/Cargo.toml --locked -- --format=pretty --color=never') > $D/workspace-base-26563e.log 2>&1; echo "workspace-base rc=$?"; grep -aE 'test result' $D/workspace-base-26563e.log
# 7. static gates at the final head
cd $F && flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $D/tsc.log 2>&1; echo "tsc rc=$?"
bun run check:regen-all > $D/regen.log 2>&1; echo "regen rc=$?"; git status --short
# 8. parse benchmark, same binaries and method: 3 alternating runs, 7 samples x 100 parses each
: > $D/bench-rerun.log; for i in 1 2 3; do echo "before run $i: $(/var/tmp/p8/bench-before)" >> $D/bench-rerun.log; echo "after run $i: $(/var/tmp/p8/bench-after)" >> $D/bench-rerun.log; done
python3 - $D/bench-rerun.log <<'PY' | tee -a $D/bench-rerun.log
import re,sys,statistics
b=[];a=[]
for line in open(sys.argv[1]):
    m=re.search(r'samples_ms=\[(.*)\]',line)
    if m: (b if line.startswith('before') else a).extend(float(x) for x in m.group(1).split(','))
mb,ma=statistics.median(b),statistics.median(a)
print(f"n_before={len(b)} n_after={len(a)} median_before_ms={mb:.6f} median_after_ms={ma:.6f} delta_pct={100*(ma-mb)/mb:.4f}")
PY
# 9. end-to-end getPage timing, pre-feature Rust vs final Rust, same test file, two alternations
cp /var/tmp/p8/zz-getpage-timing.test.ts $F/test/engine-parity/zz-getpage-timing.test.ts
for i in 1 2; do for pair in "pre p8-routing" "final p8-r2fix"; do read -r n a <<< "$pair"
  docker exec p8-pg-pin psql -U postgres -qc "drop database if exists gbrain_test_r2fixtime" -qc "create database gbrain_test_r2fixtime" >/dev/null; docker exec p8-pg-pin psql -U postgres -d gbrain_test_r2fixtime -qc 'create extension if not exists vector'
  PGURL=$PG/gbrain_test_r2fixtime /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/$a.node $D/timing-$n-$i.log test/engine-parity/zz-getpage-timing.test.ts > /dev/null; grep -a 'TIMING' $D/timing-$n-$i.log | sed "s/^/$n run $i: /"; done; done | tee $D/timing-summary.log
rm -f $F/test/engine-parity/zz-getpage-timing.test.ts; git -C $F status --short; echo ALL-DONE
