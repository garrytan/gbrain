#!/usr/bin/env bash
# usage: WT=<wt> ADDON=<addon> served-one.sh <tag> <route> <file>...  -> one served-set file at a time, alone
tag=$1; route=$2; shift 2; cd ${WT:?}; D=/var/tmp/r20/s/so-$tag-$route; mkdir -p $D
export GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON
export GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=$route
for f in "$@"; do l=$D/$(basename $f .ts).log; env -u DATABASE_URL bun test --timeout=120000 $f > $l 2>&1; echo "$tag $route $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $l | tr -s ' \n' ' ')"; done
