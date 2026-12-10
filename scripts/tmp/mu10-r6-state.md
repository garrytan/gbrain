# mu10-r6 state handoff (round-6 owner -> round-7 owner)

From the round-6 owner, per Ember's ruling EMBER-mu10-r6-slug-push (5:40 PM PST Dec 9).

## Where things are (verified at push)

- `rust-engine/multiuser` = `ae2243e83334a4804572d4d1fae4b15334e8085d` (pushed 5:40 PM PST Dec 9 as one plain fast-forward from `ee497ef341`). Six commits:
  - `59cbc88847` Re-capture the 16 facts-rest SQL-text pins at the trunk head
  - `1354a013e2` Port master's cross-source derived-stream read into the typed member
  - `481484a457` The Rust store projects the unslotted-transition rows like the restructured member
  - `bce6773805` The recall pool reads call their typed members on every arm again
  - `fb32441e85` Carry master's fast-import diagnostic set and the chronicle spec into the tests
  - `ae2243e833` Move the capital-stored slug stop pins to 2026-12-16
- Review branch for Step 1: `vorflux/mu10-delta-review` = `bebc7552c3402c5ed3670a0e19b805a772bcd316`. Build the Unit A pair-fix batch on it.
- Evidence branch: `vorflux/mu10-delta-review-evidence` (orphan, evidence/ only), still at `c92086ad1a`.
- Backup `vorflux/multiuser-trunk7-backup` = `5cafa46b5b` (NEVER move). `vorflux/mu-r6-handoff` left as is.
- master = `7a8fd9f937` at round start. NO master merge this round; check `git ls-remote` for the current master before the next merge decision (Ember rules on it).

## What round 6 did

- The pushed head `ee497ef341` was red in 10 engine-parity files (Step 0's gates never ran them; found by the managed tally run). All 10 are green now:
  - `belief-purge-ledger`, `fact-purge-receipt-e2e`: master #11252 (GST-5605) made the derived-stream purge read cross-source raw SQL in the merge; the typed members now send master's statement (null-or-named source, source_id column), the Rust store serves the cross-source read and names the owning source, and belief/purge.ts calls the members again (also `listKnownBeliefSubjectKeys`).
  - `facts-trust`: the Rust store answers the #11308-restructured unslotted-transition member's 8 columns (id, source_id, entity_slug, valid_from, source_markdown_slug, fact, attributed_to, kind).
  - `recall-members`, `served-arg-reads-facts`, `slot-ends-callers`, `slot-ends-refusal`, `slot-ends-unslotted-gap`: 944cb20d84's `lacksRawSql` split stopped the pool members being called on SQL arms, breaking the harness's members-on-every-arm contract; the callers call the members on every arm again (same statements, the pins hold them).
  - `writer-status`: master #11263's `fast_import_active` diagnostic set added to the direct-read expectation (the Rust store already served it).
  - `slug-normalize`: 4 stop pins (lane E, RUST_ENGINE.md row 50) expired 2026-12-09; per Ember's ruling the due date moved to 2026-12-16 with the added clause "Rust store must serve exact capital-stored spellings (swap from PGLite/Postgres can carry them)". No permanent named loss. Only the due date changed.
  - A Rust unit test fix: ee497ef341 gave `list_chronicle_coverage_gap_rows` its CoverageGapSpec; the unit test now passes the default spec (cargo test -p gbrain-store --lib was uncompilable at the old head).
- The 16 facts-rest SQL-text pins re-captured from the typed members (test/facts-rest-sites-sql-pin.test.ts 63/63). The 8 stale ones (listNearestFacts x5, listContestedProposalPairs x3) carry master's own statement (only #11268's quarantine fragment changed in them). listSlotRows/listCallOffCueFacts render #11308's WITH cand restructure. listPoolEntityPairs remote pins what the test's run renders (dd0fbf3a / 26973) — the mu-r6 handoff probe used the wrong filter call (fc65242d / 26844 does not match the test); Ember confirmed.
- The shadow adapter digests were stale at `ee497ef341` (the last four commits changed store members); regenerated.

## Gate results at the pushed head ae2243e833

- no-undo: FAIL exactly the A pair, 2/835 (src/core/secret-store/marker-sql.ts -> src/core/engine-sql/secret-store.ts:184-190 HOLDING_PAGES_SQL, marker bound as $3, all six store checks; test/openclaw-skill-plugin.test.ts -> test/openclaw-skill-plugin.serial.test.ts + session-classes + session-state + test/helpers/openclaw-skill-plugin-fixture.ts, latest master change #11101 present). PR-time item: "intended move, content preserved at <path>" for Minder's no-undo ruling when the multi-user PR opens. A third failing file blocks a push.
- #11305 hand check: PASS (test/recall-question-page-search.test.ts, test/context-engine-prior-suppression.test.ts, src/core/context/prior-context.ts absent vs ad47a64a50).
- typecheck PASS; check:openclaw-plugin OK; check:regen-all all 25 artifacts fresh; check-engine-sql-dynamic ok (304 files); cargo test -p gbrain-store --lib 1958 pass / 0 fail.
- The 10 fixed files green on all 5 arms: PGLite + real Postgres 17 + embedded Rust + served env + served config (Postgres via `sudo -n pg_ctlcluster 17 main start`, DATABASE_URL with role ubuntu / password local-test-cluster on 127.0.0.1:5432, GBRAIN_TEST_ALLOW_DATABASE_URL=1).

## Pending

- The managed tally row (rust-managed-tally.tsv, stale-credential-binding.test.ts) is MEASURED at 4 equal / 0 stopped by round 6's own fresh run but NOT landed: `GBRAIN_TEST_RUST_MANAGED=1 bun test/engine-parity/rust-tally.ts --write` writes only when every file passes, and at round-6 start slug-normalize was red. Re-run it now that slug-normalize is green (takes about 1.5 h; addon first: `bun run rust:build` with CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu10r6, GBRAIN_RUST_ENGINE_ADDON pointing at rust/target/addon/gbrain_engine.linux-x64-glibc.node). Target: test/rust-parity-tally.test.ts 8/8. Add no pin by hand.
- Next unit after Step 1 (Ember's ruling): the Rust store must serve exact capital-stored slug spellings (swap from PGLite/Postgres can carry them), due 2026-12-16. Same lane, not a side lane. The 4 stop pins are test/rust-stop-pins/lane-1.tsv lines 19-22.
- Step 1 itself: the Unit A pair-fix batch on vorflux/mu10-delta-review (bebc7552c3) per RULING EMBER-mu-unitA-pair-fix and the carbon/neon verdicts (carbon MUST-1..4, neon MUST-1..4 overlap per the pair-fix ruling, notes 1-5). Wire test/mu10-r4-claims.test.ts into .github/workflows/rust-engine.yml with require-executed-tests. One batch, one plain fast-forward push, evidence on the evidence branch. Ember then runs a scoped Gemini pair on the fix range.

## For the next owner

Before any /ship or gstack-pregate run, run /code/garrytan/gstack/vorflux/install.sh (gstack >= 573fca1632cd; keeps Bun >= 1.4.2) so GSTACK_HOST=vorflux and CI-carry are set; coordination lines come out as VORFLUX_COORD_EVENT and go to Ember main, never gh pr comment.

CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu10r6 (one subdirectory per worktree, never /code). Work in /var/tmp/wt-mu10r6 (detached worktree of /code/garrytan/gbrain at the pushed head). Report only READY, BLOCKED, DECISION or DONE; say when your context gets high.
