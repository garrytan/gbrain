# Part 5b-C1a slice build: common brief (read in full)

Standing rules from Garry Tan for ALL Vorflux work (sessions, subagents, children, worker bots).
Before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it.
Key rules for you: keep going; tell the truth, losses included; never hide a skipped check, a failed test or a guess;
never rotate a key, never print an environment (no printenv/env/export/set/git config --list); clean up what you start.
The plan step is covered: the lane owner's build ruling (brief EMBER-5b-plan) is the approval. Do not run /autoplan.

Never write the lane owner's bot name in any committed text (code, comments, commits, TODOS). Write "the lane owner".
Privacy: no real people/companies in committed text; use alice-example, acme-example.

## What we build
Repo garrytan/gbrain. Base commit 51fe4d369b51d9c2c51132bb19cc2054925260bb (head of the part 5 branch).
Part 5 made the Rust engine refuse raw SQL. Callers that still use `engine.executeRaw` (or `requireLegacyPart5Sql`)
for the members below make init/import/search/query/get/remember/recall on Rust stop with a typed refusal.
Your job: for each member of YOUR slice, add a typed BrainEngine member on PGLite, Postgres and Rust, and switch the
caller(s) from raw SQL to the member, so the Rust engine serves the path with byte-identical output.

Inputs:
- /var/tmp/5b/cut-plan.md - the part 5b cut plan (find your slice section: members, parity scenario, callers).
- /var/tmp/5b/sel.tsv - the 55 selected rows (columns: member, class, C1, universe, command, file_line, slice, capability_group,
  owner, manifest_slices, previous_unknown, rationale, evidence, exact_stop_pins, manifest_atoms, measured_original_spans).
  Use `awk -F'\t' '$7=="5b-0N"' /var/tmp/5b/sel.tsv` for your rows.
- Historical reference: commit b8820dcf10524cd0e27a5f38de3e4b07009617f4 (already fetched; `git show b8820dcf:<path>`).
  Every member was wired there. Use it as a map of WHERE things go and as a parity-test idea source.
  BUT take the CURRENT (51fe4d) caller SQL as the reference for each member's SQL, not the historical SQL. Master moved.
  Port only member symbols; never copy whole historical files (that has undone master commits before).

## Per-member registration points (all must be done)
1. Interface declaration: `src/core/engine.ts` or an existing `src/core/engine-members/*.ts` interface file
   (c1-count, c1-privacy, decide, doctor, facts-statements, governance, jobs, ledgers, list-reads, mentions,
   part5-facade-members, persistence, read-statements). Check how b8820dcf declared it.
2. Shared SQL in `src/core/engine-sql/<domain>.ts` (one copy for both SQL engines; `check:engine-sql-ratchet`).
3. PGLite + Postgres one-line methods delegating to the engine-sql function (see existing members; on Postgres,
   reads that used executeRaw delegate via `this.executeRaw.bind(this)`, PGLite via `this.rawRead`, unless the existing
   neighbours show otherwise; WRITES outside a transaction on Postgres use `this.autocommitSql`, not `engineSql`).
4. Rust capability entry in `src/core/rust-engine/members/<area>.ts` (RUST_ENGINE_MEMBERS uses `satisfies`, so a new
   BrainEngine member does not compile until classified).
5. `src/core/rust-engine/member-access.ts`: READ_MEMBERS or the write set (test/rust-engine-member-access.test.ts).
6. Store-member in `src/core/rust-engine/store-members/<family>.ts`, e.g.
   `export const hasGuestSource: StoreMember<[], boolean> = (brain) => storeCall({ member: 'hasGuestSource' }, () => brain.hasGuestSource());`
   Most members already have a native napi function at HEAD (check `rust/crates/gbrain-napi` and the brain type in
   src/core/rust-engine). Where none exists, history built a TS composition store-member (e.g. listEmbeddingStores ->
   `async () => [...PRIMARY_EMBEDDING_TABLES]`; readFreshContentDatabase via `brain.info()`; effect-row settlers via a
   `settle(brain, '<member>', claim)` helper; probeLiveConsumerRows was a stub `async () => []` in history - verify
   that is truthful for parity, otherwise report it). store-members/index.ts spreads whole modules: a non-member helper
   exported from a family file fails test/rust-engine-store.test.ts; put helpers in common.ts or a module index.ts does
   not spread. Rust store structs use deny_unknown_fields: project inputs to the named fields.
