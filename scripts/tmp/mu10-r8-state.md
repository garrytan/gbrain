# mu10-r8 state handoff (round-8 owner -> round-9 owner)

From the round-8 owner. Ember's rulings in force: EMBER-mu10-r6-slug-push (the slug due date, 2026-12-16,
now MET on the branch), EMBER-mu-unitA-carry-merge (Step 0, DONE).

## Where things are (verified at push)

- `rust-engine/multiuser` = `39bb3153b07dd4b893f8e528c4d4526eb3f537db` (pushed Dec 10 ~10:22 UTC, one plain
  fast-forward from 3edf7f6056). It now CARRIES Unit A: the --no-ff merge `5e59cae35f` (parents 3edf7f6056 +
  8176495f1d), plus `b167ed2e12` (clippy: the trunk itself failed -D warnings on a collapsible_if in
  generations/chronicle_events.rs, present since ee497ef341; round 7 only ran clippy on the delta branch),
  `04e0c1ce1b` (module-init cycle: Unit A's static import of persistence/page-visibility.ts in
  search/evidence.ts closed a cycle page-visibility -> search/private-visibility -> crag -> evidence that
  deterministically broke 3 parity files with "Cannot access DEFAULT_RERANK_GATE before initialization";
  fixed with the lazy `await import` pattern search/hybrid.ts already uses; reproduced red, 3 files green
  after), `39bb3153b0` (the fresh managed tally: hidden-edit-boundaries joins, stale-credential-binding
  4->5; all gains).
- Step 1 branch `vorflux/mu-slug-exact` = `cf0083b23edacb7e893e20c5ccac3ad286fd7a44` (5 commits over the
  trunk head), pushed and reported READY to Ember on Dec 10 ~13:00 UTC. Ember runs the scoped Gemini pair
  on `39bb3153b0..cf0083b23e`; do not run Gemini yourself. Done condition met: the 4 lane-1.tsv pin rows
  are gone and slug-normalize.test.ts is 17/0 on all 5 arms (PGLite, real Postgres 17, embedded, served
  env, served config). Tallies: rust-tally.tsv slug-normalize 8/9, rust-managed-tally.tsv 8/9 (the
  managed row measured by the documented per-file run), rust-parity-tally 8/8. See
  evidence/mu-slug-exact/ on `vorflux/mu10-delta-review-evidence` = `34f048f19f` for the revert table and
  the three judgment calls the pair should read.
- Backup `vorflux/multiuser-trunk7-backup` = `5cafa46b5b` (NEVER move). `vorflux/mu10-delta-review` stays
  frozen at `8176495f1d`. master moved to at least 8 commits past the trunk's last merge; NO master merge
  ran this round (ruled out; report DECISION if one looks needed).
- Base-owned no-undo: the check now reads 3/851 (the known A pair plus src/core/last-retrieved.ts, changed
  by master #11339 2d91f8067 after the trunk's last master merge). The pushed trunk fails identically, so
  it is NOT the slug branch's undo; the trunk's next master merge carries it. The "a third file blocks the
  push" rule from the r8 brief predates this master move - it is a master-advance artifact, not an undo.

## What round 8 did

- Step 0 DONE (pushed, verified, all gates green; the managed tally ran twice - run 1 hit a load flake in
  apple-contacts-connector-sync-end-to-end while cargo test ran alongside, plus the cycle defect above,
  and refused its write; run 2 on an idle machine was fully green and wrote the TSV. NEVER run cargo or
  heavy jobs alongside a tally: the apple connector file fails under load and passes 2/0 alone on a spare
  DB - the known connector-under-load pattern).
- Step 1 READY (see above). Key mechanics the next owner needs if the pair asks for fixes:
  - The served arms run store members in the OWNER process, so the stored-slug AsyncLocalStorage
    (withStoredSlug) does NOT travel across the IPC. Any write-members behavior that depends on it must
    live in the store's own resolution (resolve_stored_slug in rust/crates/gbrain-store/src/pages.rs,
    exact spelling first, then the normal form) - that is why the wrapper-level refuseLegacySpelling was
    removed rather than scope-conditioned.
  - A commit-log store that committed nothing but its own open rows is fresh for a seed (seed.rs skips
    every commit-log key; a data write always leaves a non-log key). This unblocked the 4 seeding cases on
    the served arms and closed the expired multiuser SEED_ON_LOG_STOP pin (due 2026-12-09) without a date
    move.
