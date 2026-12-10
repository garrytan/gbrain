#!/usr/bin/env bash
# Fix-round targeted set on three arms; one bun process per file.
cd /code/garrytan/gbrain
F="test/held-move-plan-gst2497.test.ts test/engine-parity/part7-seeded-embedding-withdrawal.test.ts test/engine-parity/part7-repair33-checkpoint.test.ts test/engine-parity/part7-repair33-replay.test.ts test/engine-parity/part7-facts21.test.ts test/engine-parity/part7-exact21.test.ts test/part7-facts-rust-adapter.test.ts test/part7-facts-master-sql-pin.test.ts test/part7-facts-member-isolation.test.ts test/e2e/fact-embedding-backfill-parity.test.ts test/fact-embedding-truncation-6975.test.ts test/embed-facts-delegate.test.ts test/fact-embedding-oversized-7211.test.ts test/fact-withdrawal-antijoin-plan-11350.test.ts test/embedding-recovery.serial.test.ts test/migrate-embeddings-facts-drain.serial.test.ts test/part7-facts-caller-output-capture.test.ts test/trust-write-gate-drift.test.ts test/resident-owner-rust-delegates.test.ts test/fact-embedding-opt-out.test.ts test/managed-facts-embedding.test.ts test/facts-embedding-refusal-heal-8526.test.ts test/fact-embedding-withdrawal-antijoin-6960.test.ts test/shadow-adapter-identity.test.ts test/engine-parity/coverage.test.ts"
run() { arm=$1; shift; for f in $F; do out=$("$@" bun test --timeout 120000 "$f" 2>&1); rc=$?; p=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ pass$' | tail -1 | tr -dc 0-9); x=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ fail$' | tail -1 | tr -dc 0-9); s=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ skip$' | tail -1 | tr -dc 0-9); echo "$arm $f rc=$rc pass=${p:-0} fail=${x:-0} skip=${s:-0}"; [ $rc -ne 0 ] && printf '%s\n' "$out" | grep -E '^\(fail\)|error:' | head -20; done; }
. /var/tmp/p7a/env.sh
run rust env
run sql env -u GBRAIN_TEST_RUST_ARM
run pglite env -u GBRAIN_TEST_RUST_ARM -u DATABASE_URL
