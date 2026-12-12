#!/bin/bash
cd /code/garrytan/gbrain-part8
r() { n=$1; shift; "$@" > /var/tmp/p89/m86-$n.log 2>&1; echo "$n $?"; }
r prune bun scripts/check-engine-raw-sql-ratchet.ts --prune
r regen bun run regen:all
r cov bun test/engine-parity/coverage.ts --write
r gold bun run regen:all --goldens
r sqltext env GBRAIN_TEST_UPDATE_GOLDENS=1 bun test ./test/engine-sql-sql-text.test.ts
r plugin bun run check:openclaw-plugin
r tsc flock /var/tmp/p89/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck
grep -c "error TS" /var/tmp/p89/m86-tsc.log
r build flock /var/tmp/p89/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build
cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p89/addon-part8.node
r fmt bash -c 'cd rust && cargo fmt --all --check'
r clippy flock /var/tmp/p89/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bash -c 'cd rust && cargo clippy -p gbrain-store -p gbrain-napi --all-targets --locked -- -D warnings'
git status --short | grep -v "^[MADR] " | head
