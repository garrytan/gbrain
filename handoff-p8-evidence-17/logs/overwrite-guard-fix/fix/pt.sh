#!/bin/bash
# usage: pt.sh <addon> <out> <files...>  (parity run with rust arm; DB override via PGURL)
# Repo contract (scripts/run-serial-tests.sh): every *.serial.test.ts runs in its OWN bun
# process, because a top-level mock.module leaks into later files in the same process.
# Non-serial files share one process; each serial file gets its own process. Same log.
A=$1; O=$2; shift 2
DB="${PGURL:-postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_pin}"
run(){ DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 \
  GBRAIN_TEST_RUST_ENGINE_ADDON="$A" GBRAIN_RUST_ENGINE_ADDON="$A" timeout 1200 bun test --timeout=120000 "$@"; }
par=(); ser=()
for f in "$@"; do case "$f" in *.serial.test.ts) ser+=("$f");; *) par+=("$f");; esac; done
: > "$O"; rc=0; P=0; F=0
tally(){ local p f; p=$(grep -E '^\s*[0-9]+ pass' "$1" | tail -1 | awk '{print $1}'); f=$(grep -E '^\s*[0-9]+ fail' "$1" | tail -1 | awk '{print $1}'); P=$((P+${p:-0})); F=$((F+${f:-0})); }
if [ ${#par[@]} -gt 0 ]; then echo "=== process: ${#par[@]} non-serial files" >> "$O"; run "${par[@]}" > "$O.part" 2>&1; r=$?; [ $r -ne 0 ] && rc=$r; tally "$O.part"; cat "$O.part" >> "$O"; fi
for f in "${ser[@]}"; do echo "=== process: $f (serial, own process)" >> "$O"; run "$f" > "$O.part" 2>&1; r=$?; [ $r -ne 0 ] && rc=$r; tally "$O.part"; cat "$O.part" >> "$O"; done
rm -f "$O.part"; echo "=== TOTAL: $P pass, $F fail, rc=$rc (${#par[@]} shared + ${#ser[@]} serial processes)" >> "$O"
echo "rc=$rc"; grep -E '\(fail\)|rust arm\]|=== TOTAL' "$O" | head -40; exit $rc
