#!/bin/bash
# usage: rt.sh <db> <log> <files...>  (Rust-arm run in the part9 worktree, own database)
db=$1; log=$2; shift 2; A=/var/tmp/p9/addon-part9.node
cd /code/garrytan/gbrain-part9 && DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5441/$db GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A timeout 900 bun test --timeout=120000 "$@" > "$log" 2>&1
rc=$?; echo "rc=$rc"; grep -E "^\(fail\)|^\s*[0-9]+ (pass|fail)|\[(pglite|postgres|rust) arm\]|error:|Error:" "$log" | head -30; exit $rc
