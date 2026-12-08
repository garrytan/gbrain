#!/usr/bin/env bash
# Port of the old a1m-evidence/suites/run.sh (evidence branch 6c81b25513) to this machine.
# Usage: suites-run.sh <worktree> <evidence-dir> <pg-db> <pglite-start-row>
# Same lanes, globs, env and per-file command as the original; PGLite lane resumes at <pglite-start-row>.
set -u
W=$1; E=$2; DB=$3; START=${4:-1}
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:$PATH
cd $W
mkdir -p $E
ADDON=$(ls $W/rust/target/addon/gbrain_engine.*.node | head -1)
echo "addon=$ADDON sha=$(sha256sum $ADDON | cut -c1-16) head=$(git rev-parse HEAD)" > $E/addon.txt
export GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_REQUIRE_RUST_ADDON=1
files=$(ls test/engine-swap-*.test.ts test/upgrade-post-swap-imports.test.ts test/rust-engine-*.test.ts test/shadow-*.test.ts test/rust-cli-*.test.ts 2>/dev/null)
parity=$(ls test/engine-parity/*.test.ts)
pgfiles=$(echo "$files" | tail -n +$START)
run_lane() {
  lane=$1; shift
  mkdir -p $E/$lane; : >> $E/$lane.tsv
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
( unset DATABASE_URL GBRAIN_TEST_ALLOW_DATABASE_URL; run_lane pglite $pgfiles )
( unset DATABASE_URL GBRAIN_TEST_ALLOW_DATABASE_URL; export GBRAIN_TEST_RUST_ARM=1; run_lane pglite-parity-rust $parity )
( export DATABASE_URL=postgresql://postgres:postgres@localhost:55432/$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1; run_lane pg $files )
( export DATABASE_URL=postgresql://postgres:postgres@localhost:55432/$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1; run_lane pg-parity-rust $parity )
echo done > $E/ALLDONE
