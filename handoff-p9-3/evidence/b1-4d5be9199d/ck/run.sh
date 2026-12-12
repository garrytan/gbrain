#!/bin/bash
# usage: run.sh <worktree> <addon> <log> [files...]
W=$1; A=$2; L=$3; shift 3
cd $W
GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5454/gbrain_test_s0 GBRAIN_TEST_ALLOW_DATABASE_URL=1 PART5_RULE409_REACHABLE_PRODUCT=1 bun test --timeout=120000 "$@" > $L 2>&1
echo "exit $?" >> $L
