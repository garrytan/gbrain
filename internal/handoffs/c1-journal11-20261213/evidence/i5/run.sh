#!/bin/bash
# usage: run.sh <name> <test files...>; runs in /var/tmp/wt-mut against gbrain_test_mut with the 3-arm env
name=$1; shift
cd /var/tmp/wt-mut && env DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_mut GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.d938fc48.node TMPDIR=/var/tmp PART5_RULE409_REACHABLE_PRODUCT=1 timeout 600 bun test "$@" > /var/tmp/ev/i5/mut/$name.out 2>&1
rc=$?; echo "$name rc=$rc $(grep -E '^ *[0-9]+ (pass|fail)$' /var/tmp/ev/i5/mut/$name.out | tr -s ' ' | tr '\n' ' ')"
