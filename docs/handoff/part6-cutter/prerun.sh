#!/usr/bin/env bash
# Pre-run part 6 test files on rust-engine/main (PGLite + Rust arms; no Postgres). One bun process per file, 6 at once.
set -uo pipefail
cd /var/tmp/p6/rmain
export GBRAIN_RUST_ENGINE_ADDON=/var/tmp/p6/rmain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
export GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1
unset DATABASE_URL
out=/var/tmp/p6/prerun; mkdir -p "$out"
files=$(grep -v '^$' /var/tmp/p6/p6-tests.txt); [ -n "$files" ] || exit 1
run() { f=$1; log=/var/tmp/p6/prerun/$(echo "$f" | tr '/' '_').log; timeout 600 bun test --timeout=60000 "$f" > "$log" 2>&1; echo "$? $f"; }
export -f run
printf '%s\n' $(grep -v '\.serial\.' /var/tmp/p6/p6-tests.txt) | xargs -P 6 -I{} bash -c 'run {}' > "$out/results.txt"
for f in $(grep '\.serial\.' /var/tmp/p6/p6-tests.txt); do run "$f" >> "$out/results.txt"; done
echo "files $(wc -l < $out/results.txt) failed $(grep -vc '^0 ' $out/results.txt)"
