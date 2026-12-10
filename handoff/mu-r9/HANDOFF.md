# mu10-r9 handoff (round-9 owner -> round-10 owner): finish Option A in the owner-side member-call layer

From the round-9 owner, for the round-10 owner. Ember's rulings in force:
EMBER-mu-r8-slug-judgments (the two Step 1b items), EMBER-mu10-r6-slug-push
(the slug due date, 2026-12-16), EMBER-mu-unitA-carry-merge, EMBER-mu-r9-push-now,
EMBER-mu-r9-item1-A (Option A: carry the stored-slug scope in the session frame),
EMBER-mu-r9-save (this handoff branch).

## What happened this round (read this first)

- Item (3) seed-freshness narrowing: LANDED and GREEN (commit fd67a6fa8b on
  vorflux/mu-slug-exact). `rust/crates/gbrain-store/src/seed.rs` `claim` now skips
  only the log meta record and commit records the store's own open wrote (a record
  with an empty `writer_id`, ops on nothing but the open-time keys the scan
  already allows). Unit tests 33/33; the two new tests were red at cf0083b23e
  (fail-first: both stores were wrongly accepted) and red again with the change
  reverted. The first version keyed the own-open check on the open's incarnation
  too; that broke the config-route arm (its brain opens twice, so the seeding
  open sees the first open's records); the landed version keys on the empty
  writer alone, which holds across every open of the same store.
- The parity case for item (1) landed as a TYPED STOP on the Rust arms
  (commit 1278e4bee9 on vorflux/mu-slug-exact): `test/engine-parity/slug-normalize.test.ts`
  "a direct putPage by the exact spelling of a capital-stored page writes the
  normal form, beside the stored row" — green on PGLite + Postgres 17, typed stop
  on the 3 Rust arms. rust-tally.tsv row: slug-normalize 8 equal / 10 stopped
  (was 8/9). coverage.tsv regenerated (2600/2631; +1 on readPageSnapshot/putPage/
  listPages from the new case; the staleness the first tally run found was a
  master-advance artifact, fixed by `bun test/engine-parity/rust-tally.ts --write`).
- DECISION was sent for item (1); Ember ruled Option A (EMBER-mu-r9-item1-A):
  carry the stored-slug scope in the session frame. THE OPTION-A PLUMBING IS
  COMMITTED HERE (726a38fe39) BUT IS NOT FINISHED: see the trace below. NOTE:
  8d96642879 (the same change) was already pushed to vorflux/mu-slug-exact at
  ~18:30:35 UTC, BEFORE the EMBER-mu-r9-save ruling (~18:31) arrived — the
  remote branch therefore carries the known served-arm regression in that one
  commit. It cannot be undone without a force push, which is forbidden. The
  regression is one case on the served arms only ('every write by the exact
  spelling of a capital-stored page changes that row in place' fails with the
  publication read-back error); everything else on the branch is green.

## THE TRACE (what the next owner must fix)

On the served arms the publication never reaches the putPage ADAPTER member.
console.error entry probes (which print for failing bun tests) proved:
- the client-side consumer's `execute()` (persistence/consumer.ts, wrapped in
  `inStoredSlugScope(row, ...)` — its original, pre-existing wrap) IS entered
  with slug='Notes/Write-Cap';
- `publishMutation()` (persistence/coordinator.ts, now wrapped in
  `inStoredSlugScope(row, ...)` — added this round) IS entered with the same slug;
- the putPage member in `store-members/pages.ts` (which reads
  `currentStoredSlug()` and passes `exactSlug: true` to the store) is NEVER
  invoked on the served arms (probe never printed);
- addon-level `eprintln!` probes in `rust/crates/gbrain-store/src/pages.rs`
  (`Store::put_page`, earlier runs) show `put_page` receives
  `exact_slug=false` and the transaction's held page keys are the NORMALIZED
  spelling.

