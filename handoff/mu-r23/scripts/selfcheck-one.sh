#!/usr/bin/env bash
# usage: WT= ADDON= selfcheck-one.sh <file> <log>   one parity file under the selfcheck workflow env
cd ${WT:?}
env -u DATABASE_URL -u GBRAIN_TEST_BACKEND GBRAIN_TEST_KEEP_AMBIENT_ENV=1 GBRAIN_RUST_MULTIUSER=1 GBRAIN_RUST_ACCESS_SELF_CHECK=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON bun test --timeout=60000 $1 > $2 2>&1
echo "$1 rc=$? $(grep -aE '^ *[0-9]+ (pass|fail)' $2 | tr -s ' \n' ' ')"