- What is NOT done this round: Unit B (nothing built), no master merge, no master PR, no Gemini run by us.

## Unit B for the next owner (Step 2, unchanged scope)

Scope per mu10-r6-rotation-brief.md "The task: Unit B": N3-4 (evidence.ts queryLexemes over-drop; keep the
approach reusable - the master privacy PR has the same over-drop), N3-5 (page-edit.ts mid-line
cross-boundary edit), N3-6 (page-append.ts regionTail / segmentedRegionTail under caller authority; fix the
vacuous test regex), N3-7 (a-d: editionView generation, segmented header split, pages.ts body:'none',
fail-first tests for recall, assemble_evidence, queryFillPage, fetch, segmented reads/edits), N3-8 stays
8/8, N3-9 test part (extract-timeline dead branch and OR assertion), carbon round 3: C3-4, C3-6, C3-7, C3-8,
C3-9; C3-5 sends a DECISION FIRST. Earlier PARTIAL ids (NM1, NM3 incl. declarations.scan pre-filter,
CNEW-1/3/4/5/6/7, NN7, NN8, CNEW-8, R1 N2/C1/C2, N4/C4, N6/C5, N8): name the closing commit or name it a
remaining partial. Build on the Step 0 trunk head 39bb3153b0 (or the slug head if Step 1 is still in
review), branch `vorflux/mu-unitB`, separate commits per item. SIZE GATE: about 2K source lines (tests not
counted) -> DECISION before going further.

## Gates and env that worked (copy-paste; verified this round)

- Worktrees `/var/tmp/wt-mu12*`, `bun install` in each fresh one, CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/<name>
  (never under /code; `bun run rust:build` runs from the repo root, NOT rust/ - cargo from rust/).
- Postgres: `sudo -n pg_ctlcluster 17 main start`; the role password resets after restarts:
  `sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"` (do this FIRST; a failed
  ALTER ROLE while the cluster is down looks like a setup error).
- Arm runs: DATABASE_URL='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
  GBRAIN_TEST_ALLOW_DATABASE_URL=1, plus GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1
  GBRAIN_RUST_ENGINE_ADDON=<worktree>/rust/target/addon/gbrain_engine.linux-x64-glibc.node,
  GBRAIN_TEST_RUST_SERVED=1 for the served arm, + GBRAIN_TEST_RUST_MU_ARM=config for served-config,
  GBRAIN_TEST_RUST_MANAGED=1 for the managed arm. A spare DB for isolated reruns:
  `sudo -n -u postgres createdb gbrain_test_r8flake` (create it BEFORE the run, not after).
- Long tally runs: redirect to a file, NEVER pipe through `tail` (it eats the failing file's name). The
  failing file list is the `rust-tally: test/... failed` lines in the log. Keep the machine IDLE during a
  tally --write (the apple-connector flake above). The managed tally is ~95 min; the unmanaged
  rust-tally.ts --write with the PG arm is ~85 min.
- The tally pin rows for a REVIEW branch: run the full rust-tally.ts --write, and measure the managed row
  per file with GBRAIN_TEST_PARITY_TALLY_OUT=<rows.tsv> (the lane's documented method; the trunk's managed
  tally regen lands it properly when the branch merges).
- Gate commands: `bun run typecheck`; `bun scripts/regen-all.ts --check` (adapter-file edits in
  src/core/rust-engine/store-members/ make src/shadow/adapter-digests.generated.ts stale - run
  `bun scripts/build-adapter-digests.ts`); `bun scripts/check-master-preserved.ts --head HEAD` (the
  served/arm status of the A pair vs the new third file is above); #11305 hand check (3 files absent);
  `cargo test -p gbrain-store --lib` (1958/0) + `cargo clippy -p gbrain-store -- -D warnings` from rust/;
  core sets (pg 122/0, embedded 122/0, served-env 123/0, served-config 123/0); delegated-execution 37/0;
  6-file set 45/0; managed pins 9/0 embedded + the ruled cancel_write_request pair on served.
- Never `git stash` on /code; never rebase or force-push; one plain ff push per batch. Report only READY,
  BLOCKED, DECISION or DONE. Before any /ship or gstack-pregate run:
  `bash /code/garrytan/gstack/vorflux/install.sh`.