So: on the served arms the mutation callback executes (consumer execute ->
publishMutation both fire) but its `tx.putPage` call inside the transaction
body reaches the store through the OWNER'S `openStore(member)` -> napi binding
path, which bypasses every TS-side adapter. The scope is lost between
publishMutation's `publicationTransaction(engine, fn)` body and the store's
`put_page`. The fix belongs in that owner-side member-call layer — most likely
the RERUN path: `withTransactionRerun` (rust-engine/optimistic-transaction.ts)
re-runs the transaction callback from a fresh server-side context, dropping the
AsyncLocalStorage the first run set. Trace that path next.

## Files touched by the Option-A plumbing (commit 726a38fe39)

- `rust/crates/gbrain-store/src/pages.rs` — new `PutPageOptions.exact_slug`
  (serde camelCase `exactSlug`); `put_page_counting` keys the exact spelling
  when the option is set; `Store::put_page` also sets it when the open
  transaction holds the exact `(source, slug)` key (the coordinator's lock).
- `src/core/rust-engine/store-members/pages.ts` — the putPage member passes
  `exactSlug: true` when `currentStoredSlug() === slug` (the in-process
  consumer wrap the embedded arm honors).
- `src/core/rust-engine/owner-ipc/client.ts` and
  `src/core/rust-engine/served/client.ts` — both `request()` frame builders
  name `stored_slug` from `currentStoredSlug()` when the caller's chain is
  scoped.
- `src/core/rust-engine/served/session.ts` + `src/core/rust-engine/served/session-calls.ts`
  — the txn frame's `storedSlug` is read owner-side (`runInTransaction`
  verifies the claim — byte-match with the target slug plus a live row in the
  caller's permitted scope, via `withCallerAccess` + `readPageSnapshot` —
  before the callback runs scoped), and `rebuildFunction` forwards it in the
  `cbcall` frame so the client's `onCallback` re-applies it around the
  callback.
- `src/core/persistence/consumer.ts` + `src/core/rust-engine/owner-ipc/owner-ops.ts`
  — doc-comment only on consumer.execute's existing wrap; owner-ops
  `runOperation` wraps the replayed handler in the stored-slug scope.
- `test/engine-parity/slug-normalize.test.ts` — the typed stop was REMOVED so
  the case asserts the SQL behavior on every arm (this is the part that fails
  on the served arms until the trace fix lands).

## Test status at the handoff head (8d96642879 / 726a38fe39, same tree)

- PGLite + Postgres 17 (one run, `bun test ./test/engine-parity/slug-normalize.test.ts`
  with DATABASE_URL set): 18 pass / 0 fail.
- Embedded Rust arm (same command + GBRAIN_TEST_RUST_ARM=1
  GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=<worktree>/
  rust/target/addon/gbrain_engine.linux-x64-glibc.node): 18 pass / 0 fail
  (Option A works in-process).
- Served env arm (+ GBRAIN_TEST_RUST_SERVED=1): 17 pass / 1 fail — the
  op-layer case 'every write by the exact spelling of a capital-stored page
  changes that row in place' fails with the publication read-back error
  (stale content_hash). THE REMAINING GAP.
- Served config arm (+ GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=config):
  same 17/1.
- Unit tests `cargo test -p gbrain-store --lib seed::tests`: 33/33.
- The parity case's rust branch previously threw the typed stop
  `pages`/"a direct putPage by a stored spelling (the multi-user served wire
  drops the withStoredSlug scope, so the store cannot tell a scoped
  existing-page write from a direct put)" — that stop was removed when Option A
  landed; when the served-arm fix lands the case goes green everywhere and the
  rust-tally.tsv row returns to 8/9.

## Commands (copy-paste)

- Postgres: `sudo -n pg_ctlcluster 17 main start`; then
  `sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`.
