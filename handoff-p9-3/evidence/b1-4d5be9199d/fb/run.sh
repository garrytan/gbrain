#!/bin/bash
# usage: run.sh <log> <pg|pglite|rust> files...   (pg = Postgres+Rust env; pglite = Rust env only)
log=$1; arm=$2; shift 2
cd ${WT:-/var/tmp/p9/wt-fb}
A=/var/tmp/p9/addon-part9.node
[ -n "$ADDON" ] && A=$ADDON
export GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A
if [ "$arm" = pg ]; then export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5453/gbrain_test_s${S:-1} GBRAIN_TEST_ALLOW_DATABASE_URL=1 PART5_RULE409_REACHABLE_PRODUCT=1; fi
bun test --timeout=120000 "$@" > "$log" 2>&1
echo "exit $?" >> "$log"
grep -E "^ *[0-9]+ (pass|fail|skip)|^exit" "$log"
