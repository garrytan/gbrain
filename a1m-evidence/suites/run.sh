#!/usr/bin/env bash
# Swap/carry Bun suites at the a1m head: PGLite lane (DATABASE_URL unset) then PG lane.
# Each file runs in its own process; rc per file goes to <lane>.tsv.
set -u
W=/var/tmp/managed2/a1m
E=/var/tmp/managed2/a1m-evidence/suites
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:$PATH
cd $W
# wait for the cargo jobs in the a1m target to finish (clippy/deny chain)
while pgrep -f "cargo-target/a1m" >/dev/null; do sleep 15; done
start=$(date +%s)
nice -n 5 bun run rust:build > $E/addon-build.txt 2>&1
echo "rc=$? secs=$(( $(date +%s)-start ))" >> $E/addon-build.txt
ADDON=$(ls $W/rust/target/addon/gbrain_engine.*.node | head -1)
echo "addon=$ADDON" >> $E/addon-build.txt
export GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_REQUIRE_RUST_ADDON=1
files=$(ls test/engine-swap-*.test.ts test/upgrade-post-swap-imports.test.ts test/rust-engine-*.test.ts test/shadow-*.test.ts test/rust-cli-*.test.ts 2>/dev/null)
parity=$(ls test/engine-parity/*.test.ts)
run_lane() {
  lane=$1; shift
  mkdir -p $E/$lane; : > $E/$lane.tsv
  for f in "$@"; do
    out=$E/$lane/$(echo $f | tr '/' '_').txt
    s=$(date +%s)
    timeout 900 nice -n 5 bun test "$f" > "$out" 2>&1 < /dev/null
    rc=$?
    p=$(grep -E "^ *[0-9]+ pass" "$out" | awk '{print $1}' | tail -1)
    fl=$(grep -E "^ *[0-9]+ fail" "$out" | awk '{print $1}' | tail -1)
    sk=$(grep -E "^ *[0-9]+ skip" "$out" | awk '{print $1}' | tail -1)
    printf "%s\t%s\tpass=%s\tfail=%s\tskip=%s\tsecs=%s\n" "$f" "$rc" "${p:-0}" "${fl:-0}" "${sk:-0}" "$(( $(date +%s)-s ))" >> $E/$lane.tsv
  done
}
( unset DATABASE_URL GBRAIN_TEST_ALLOW_DATABASE_URL; run_lane pglite $files )
( unset DATABASE_URL GBRAIN_TEST_ALLOW_DATABASE_URL; export GBRAIN_TEST_RUST_ARM=1; run_lane pglite-parity-rust $parity )
( export DATABASE_URL=postgresql://postgres:postgres@localhost:55432/gbrain_test_a1m GBRAIN_TEST_ALLOW_DATABASE_URL=1; run_lane pg $files )
( export DATABASE_URL=postgresql://postgres:postgres@localhost:55432/gbrain_test_a1m GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1; run_lane pg-parity-rust $parity )
echo done > $E/ALLDONE
