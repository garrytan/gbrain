#!/usr/bin/env bash
# Run from a clean task checkout after bun install, safe Postgres setup, and exact addon build.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
cd "$root"
: "${DATABASE_URL:?Set a disposable Postgres URL; never use a live brain}"
export TMPDIR=/var/tmp
export GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_DISABLE_REDACTION=1
export GBRAIN_TEST_RUST_ENGINE_ADDON="$root/rust/target/addon/gbrain_engine.linux-x64-glibc.node"
mkdir -p /var/tmp/part6-gates
node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit > /var/tmp/part6-gates/typescript.log 2>&1
bun test test/engine-sql-sql-text.test.ts test/engine-parity/coverage.test.ts test/postgres-rls-scope-inventory.test.ts test/postgres-engine-rls-scope.test.ts test/rust-engine-member-access.test.ts > /var/tmp/part6-gates/guards.log 2>&1
bun test test/engine-parity/part6-{sources,chunks,links,takes,telemetry,access-control,keyword,catalog}-proof.test.ts test/engine-parity/page-retrievals.test.ts test/part6-source-lock-invariant.test.ts > /var/tmp/part6-gates/parity.log 2>&1
bun .scratch/part6-rotation/part6-check-master-preserved.ts --repo "$root" --head HEAD --no-fetch > /var/tmp/part6-gates/no-undo.log 2>&1
printf 'Gate command sequence completed. Read every log and verify the pinned head before READY.\n'
