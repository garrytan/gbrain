#!/bin/bash
# usage: arms.sh <out> <test files...>
out=$1; shift
cd /code/garrytan/gbrain
export GBRAIN_TEST_RUST_ENGINE_ADDON=${ADDON:-/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node}
DATABASE_URL=postgres://postgres@localhost:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 bun test "$@" > "$out" 2>&1; rc=$?
echo "rc=$rc" >> "$out"; exit $rc
