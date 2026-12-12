#!/bin/bash
# usage: gates.sh <worktree> <outdir>
cd "$1"; out="$2"; mkdir -p "$out"; : > "$out/gates.tsv"
step() { name="$1"; shift; "$@" > "$out/$name.log" 2>&1; rc=$?; printf '%s\t%s\n' "$name" "$rc" >> "$out/gates.tsv"; }
step master-preserved bun scripts/check-master-preserved.ts --no-fetch --head HEAD
step module-size bun run check:module-size
step function-size bun run check:function-size
step raw-sql-ratchet bun run check:engine-raw-sql-ratchet
step rust-ci-evidence bun test test/scripts/rust-ci-evidence.test.ts
step store-boundary node rust/scripts/check-store-boundaries.mjs
step store-boundary-tests bun test --timeout=60000 test/rust-engine-store-boundaries.test.ts
step postgres-lanes bun run check:postgres-lanes
step verify env NODE_OPTIONS=--max-old-space-size=12288 GBRAIN_VERIFY_TIMEOUT=400 bun run verify
cat "$out/gates.tsv"
