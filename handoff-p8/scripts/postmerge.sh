#!/bin/bash
# usage: postmerge.sh <worktree> <tag>   (cheap guard pass after a merge; no rust build)
cd "$1"; L=/var/tmp/p89/logs/$2; mkdir -p "$L"; : > "$L/summary.tsv"
r() { n=$1; shift; "$@" > "$L/$n.log" 2>&1; rc=$?; printf '%s\t%s\n' "$n" "$rc" >> "$L/summary.tsv"; }
r prune bun scripts/check-engine-raw-sql-ratchet.ts --prune
r regen bun run regen:all
r cov bun test/engine-parity/coverage.ts --write
r gold bun run regen:all --goldens
r sqltext env GBRAIN_TEST_UPDATE_GOLDENS=1 bun test ./test/engine-sql-sql-text.test.ts
r plugin bun run check:openclaw-plugin
r orphan bun run check:orphan-modules
r rawsql bun run check:engine-raw-sql-ratchet
r bodyreaders bun run check:page-body-readers
r silent bun run check:silent-read-catches
r storeb node rust/scripts/check-store-boundaries.mjs
r guards bun test --timeout=60000 test/canonical-writer-inventory.test.ts test/part5-rule409-surface-absence.test.ts test/engine-sql-sql-text.test.ts test/openclaw-context-engine-plugin-slim.test.ts test/engine-parity/coverage.test.ts test/rust-engine-store-boundaries.test.ts
r regenall bun run check:regen-all
r tsc flock /var/tmp/p89/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck
cat "$L/summary.tsv"; git status --short | head -30
