A=/var/tmp/l3b/rust/target/addon/gbrain_engine.linux-x64-glibc.node
T="TMPDIR=/var/tmp/l3b-ship-tmp"
PG="postgres://postgres:test@127.0.0.1:55438/gbrain_test"
LANES=(
 "--lane" "t1=$T env -u DATABASE_URL bun test --timeout=250000 test/access-writes.test.ts test/access-ungranted-member-writes.test.ts test/legacy-token-grant-conversion.test.ts test/engine-parity/disabled-member-writes.test.ts"
 "--lane" "t2=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A bun test --timeout=250000 test/rust-served-wire.test.ts test/rust-host-member-reads.serial.test.ts test/token-grant-revision.test.ts test/rust-http-session-post-call.serial.test.ts"
 "--lane" "t3=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A bun test --timeout=250000 test/qm-memory-propose.test.ts test/remote-admit-paths.test.ts test/remote-admit-dispatchers.test.ts test/rust-served-trust-floor-inventory.test.ts test/engine-parity/coverage.test.ts"
 "--lane" "t4=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A bun test --timeout=250000 test/rust-owner-socket-write-receipts.serial.test.ts"
 "--lane" "t5=$T GBRAIN_TEST_ALLOW_DATABASE_URL=1 DATABASE_URL=$PG bun test --timeout=250000 test/engine-parity/disabled-member-writes.test.ts test/legacy-token-grant-conversion.test.ts"
 "--lane" "t6=$T env -u DATABASE_URL bun test --timeout=250000 test/engine-parity/served-g5-member-reads.test.ts"
 "--lane" "t7=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=env bun test --timeout=250000 test/engine-parity/served-g5-member-reads.test.ts"
 "--lane" "t8=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=config bun test --timeout=250000 test/engine-parity/served-g5-member-reads.test.ts"
 "--lane" "typecheck=bun run typecheck"
 "--lane" "fixes=$T env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A bun test --timeout=250000 test/repair1-runtime.test.ts test/receipt-disabled-member-refusal.test.ts test/remote-fact-guard-floor.test.ts test/disabled-member-write-parity.test.ts test/member-claim-trust-floor.test.ts"
)