7. Caller switch from executeRaw/requireLegacyPart5Sql to `engine.<member>(...)`. Carry EVERY wrapper over: deadlines,
   `{ signal, timeoutMs }`, source scoping, memo proxies (`batchSharedReads` in persistence/page-mutations.ts, `onceReads`
   ONCE_TYPED_READS in persistence/authority.ts, `groupReads` in persistence/group-publish.ts, `TYPED_PREPARATION_READS`
   in persistence/bounded-reads.ts), test stubs and hand-built engine shims (`executeRaw: (` object literals, `executeRaw,`
   in stub factories, proxy mocks like test/helpers/embed-projection-mock.ts). Do not swap a minimal raw read for a
   broader member on the SQL engines.
8. Refusal inventory: `test/fixtures/rule409-historical-surface.json` lists names that must NOT be on the BrainEngine
   interface (test/part5-rule409-surface-absence.test.ts pins `toHaveLength(409)`). Remove ONLY the names you really
   built and lower the pin by exactly that count. The 73 exact named stops pinned in test/part5-refusal-other.test.ts and
   test/part5-refusal-jobs.test.ts stay unchanged unless the member is built (then update that pin row too).
   Change NO other threshold, ceiling, baseline, pin or check. If a guard (module-size, function-size, engine-raw-sql
   baseline, page-body-readers, core-world-reads...) needs a row change because SQL MOVED, follow the guard's documented
   "moved from" procedure, and LIST every such baseline edit in your final report. A raw-sql baseline row may only go DOWN.
9. Other mentions to update when built: src/core/statement-deadline.ts:109 (probeLiveConsumerRows),
   src/core/persistence/bounded-reads.ts:109 (readStoredPageTier), store-members/writer-release.ts:12 comment
   (readSyncDispatchRow), engine-sql/memory-mutation-reads.ts:15 (readSourceLocalPath), engine-sql/notifier.ts:15
   (recordNotifierSyncerHost), test/part5-refusal-jobs.test.ts:129 (admitJob via brain), goldens
   test/fixtures/goldens/exports/runtime.json and types.json (resolveFrozenHits). Run `rg -n -w <member> src test` and
   handle every hit.

## Parity tests (the proof)
- Write populated three-engine parity tests in `test/engine-parity/<name>.test.ts` (pattern: parityArms/parityTest from
  test/engine-parity/harness.ts; see test/engine-parity/effect-claim-stamp-direct.test.ts). Seed real rows; prove "empty
  state" members with seeded rows too. Cover the slice's parity scenario from the cut plan. Prefer cases that drive the
  CALLER (the operation/CLI path) as well as the member, so the output is byte-identical across engines.
  The harness reset empties seeded config and singletons (use withSeededConfig / seedTrustPolicyState patterns).
  A per-test timeout below 60000 fails the run-unit-shard census.
- Registrations for each NEW parity file: a sorted row in `test/postgres-unit-arms.txt`; `bun test/engine-parity/coverage.ts --write`;
  a row in `test/engine-parity/rust-tally.tsv` (via `bun test/engine-parity/rust-tally.ts --write` or by hand from the
  3-arm output) and in `test/engine-parity/rust-managed-tally.tsv`; then `bun run regen:all`; then
  `bun test test/engine-parity/coverage.test.ts test/rust-parity-tally.test.ts`.
  Any test outside test/engine-parity that requires the addon must be a lane in .github/workflows/rust-addon-required.yml
  or rust-engine.yml plus scripts/rust-engine-pool-weights.tsv (avoid this; keep addon tests in test/engine-parity).
