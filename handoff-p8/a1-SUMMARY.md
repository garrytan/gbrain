# A1 revert-red proofs for five part 8 must-fix commits (evidence only; nothing committed, pushed or posted)

Part 8 head 2ec10be9e7, untouched (worktree clean). Scratch worktree detached at each commit; Postgres `gbrain_a1` (en_US.utf8, pg5441)
and the worktrees are removed, target-a1 cleaned. Runner: /var/tmp/p8/a1-pt.sh -> /var/tmp/p8/scripts/pt.sh (PGLite + Postgres + Rust arm,
addon required), with GBRAIN_E2E_ALLOW_DB=gbrain_a1 (the E2E guard needs a "test" name segment otherwise).
Revert = undo ONLY production source (tests and check scripts untouched), run the same files, restore the tree.
Logs: /var/tmp/p8/logs/a1/<name>-green.log, <name>-revert-red.log, <name>-revert.diff. Addons built at the tested trees
(release, flock'd) in /var/tmp/p8/a1-addons/{slot,coll,belief-green,belief-red}.node.

## 1. slot-ends a1a1dd0852 — PROVEN (Rust-arm red)
- Command: `a1-pt.sh <wt> slot.node <log> test/engine-parity/slot-ends.test.ts test/fact-relevance-entity-first.test.ts`
- Green: 12 pass / 0 fail. Rust arm: 4 equal to PGLite, 4 typed refusals (the `recall` op cases, which the test documents as stopping earlier on Rust).
- Revert (slot-revert.diff): put back `if (lacksRawSql(engine)) return rows;` and its import in src/core/search/slot-ends.ts.
- Revert-red: 7 pass / 5 fail. Fails are the five direct reader cases, Rust arm only; PGLite and Postgres still pass.
  Failing assertion: `[rust] expect(received).toEqual(expected)` — "Alice Example works at Org A." has `valid_until: "open"`
  where the fix gives "2025-12-30" (the stored row stays open because applySlotEnds returns early on an engine without raw SQL).
- Note: test/fact-relevance-entity-first.test.ts passes in both runs (4/4). It only follows the readers' move to typed members
  (its spy now wraps listSlotRows/readUnslottedTransitionRows); it does not discriminate the guard. Not proven red for that refactor.

## 2. belief purge daa3d33ceb — PROVEN (Rust-arm red)
- Command: `a1-pt.sh <wt> <addon> <log> test/engine-parity/belief-purge-ledger-direct.test.ts`; addon built at daa3d33ceb (green) and again after the revert.
- Green: 5 pass / 0 fail (Rust arm: 5 equal to PGLite).
- Revert (belief-revert.diff): rust/crates/gbrain-store/src/trust/belief_purge_ledger.rs back to daa3d33ceb^1 production code
  (no `legacy_subject_keys`, the old `redact_purged_belief_keys` loop), keeping the file's in-file Rust unit tests as they are; and
  fingerprint.rs without `locale_v2`. The TS comment change in store-members/belief-purge-ledger.ts is comment-only and was left.
- Revert-red: 4 pass / 1 fail. Failing: "belief purge reaches events recorded under a purged claim's legacy fingerprint", Rust arm:
  `{ marked: 3, again: 0 }` expected, received `marked: 0` (events under the pre-v353 fingerprint are not purged). PGLite and Postgres pass.
- Not run: the Rust unit tests in belief_purge_ledger.rs (cargo test) — the TS parity case already proves it.

## 3. init --rust cd319d85db — PROVEN
- Command: `a1-pt.sh <wt> addon-base.node <log> test/init-rust.test.ts` (the test spawns the CLI with rust/target/addon/... which I filled with addon-base.node;
  commit's own Rust tree is master 509054b0be, addon-base is a later superset — the init path only creates/initialises/stat the store).
- Green: 2 pass / 0 fail.
- Revert (init-revert.diff): src/commands/init.ts and src/core/cli-flag-registry.generated.ts back to cd319d85db^, src/commands/init-rust.ts removed.
- Revert-red: 1 pass / 1 fail. Failing: "init --rust creates an unmanaged Rust brain without edited config": `code: 2`, stderr
  `Error [unknown_flag]: unknown flag --rust for 'gbrain init' (did you mean --dest?)`. The other test (unknown-flag bytes) passes both ways, as it should.

## 4. doctor callers ab4ec24395 — PROVEN (all three arms red)
- Command: `a1-pt.sh <wt> slot.node <log> test/engine-parity/doctor-callers-typed.test.ts` (rust/ differs from a1a1dd0852 by two docs files only, so that addon is the same Rust).
- Green: 9 pass / 0 fail (Rust arm: 7 equal, 1 typed refusal = graduation foreign keys, by design).
- Revert (doctor-revert.diff): graduation-inventory.ts, evidence-delivery.ts, write-through.ts back to ab4ec24395^1 (raw `executeRaw` callers).
- Revert-red: 6 pass / 3 fail. Failing: "graduation reads the foreign keys through listCatalogForeignKeys" and "the long-page preflight reads page sizes
  through readLongPageSizes" — `declaredButNotCalled: ["listCatalogForeignKeys"]` / `["readLongPageSizes"]` on the PGLite arm (caller no longer uses the typed member);
  and "the Rust arm compares every caller case..." `compared: 7` expected, received 5.
- Per file: reverting write-through.ts alone (doctor-revert-writethrough-only.log) fails only the Rust-arm tally (`otherSourceOwning` raw SQL refuses on Rust: 6 equal, 2 refused instead of 7/1): 8 pass / 1 fail.

## 5. collation audit 30d9b8e8fd + 33fccf83d3 — PROVEN by statement pins; the parity test does not discriminate, so a probe shows the Postgres order
- Proven at 33fccf83d3 (it contains 30d9b8e8fd's change). Rust addon built at 33fccf83d3 (coll.node).
- Commands: pins `test/part8-83-master-sql-pin.test.ts test/files-ops-sites-sql-pin.test.ts`, plus parity `test/engine-parity/generation-ledger-members.test.ts
  test/engine-parity/files-ops-sites.test.ts test/engine-parity/part8-83-served.test.ts` on all arms.
- Green (all five files): 66 pass / 0 fail (Rust arm: ledger 7 equal; files-ops-sites 3 equal + 7 typed refusals, part8-83-served 5 equal — same refusals at green).
- Revert (coll30d9-revert.diff = sources.ts readFirstSourceId; coll33fc-revert.diff = alias-orphans, chunk-reads, files-ops, generation-activations,
  generation-repair, git-gap-census: `COLLATE "C"` put back):
  - 30d9b8e8fd alone: part8-83-master-sql-pin 9 pass / 1 fail, "readFirstSourceId keeps its master statement and bind vector" (sends `... id COLLATE "C" LIMIT 1`, master has no COLLATE).
  - Both reverted, five files: 56 pass / 10 fail. 9 fails in files-ops-sites-sql-pin ("verifyFiles / file_list / file_verify keeps its Postgres text and params byte for byte",
    got `COLLATE "C"`) + the readFirstSourceId pin.
- generation-ledger-members.test.ts: does NOT discriminate (passes with and without the fix; 33fccf83d3 deliberately changed its data to plain letters that sort the same
  under byte and en_US order, and the Rust arm sorts bytes). No existing Postgres-arm test discriminates the order on en_US.
- Supplemental throwaway probe (outside the repo, copy at coll-probe.test.ts; not a repo test): on Postgres en_US.utf8, sources `a-z` and `ab`
  (en_US: `ab` < `a-z`; bytes: `a-z` < `ab`) — expects master's collation order from `readFirstSourceId()` and `listGenerationSourceIncarnations`.
  Green: 1 pass (coll-probe-green.log). Both audit reverts applied: fails `Expected: "ab" / Received: "a-z"` (coll-probe-revert-red.log).
- Other call sites changed in 33fccf83d3 (alias targets, symbol names, git-gap census, generation activations) are covered only by the SQL-text pins above or not at all; I did not probe them.
