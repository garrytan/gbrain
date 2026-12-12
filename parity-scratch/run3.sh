#!/bin/bash
# usage: run3.sh <testfile> [extra bun args]
cd /var/tmp/ra/wt-parity-edge-inputs
export CARGO_INCREMENTAL=0 CARGO_TARGET_DIR=/var/tmp/ra/target-parity
export DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/ra/wt-parity-edge-inputs/rust/target/addon/gbrain_engine.linux-x64-glibc.node
exec bun test --timeout=60000 "$@"
