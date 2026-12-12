# Part 9 READY tables (successor-1, round 3)

TL;DR: vorflux/part9 = 9e6411a0f9acf98f910c772ff822fc1c11ecbcda. It carries part 8 c1f10d278e, MIG-01..10, MIG-12..15, sf-a/sf-b fixes and MF-RECUT-P9. Verify fails only the 3 7b-owned checks.
We learned that every remaining red is inherited or waits on part 8 or the donor. You should merge the next part 8 checkpoint (with 7b 9f7deeca95) and expect verify to go green.

/autoplan was not run: these are must-fix items inside the approved plan-of-record scope.
Evidence logs: `handoff-p9-2/evidence/`. Data: `handoff-p9-2/data/`.

## Gates on 9e6411a0f9

| Gate | rc |
|---|---|
| master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes | 0 |
| check:regen-all | 0 (26 of 26 fresh) |
| verify | 1: only check:test-isolation, check:newlines, check:engine-sql-brands (7b-owned; red lines identical to 89ef5fc79a and b30e4ea425) |
| typecheck | 0 |
| cargo fmt --check, clippy -D warnings, `cargo test -p gbrain-napi --lib` (36/0) | 0, run on the merged Rust tree. No Rust source changed after it (only rust/docs/store/*.md). Logs: evidence/cargo-*.log |

## (a) The 15 dropped 9.4 tests

| Test | Class | Waits on / fix |
|---|---|---|
| test/engine-parity/caller-typed-reads.test.ts | RUST-GAP (REF-GAP, also on master), FIXED, restored | fd56a53d6f (facts-trust.ts:684, numeric ids in id order on Postgres). DROP-caller-typed-reads-{red,green,revert-red}.log |
| test/held-move-plan-typed-deadline.test.ts | RUST-GAP, FIXED (as test/held-move-plan-binding-deadline.test.ts) | 6bb1a7f5bb (getWorktreeBinding under withReadDeadline, PreparationDeadlineError, #6318). DROP-held-move-plan-typed-deadline-{red,green,revert-red}.log |
| test/engine-parity/bench-save-repro.test.ts | WAITS | donor 848ca507b7 (Rust put_page admission raw-SQL refusal, journal.ts:249/257; readTopologyChange) |
| test/engine-parity/core-page-member-reads.test.ts | WAITS | donor 848ca507b7 (same) |
| test/engine-parity/rechunk-chunk-ids.test.ts | WAITS | donor 848ca507b7 (same) |
| test/engine-parity/effect-claim-upkeep.test.ts | WAITS (donor-shaped) | donor harness records transactionDirect; do not add to this harness |
| test/engine-parity/forget-fence-path.test.ts | WAITS (donor-shaped) | donor b44f66161b (readSourceState) |
| test/engine-parity/fts-german.test.ts | WAITS | donor matchSavedFacts ("no Snowball port" wording); see note N1 |
| test/engine-parity/reason-tombstones.test.ts | WAITS | donor bumpSourcePurgeEpoch |
| test/enrich/evidence-refusal-no-raw-sql.test.ts | WAITS | donor 848ca507b7 (typed isStorageManifestSource + rethrowCapabilityRefusal in retrieveEvidence). DROP-evidence-refusal-no-raw-sql-red.log |
| test/preparation-config-view.test.ts | WAITS (guarantee holds here) | donor b44f66161b (view intercepts readStoredConfigValue) and 848ca507b7 (readSyncAdmission) |
| test/rust-brain-migrate-commands.serial.test.ts | WAITS | donor 848ca507b7 (jobs smoke executeRaw at submission-authority.ts:388) |
| test/rust-engine-lock-owner.serial.test.ts | WAITS | donor 848ca507b7 (ownedRustBrain, embeddings enable argv) |
| test/rust-permanent-losses.test.ts | WAITS | donor b2efc7f7a0 |
| test/rust-init-db-only.serial.test.ts | WAITS | part 8: database-only init --rust (EMBER msg 11150774). Still 0/4 after c1f10d278e (evidence/... init-c1f1 run) |

## (b) MIG-01..10 (all CONFIRMED, closed test-first; logs MIG-NN-{red,green,revert-red}.log)

| Item | Fix SHA | Note |
|---|---|---|
| MIG-01, MIG-02, MIG-03 | d57b88ab63 | recheckDestination, destinationStep, verifiedStep; eligibility.ts |
| MIG-04 | 3f0ae1027f (+ b1695f6c03 refusal text) | revert-red rerun for real: 2 fail / 26 pass |
| MIG-05 | 9cec00c1de | |
| MIG-06 | d83d7d6851 | |
| MIG-07, MIG-08 | e2e697f6cd | failback diff read once, `switching` state |
| MIG-09 | 6f8ea20ec1 | |
| MIG-10 | dbc6f5a8b0 | plus RUST-PROTO 86a9870bdc (own_json.rs), test e317e70946 |

Should-fix: MIG-12 d71d4b2a28, MIG-13 ffc3ad72a7, MIG-14 ffc3ad72a7 + cafb62b2ea, MIG-15 f6dd7f3236 (all red/green/revert-red). MIG-11 CONFIRMED, NEEDS-DECISION (red test evidence/MIG-11-test.ts, MIG-11-red.log; uncommitted).
sf-a: ALLOCATOR-EVIDENCE 4b1171b93b, FOLLOW-IDENTITY-TEST 3e25083caf, SEAL-FAKE e92a4eb29c. sf-b: ENFORCED-MEMBER-TEST 29ec1ae179, ACCESS-SETUP-TEST 1ea72a2652 (limited), REFUSAL-LINT 2b9193f365 + d3b7da8ded (3 sites baselined).
mig-b round 2: HAND-STOREFENCE 6a66f22fa2, HAND-COLLATION 7fbab35581, HAND-TESTS 2ddd8ff497, HAND-DESIGNDOC 441d70a73c, HAND-ADAPTER 718e27a940.
MF-RECUT-P9: 05b4c7ebcb (readStoredConfigValue, getLatestCalibrationProfile, purgeCalibrationProfilesByWave; hand port of donor 914f9cfd1b; MF-RECUT-*-{red,green,revert-red}.log).
Surface allowlist: 837368b797 (readChronicleRow left UNCALLED; SURFACE-READCHRONICLE-*.log).

## (c) engine-status brain_missing check

test/engine-status.test.ts is the part 8 (277a485413) version: 15/0 on the Rust arm at 9e6411a0f9. A stats command on a missing Rust store still creates it and exits 0; the brain_missing refusal is donor-only (848ca507b7). Separately, engine-swap's defaultStoreFence now refuses brain_missing unless FORMAT or records.redb exists (6a66f22fa2).

## (d) Owed list

- B1 (part 9 vs part 8 c1f10d278e): source (src + rust/crates/**/*.rs) 116 files +5196/-446; tests 123 files +9966/-291; whole diff 337 files +50912/-1209, of which internal/docs/research snapshots 16 files +32384/-5; generated src 2 files +21/-17; Rust .rs 3 files +168/-1; docs 15 files +670/-111.
- fmt/clippy/cargo after the merge: all 0 (see Gates).
- 3-engine byte identity: no dedicated harness in this repo (RUST_ENGINE.md names gbrain-evals engine-bench). Closest evidence passed: test/rust-engine-differential.test.ts and the engine-parity Rust arm (final sweep, 105 files, 1975 pass). The regenerated census is not comparable: on this tree Rust `import` (replaceDerivedAliases) and `extract all` (executeRaw) fail during census setup (same at bfb1bcb72e), so it falls back to a mirror. Not committed.
- sql-move-check: 4 fails, inherited from part 8 (same 4 on 277a485413).
- Flag registry regression: c1f10d278e's regen drops `--force` and `--embedding-model` from the `features` row of src/core/cli-flag-registry.generated.ts. Part 8 fixes it; not hand-edited, not on a known-red list. Separate quirk: `'--alert'` joined the `engine` row because engine-swap reaches doctor/missing-brain.ts.