- Arm runs: `env DATABASE_URL='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
  GBRAIN_TEST_ALLOW_DATABASE_URL=1 [GBRAIN_TEST_RUST_ARM=1
  GBRAIN_TEST_RUST_ADDON_REQUIRED=1
  GBRAIN_RUST_ENGINE_ADDON=<worktree>/rust/target/addon/gbrain_engine.linux-x64-glibc.node]
  [GBRAIN_TEST_RUST_SERVED=1] [GBRAIN_TEST_RUST_MU_ARM=config]
  bun test ./test/engine-parity/<file>.test.ts`
  (the bracketed vars: Rust arms only; served config adds GBRAIN_TEST_RUST_MU_ARM=config).
- Full unmanaged tally regen: `bun test/engine-parity/rust-tally.ts --write`
  (NOTE: run with `bun`, not `bun test` — `bun test` swallows the script's own
  stderr and dies on its usage message). Machine must be IDLE during a tally
  run (apple-connector flake under load).
- Managed per-file row (slug-normalize): `env DATABASE_URL=...
  GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_MANAGED=1
  GBRAIN_TEST_RUST_ADDON_REQUIRED=1
  GBRAIN_RUST_ENGINE_ADDON=<worktree>/rust/target/addon/gbrain_engine.linux-x64-glibc.node
  GBRAIN_TEST_PARITY_TALLY_OUT=/var/tmp/managed-slug.tsv
  bun test/engine-parity/rust-tally.ts --write`
- Bun gotchas: `process.stderr.write` inside a test body is swallowed — use
  `console.error` (shown for failing tests) or a Rust-side `eprintln!` in the
  addon (always shown). Bun also serves STALE transpiled modules across runs:
  `rm -rf node_modules/.cache` when a TS edit seems not to take effect.

## Managed tally status (EMBER-mu-r9-save ruling)

The managed slug-normalize tally (command above) was started three times:
- run 1 (~17:21 UTC): killed ~15 min in (ran alongside debugging work).
- run 2 (~17:50 UTC): killed ~45 min in with 488/671 parity files done,
  rust-managed-tally.tsv NOT written.
- run 3 (~18:30 UTC): RUNNING at handoff time, output
  /var/tmp/tally-managed3.log, rows target /var/tmp/managed-slug.tsv.
  IMPORTANT: run 3 used the Option-A addon (built 18:16 UTC), so its rows
  DEPEND on the Option-A plumbing — per the ruling they must NOT be pushed to
  vorflux/mu-slug-exact. Let it finish, read /var/tmp/managed-slug.tsv, and
  keep the rows for the next owner's branch.

## Branches

- `vorflux/mu-slug-exact` = 8d96642879 (pushed ~18:30:35 UTC, BEFORE the
  save ruling arrived): fd67a6fa8b (item 3, GREEN) + 1278e4bee9 (parity case
  as a typed stop + regenerated tallies) + 8d96642879 (Option-A plumbing,
  INCOMPLETE: the op-layer case still fails on the served arms).
- `vorflux/mu-r9-handoff` = 726a38fe39 (this branch, throwaway, nobody
  merges it): same tree as 8d96642879 plus this HANDOFF.md.
- Backup `vorflux/multiuser-trunk7-backup` = 5cafa46b5b (NEVER move).
  `vorflux/mu10-delta-review` frozen at 8176495f1d.
- Evidence branch `vorflux/mu10-delta-review-evidence`: `evidence/mu-slug-exact-r9/`
  holds the round-9 analysis and arm logs.

## What was NOT done this round

- Unit B was NOT started (Step 1b ended in the Option-A trace work, and the
  round's context was spent). Unit B's scope is unchanged: see
  mu10-r6-rotation-brief.md "The task: Unit B" plus the r4 brief "Unit B"
  and the Unit B notes in the r8 state file. Branch from the handoff head on
  `vorflux/mu-unitB`.
- No master merge, no master PR, no Gemini reviews, no shadow-gate or
  managed-mode work.
