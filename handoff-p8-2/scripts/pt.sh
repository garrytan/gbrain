#!/bin/bash
# usage: pt.sh <addon> <out> <files...>  (parity run with rust arm on pg5441; DB override via PGURL)
A=$1; O=$2; shift 2
DATABASE_URL="${PGURL:-postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test_p8}" GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 \
  GBRAIN_TEST_RUST_ENGINE_ADDON="$A" GBRAIN_RUST_ENGINE_ADDON="$A" timeout 1200 bun test --timeout=120000 "$@" > "$O" 2>&1
rc=$?; echo "rc=$rc"; grep -E '^\s*[0-9]+ (pass|fail)|\(fail\)|rust arm\]' "$O" | head -40
