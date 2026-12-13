#!/bin/bash
# usage: arms3.sh <worktree> <tag> <pglite-only files (comma)> <all-arm files...>
wt=$1; tag=$2; only=$3; shift 3
cd $wt
A=/var/tmp/addons/c1-merge-dfa5.node
R="GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A"
env -u DATABASE_URL $R bun test "$@" ${only//,/ } > /var/tmp/c1/a3-$tag-pglite.txt 2>&1; echo "pglite rc=$?"
for p in 55432 55433; do
  env $R DATABASE_URL=postgresql://postgres@127.0.0.1:$p/gbrain_c1_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres bun test "$@" > /var/tmp/c1/a3-$tag-$p.txt 2>&1; echo "$p rc=$?"
done
for x in pglite 55432 55433; do echo "== $x"; grep -E "^\(pass\)|^\(fail\)|Unhandled error|^ [0-9]+ (pass|fail)" /var/tmp/c1/a3-$tag-$x.txt | cut -c1-170; done
