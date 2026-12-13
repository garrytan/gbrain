#!/usr/bin/env bash
# Prepared only. Run after the main agent confirms final review completion.
set -euo pipefail
cd /code/garrytan/gbrain
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
export GBRAIN_TEST_RUST_ENGINE_ADDON="$PWD/rust/target/addon/gbrain_engine.linux-x64-glibc.node"
export GBRAIN_TEST_RUST_ADDON_REQUIRED=1
export GBRAIN_TEST_RUST_ARM=1
# 1) Fresh isolated Rust doctor verification. Command is finalized after the C1 helper is selected.
# 2) Existing sync regression: one invocation; with DATABASE_URL it executes PGLite + Postgres arms.
# DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_c1_test' GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
#   bun test --timeout=120000 test/sync-exits-l4-6712.test.ts
# 3) Static coverage metadata guard: no DB arm is meaningful, so run PGLite/default only.
# bun test --timeout=120000 test/engine-parity/coverage.test.ts
