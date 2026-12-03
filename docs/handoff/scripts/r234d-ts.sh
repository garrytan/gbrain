#!/bin/bash
# Copied from the Rust trunk session for the handoff. Local paths were replaced by variables.
# Set these before use (none are secrets):
#   SCRIPTS            this directory (docs/handoff/scripts)
#   WORKTREE           the gbrain checkout under test (was the r234b worktree)
#   WORKTREE_NAME      its directory name; CARGO_TARGET_DIR is one subdirectory per worktree
#   CARGO_TARGET_ROOT  parent dir for per-worktree cargo target dirs
#   REPO               a gbrain checkout used for read-only git queries
#   BUN_BIN            directory holding bun >= 1.4.4
#   CARGO_LOCK, BUN_LOCK  flock files that serialize cargo and bun work on one machine
#   LOG_DIR, TOUCH_LIST, OUT, ADAPTER_VERSION_OF_REF  see the script that uses each
# R234 TS lanes: setup, touch list, CI addon lanes (as master rust-engine.yml), shadow-follow pglite, typecheck, verify.
. "$SCRIPTS/r234d-env.sh"
cd "$WORKTREE" || exit 9
L="$LOG_DIR"; S=$L/summary.txt; : > $S
exec 8>"$BUN_LOCK"; flock 8
step() { local n=$1; shift; local t0=$(date +%s); "$@" > $L/$n.log 2>&1; local rc=$?; echo "$n rc=$rc pass=$(grep -c '^(pass)' $L/$n.log) fail=$(grep -c '^(fail)' $L/$n.log) $(( $(date +%s)-t0 ))s" >> $S; return $rc; }
step install bun scripts/ci-bun-install.ts --frozen-lockfile --ignore-scripts || { echo setup-fail >> $S; exit 1; }
step snapshot bun run build:pglite-snapshot || { echo setup-fail >> $S; exit 1; }
step rustbuild flock "$CARGO_LOCK" bun run rust:build || { echo setup-fail >> $S; exit 1; }
export GBRAIN_RUST_ENGINE_ADDON=$(ls -1 $PWD/rust/target/addon/gbrain_engine.*.node | head -1)
export GBRAIN_TEST_RUST_ENGINE_ADDON=$GBRAIN_RUST_ENGINE_ADDON
echo "addon $GBRAIN_RUST_ENGINE_ADDON $(sha256sum $GBRAIN_RUST_ENGINE_ADDON | cut -c1-16)" >> $S
export GBRAIN_PGLITE_SNAPSHOT=test/fixtures/pglite-snapshot.tar
U="env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_DATABASE_URL"
step touch flock "$CARGO_LOCK" $U bun test --timeout=60000 $(cat "$TOUCH_LIST")
# CI addon lanes, same commands as master rust-engine.yml (receipt lanes, store, parity by size, short files)
pool=$L/pool; rm -rf $pool; mkdir -p $pool; receipts=$L/receipts; rm -rf $receipts; mkdir -p $receipts
arm='GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1'; req="GBRAIN_TEST_RECEIPT_DIR=$receipts GBRAIN_TEST_REQUIRE_RUST_ADDON=1"
t='bun test --timeout=60000'; : > $pool/order.txt; lanes=0
lane() { lanes=$((lanes+1)); id=$(printf '%03d' $lanes); echo "$1" > $pool/$id.name; echo "$U $2" > $pool/$id.cmd; echo $id >> $pool/order.txt; }
lane write-compare "env $req bash scripts/run-with-receipt.sh rust-store write-compare -- $t test/shadow-write-compare.test.ts"
lane cli-parity "env $req bash scripts/run-with-receipt.sh rust-cli parity -- $t test/rust-cli-parity.serial.test.ts"
lane private-reads "env $req bash scripts/run-with-receipt.sh rust-private-reads private-reads -- $t test/rust-engine-private-reads.test.ts"
lane transaction-gate "env $req bash scripts/run-with-receipt.sh rust-store transaction-gate -- $t test/rust-engine-transaction-gate.test.ts"
lane transaction-lifetime "env $req bash scripts/run-with-receipt.sh rust-store transaction-lifetime -- $t test/rust-engine-transaction-lifetime.test.ts"
lane store "env $arm $t test/rust-engine-store.test.ts test/rust-engine-shell.test.ts test/rust-engine-differential.test.ts test/rust-engine-store-snapshot.test.ts"
while IFS= read -r f; do cold=''; [ "$(basename $f)" = lifecycle.test.ts ] && cold='GBRAIN_NO_SNAPSHOT=1'; lane "parity-$(basename $f .test.ts)" "env $cold $arm $t $f"; done < <(ls -S test/engine-parity/*.test.ts)
lane drill-addon "env $req bash scripts/run-with-receipt.sh rust-store drill-addon -- $t test/shadow-drill-addon.test.ts"
lane source-target "env $req bash scripts/run-with-receipt.sh rust-cli source-target -- $t test/rust-cli-source-target.test.ts"
lane writer-seed "env $req bash scripts/run-with-receipt.sh rust-store writer-seed -- $t test/shadow-writer-seed.test.ts"
lane withdrawn-lead "env $req bash scripts/run-with-receipt.sh rust-store withdrawn-lead -- $t test/rust-engine-withdrawn-lead.test.ts"
lane write-drain "env $req bash scripts/run-with-receipt.sh rust-store write-drain -- $t test/rust-engine-write-drain.test.ts"
lane addon-install "env GBRAIN_TEST_RUST_ADDON_REQUIRED=1 $t test/rust-engine-addon-install.test.ts"
cat > $pool/run-lane.sh <<'LANE'
id="$1"; pool="$2"; s=$(date +%s); bash "$pool/$id.cmd" > "$pool/$id.log" 2>&1; echo "$? $(( $(date +%s)-s ))" > "$pool/$id.rc"; exit 0
LANE
t0=$(date +%s); nice -n 19 xargs -P 2 -I '{}' bash $pool/run-lane.sh '{}' $pool < $pool/order.txt
bad=0; for id in $(cat $pool/order.txt); do read rc secs < $pool/$id.rc; [ "$rc" = 0 ] || { bad=$((bad+1)); echo "  lane $(cat $pool/$id.name) rc=$rc ${secs}s fail=$(grep -c '^(fail)' $pool/$id.log)" >> $S; }; done
echo "lanes n=$lanes bad=$bad pass=$(cat $pool/*.log | grep -c '^(pass)') fail=$(cat $pool/*.log | grep -c '^(fail)') $(( $(date +%s)-t0 ))s" >> $S
step shadow env GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RECEIPT_DIR=$receipts $U bash scripts/run-with-receipt.sh shadow-follow pglite -- bun test --timeout=200000 test/shadow-seed.test.ts test/shadow-seed-managed-gate.test.ts test/shadow-follow.test.ts test/shadow-seed-cli.test.ts test/shadow-seed-command.test.ts test/shadow-seed-safety.test.ts test/shadow-seed-live.test.ts test/shadow-seed-pieces-owner-only.test.ts test/shadow-reseed-process.test.ts test/shadow-store-admission.test.ts test/rust-engine-shadow-reseed-refusal.test.ts test/shadow-follow-seal.test.ts
step typecheck bun run typecheck
step verify bun run verify
echo done >> $S
