#!/bin/bash
# 3-arm targeted run: arm.sh <test files...>
cd /code/wt-c1-journal && DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node TMPDIR=/var/tmp bun test "$@"