- Fail-first: prove each new test FAILS on the base 51fe4d code and PASSES on yours. Do it in a scratch copy, never by
  editing your branch: `rsync -a --delete --exclude node_modules --exclude rust/target --exclude .git <your wt>/ <scratch>/`,
  symlink `<scratch>/node_modules` and `<scratch>/rust/target/addon` back, then overwrite the non-test files you changed
  with `git show 51fe4d:<path>` (keep the new test files). If the case's `methods` list names members absent on the base,
  the PGLite arm fails first with declaredButNotCalled; record that and also record what the Rust arm does (named refusal).
  Record numbers per file: "<file>: base pglite x pass/y fail, rust ...; head pglite/pg/rust x pass/0 fail".
  Scratch dirs go under /var/tmp/5b/scratch-<slice>/. Delete them when done.

## How to run
- Arms: PGLite = plain `bun test <file>`. Postgres = `DATABASE_URL=postgresql://postgres@127.0.0.1:55432/<your db> GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test <file>`
  (your db is given in the slice brief; it is en_US, vector extension installed; never use another slice's db).
  Rust = `GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 bun test <file>`. The bunfig preload strips env vars not
  prefixed GBRAIN_TEST_, so pass a baseline addon only as `GBRAIN_TEST_RUST_ENGINE_ADDON=<path>`.
- The addon: your worktree's rust/target/addon is a symlink to the shared build of the base rust/ tree
  (/code/garrytan/gbrain/rust/target/addon). Wait until `ls /code/garrytan/gbrain/rust/target/addon/*.node` is newer than
  2026-12-09 08:00 UTC (a build is running) before running the Rust arm; poll with one bounded loop, not repeated sleeps.
  Do NOT change rust/ unless your slice brief says so.
- Machine: 8 CPUs, 30 GB RAM, shared by 4 slice builders. Typecheck needs ~12 GB: ALWAYS run it as
  `flock /var/tmp/5b/typecheck.lock bun run typecheck` (if it OOMs: `flock /var/tmp/5b/typecheck.lock node --max-old-space-size=16384 node_modules/typescript/bin/tsc --noEmit`).
  Run `bun run verify` as `flock /var/tmp/5b/verify.lock bun run verify`. Never run a whole-suite `bun test` with no file args.
  Never pipe test output through tail/head: redirect to a file under /var/tmp/5b/logs-<slice>/ first, then read it.
  Bun test with a missing/empty file list runs the WHOLE suite: build file lists inline and check the count.
- Targeted checks before you finish: for each member `rg -l -w <member> test` and run every hit on PGLite;
  `bun test test/rust-engine-store.test.ts test/rust-engine-shell.test.ts test/rust-engine-member-access.test.ts test/part5-rule409-surface-absence.test.ts test/part5-refusal-other.test.ts test/part5-refusal-jobs.test.ts`;
  your new parity files on all 3 arms; typecheck (with flock); `bun run verify` (with flock) - fix every failure your change caused.
  Keep a one-line log per check run (command, first result, fix). Report checks as "failed first, then passed" or
  "passed first run". Never call a fixed failure a pass.

## Git
- Work ONLY in your worktree and branch (given in the slice brief). Commit in small logical commits with plain-English
  messages (what changed for a user). Stage named paths only; never `git add -A`, never `git stash`, never rebase,
  never force anything. Do NOT push. Do NOT open a PR. Do not touch other worktrees.
- Source-line budget: whole part is capped at ~15K source lines (non-test, non-fixture). Your slice target is in the
  slice brief. Report `git diff --numstat 51fe4d369b51d9c2c51132bb19cc2054925260bb HEAD -- . ':!test' ':!**/fixtures/**'` totals.

## Final report (your last message)
- Built members (name -> SQL file, store-member route native/composition, caller(s) switched).
- Members NOT built, each as a DECISION line with the reason and the smallest next step. Never drop one silently.
- Fail-first -> pass numbers per parity file and per arm.
- Every baseline/pin/fixture edit with its reason.
- Check log (failed-first-then-passed vs passed-first-run).
- Source-line totals with the command.
- Final commit SHA on your branch; `git status --short` must be clean (except untracked rust/target symlinks).
