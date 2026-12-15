set -u
export PATH=$HOME/.bun/bin:$PATH
cd /code/garrytan/gbrain
run(){ n=$1; shift; "$@" > /var/tmp/j14/ev/s10l/chk-$n.txt 2>&1; echo "$n rc=$?"; }
run digests bun scripts/build-adapter-digests.ts
run coverage-write bun test/engine-parity/coverage.ts --write
run regen-all bun scripts/regen-all.ts --check
run typecheck bun run typecheck
run test-names bun run check:test-names
run test-fragment-reads bun run check:test-fragment-reads
run test-isolation bun run check:test-isolation
run test-placeholders bun run check:test-placeholders
run silent-read-catches bun run check:silent-read-catches
run raw-sql bun run check:engine-raw-sql-ratchet
run module-size bun run check:module-size
run function-size bun run check:function-size
run engine-sql-ratchet bun run check:engine-sql-ratchet
run postgres-lanes bun run check:postgres-lanes
run jsonb-pattern bash scripts/check-jsonb-pattern.sh
run jsonb-params node scripts/check-jsonb-params.mjs
run getpage-scoped node scripts/check-getpage-scoped-write.mjs
run engine-dyn bash scripts/check-engine-dynamic-import.sh
run verify bun run verify
git status --short
