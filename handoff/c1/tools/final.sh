#!/bin/bash
# Final head: gates, 4 arms, census, Rule409, page-purge. Sequential. Each log starts with HEAD and HEAD^{tree}.
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd /code/garrytan/gbrain
A=/var/tmp/c1/addon-v1b.node
D=/var/tmp/c1/d/final; mkdir -p $D
stamp() { echo "HEAD $(git rev-parse HEAD)"; echo "TREE $(git rev-parse HEAD^{tree})"; }
g() { local n=$1; shift; { stamp; "$@"; } > $D/gate-$n.log 2>&1; echo "$n rc=$?"; }
stamp
g regen bun run regen:all
g digests bun scripts/build-adapter-digests.ts --check
g coverage-write bun test/engine-parity/coverage.ts --write
echo "dirty after regen+coverage: [$(git status --short | tr '\n' ' ')]"
g module-size bun run check:module-size
g function-size bun run check:function-size
g silent bun run check:silent-read-catches
g sql-dynamic bun run check:engine-sql-dynamic
g sql-ratchet bun run check:engine-sql-ratchet
g sql-brands bun run check:engine-sql-brands
g page-body bun run check:page-body-readers
g postgres-lanes bun run check:postgres-lanes
g unit env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/engine-parity/coverage.test.ts test/rust-engine-member-access.test.ts test/rust-owner-ipc-confirming-reads.test.ts test/engine-surface-coverage.test.ts
g typecheck bun run typecheck
for a in rust pglite pg17 pg16; do
  { stamp; } > $D/arm-$a.head
  C1_ADDON=$A bash /var/tmp/c1/arm.sh $a $D/arm-$a.log test/engine-parity/c1-carry-embedding-budget.test.ts test/engine-parity/c1-carry-embedding-held.test.ts test/engine-parity/c1-carry-size-states.test.ts test/engine-parity/c1-carry-incremental-sync.test.ts test/engine-parity/c1-carry-chunk-windows-private.test.ts test/engine-parity/search-private-fence.test.ts test/engine-parity/c1-carry-caller-page-reads.test.ts test/engine-parity/c1-carry-fence-row-trust.test.ts test/engine-parity/c1-carry-entity-card-rows.test.ts test/engine-parity/c1-carry-entity-card-reads.test.ts test/engine-parity/c1-carry-name-variants.test.ts test/engine-parity/c1-carry-mention-coverage.test.ts test/engine-parity/c1-carry-entity-saved-facts.test.ts test/engine-parity/c1-carry-retrieval-state.test.ts >/dev/null
  echo "arm $a rc=$?"; cat $D/arm-$a.head $D/arm-$a.log > $D/arm-$a.tmp && mv $D/arm-$a.tmp $D/arm-$a.log
  grep -E "^ *[0-9]+ (pass|fail)|rust arm\]" $D/arm-$a.log | tr '\n' ' '; echo
done
{ stamp; env -u DATABASE_URL -u GBRAIN_DATABASE_URL bash scripts/ci-census-tests.sh --run; echo "census rc=$?"; } > $D/census.log 2>&1
tail -5 $D/census.log
{ stamp; env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/part5-rule409-surface-absence.test.ts; echo "rc=$?"; } > $D/rule409-absence.log 2>&1
grep -E "^ *[0-9]+ (pass|fail)|^rc=" $D/rule409-absence.log | tr '\n' ' '; echo
for p in 55432:pg17 55433:pg16; do
  port=${p%%:*}; n=${p##*:}
  { stamp; env -u GBRAIN_DATABASE_URL DATABASE_URL=postgresql://postgres@localhost:$port/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
    PART5_RULE409_REACHABLE_PRODUCT=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A \
    bun test --timeout=120000 test/part5-rule409-reachable-guards.test.ts; echo "rc=$?"; } > $D/rule409-reachable-$n.log 2>&1
  echo -n "rule409 reachable $n: "; grep -E "^ *[0-9]+ (pass|fail)|^rc=" $D/rule409-reachable-$n.log | tr '\n' ' '; echo
done
{ stamp; env -u DATABASE_URL -u GBRAIN_DATABASE_URL GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A \
  bun test --timeout=60000 test/page-purge-text-sweep-parity.test.ts; echo "rc=$?"; } > $D/page-purge.log 2>&1
echo -n "page-purge: "; grep -E "^ *[0-9]+ (pass|fail)|^rc=" $D/page-purge.log | tr '\n' ' '; echo
echo "final dirty: [$(git status --short | tr '\n' ' ')]"
