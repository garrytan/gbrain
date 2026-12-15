#!/bin/bash
# usage: run1.sh <testfile> <outfile>  (runs in wt-10b against gbrain_test_mut)
cd ${ROOTDIR:-/var/tmp/j14/wt-10b}
export PATH=$HOME/.bun/bin:$PATH
DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_mut GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=${ADDON:-/var/tmp/addons/gbrain_engine.d938fc48.node} TMPDIR=/var/tmp timeout ${TMO:-250} bun test "$1" > "$2" 2>&1
rc=$?; echo "rc=$rc"; grep -E "^\(pass\)|^\(fail\)|^error:|arm\]| pass$| fail$" "$2"; exit $rc