## Inherited reds (not caused by part 9)

| Test | Case | Red at |
|---|---|---|
| rust-engine-store.test.ts:254 | getRawData excludePrivate expects engine_capability_missing (part 8 1349a64028 serves it) | cb3216f8e9, not bfb1bcb72e |
| engine-surface-coverage.test.ts | listCatalogRelations, readCatalogSchemaVersion unclassified | cb3216f8e9 |
| sync-rename-reconcile.serial | advance() throwing leaves the sentinel untouched | cb3216f8e9 |
| shadow-follow-producer.test.ts | 2 cases (exempt members list; write map coverage) | cb3216f8e9 and bfb1bcb72e |
| engine-swap-cli.test.ts | take_horizons (7b 6851e9a28c) | bfb1bcb72e |
| cli-contract.test.ts | setup --json failure exits 0 | cb3216f8e9 and bfb1bcb72e |
| e2e/shadow-off-cost.test.ts | listSharedSkillFollowSources matches /shadow|follow/ | both |
| doctor-missing-brain-vanish.serial, remote-read-floor | as before | bfb1bcb72e |
| scripts/sql-move-check.test.ts | 4 cases | part 8 277a485413 |
| engine-swap-kill.serial | env-only: needs `env -u DATABASE_URL` (10/0) | n/a |

## Notes for Ember

- N1 (drop-a): the Rust non-English FTS refusal blocks German, but the Rust store supports German (store-members/lexical-reads.ts:5,11; facts-trust.ts:16,53).
- N2 (drop-a): Rust `delta` silently returns `facts: []` (turn-context.ts about line 1084 swallows the refusal). Silent wrong answer; donor fixes it in 848ca507b7.
- N3 (drop-b): on a Rust brain planningView returns the engine unchanged, so the held-move plan has no deadline. The orchestration lock self-deadlock (`owner_unavailable`) is fixed only in the donor.
- N4 (mig-a1): the JSON `suggestion` and `detail` of configured_source_changed still come from the shared brain_in_use row ("stops that process", "nothing was written").
- N5 (mig-a2 limits): relationDigest misses a direct Rust putPage; a mismatch under the fence cannot be repaired; legacy schema without access_tokens/oauth_clients fails closed via fence_failed; an already-published recovery skips the recheck.
- N6 (mf-recut): the orchestrator passes `holders` to getLatestCalibrationProfile, but part 9's SQL ignores it (the donor SQL has it). All engines agree, so the owner-alias case is silently wrong on every engine.
- N7 (sf-b): REFUSAL-LINT baselined 3 existing sites (doctor/registry.ts readEntryBudget, serve-http-metrics.ts probeDeepHealth, persistence/consumer.ts probeQuery). ACCESS-SETUP and ENFORCED-MEMBER real-Rust paths wait on the typed member store (5.7).
- N8 (sf-a): the Postgres arm of test/e2e/shadow-follow.test.ts fails at seed on this Postgres 16.16 (lower() differs from en-us-v1 at 27 code points). Environment limit.
- N9: hand913 audit: 153 judgments, 123 DELIBERATE, 22 OK, 1 GAP-MUST, 7 GAP-SHOULD, all closed by mig-b (data/hand913-table.tsv).
- N10: port-list.py after c1f10d278e (data/pl-*.out): the checkpoint touches none of the 181 listed files; counts unchanged.
