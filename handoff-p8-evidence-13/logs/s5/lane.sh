#!/bin/bash
# usage: lane.sh <n> <out> [file]
cd /var/tmp/p8/wt-a5
DB=gbrain_test_p8_s5_$1
docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB" >/dev/null
docker exec p8-pg-pin psql -U postgres -d $DB -qc "CREATE EXTENSION IF NOT EXISTS vector" >/dev/null
A=/var/tmp/p8/addons/p8-11466.node
env DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5442/$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 RUN_PART5_LEGACY_PRODUCT_TESTS=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A timeout 900 bun test --timeout=60000 ${3:-test/part5-refusal-other.test.ts} > $2 2>&1
echo rc=$?; grep -E '\(fail\)|^\s*[0-9]+ (pass|fail)' $2
