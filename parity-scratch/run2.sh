#!/bin/bash
# PGLite + Postgres only (no Rust arm)
cd /var/tmp/ra/wt-parity-edge-inputs
export DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1
exec bun test --timeout=60000 "$@"
