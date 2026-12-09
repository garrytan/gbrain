# 5b-04 rotation handoff

Checkpoint: `61e67d5821` is the latest committed 5b-04 work. The shared worktree deliberately has unstaged progress for `listFactQuotedPageMatches`; preserve it unchanged.

## Completed commits

- `eba73857b3` — `bumpPageRetrievals`
  - Typed SQL/PGLite/Postgres/Rust write route; `last-retrieved.ts` caller migrated.
- `016889b873` — `findPagesByTitles`
  - Typed alias-fanout read with native Rust route; `alias-fanout.ts` caller migrated.
- `f8afbc8f47` — `hasGuestSource`
  - Typed CLI/import read with native Rust route; `guests/marker.ts` caller migrated.
- `d81a57f79a` — `readExactSnippetChunks`, `listExactRescanChunks`
  - Typed exact-search reads with native Rust routes; both `search-exact.ts` raw calls migrated.
- `b2211cec7a`, `749a0fc867` — `readRetirementHop`
  - Typed entity read with native Rust route; resolution and privacy-mode callers migrated.
- `cb1ca12e13` — `countPendingProjectionPages`, `countEmbeddingHeldPages`, `projectionRebuildProgress`, `readProjectionReadinessGeneration`, `readProjectionReadiness`
  - Retrieval/readiness SQL moved behind typed engine members; all native except the truthful Rust zero-result composition for embedding-held pages.
- `57a65f5abb` — `probeTargetRows`, `resolveFrozenHits`
  - Typed list/chunk reads with native Rust routes; `explain-target` and evidence delivery migrated.
- `61e67d5821` — `readWindowChunk`, `countPageChunks`, `readStoredSlugSpellings`
  - Typed page-window and stored-spelling reads with native Rust routes; `get-page-body` and scalar-slug callers migrated.

These commits build 16 of the 17 selected 5b-04 members. The only remaining member is `listFactQuotedPageMatches`.

## Completed evidence

All commands used the 5b-04 Postgres arm database `gbrain_s4`.

| Member(s) | Base fail-first | Head PGLite | Head Postgres | Head Rust |
|---|---|---:|---:|---:|
| `bumpPageRetrievals` | recorded before compaction; missing member on base | passed | passed | served |
| `findPagesByTitles` | 7 pass / 2 fail PGLite (missing method) | 9 pass / 0 fail | 9 served / 0 refusal | 2 equal; 7 unrelated unserved typed refusals |
| `hasGuestSource` | 0 pass / 1 fail PGLite (missing method) | 1 / 0 | served | 1 equal / 0 stopped |
| exact reads | 7 pass / 2 fail PGLite (missing methods) | 5 / 0 direct parity; operation test 19 / 0 | 5 / 0 | 5 equal / 0 stopped |
| `readRetirementHop` | 0 / 1 PGLite and PG (missing method); Rust isolated after reference failure | 1 / 0 | 1 / 0 | 1 equal / 0 stopped |
| readiness/retrieval five | 0 / 6 each arm in original worker report; later handoff records 0 / 2 parity cases | 6 / 0 original report | 6 / 0 original report | 6 equal / 0 stopped original report |
| `probeTargetRows`, `resolveFrozenHits` | 0 / 2 PGLite, PG, Rust | 2 / 0 | 2 / 0 | 2 equal / 0 stopped |
| Group A three | window: 0 / 2 PGLite; spelling: 0 / 1 PGLite | 23 / 0 Group-A parity/seams | 38 / 0 Group-A parity/seams | 3 / 0; window 2 equal and spelling 1 equal |

Other completed targeted checks include raw-SQL and silent-read-catch ratchets after the earlier groups; standalone typecheck passed after exact-search work. Do not claim a final branch-wide typecheck or full verify after the later commits: concurrent/incomplete facts work prevented it.

Known unrelated check status: `test/rust-engine-member-access.test.ts` has pre-existing stale member registrations (reported as 16–18 names during this work); its served-member classification checks passed for the new members.

## Unfinished: `listFactQuotedPageMatches`

The cancelled `build-facts` task left intentional unstaged work. Cancellation reason supplied by the task platform: `Task 'build-facts' was cancelled`; no additional cause was provided. No build/test job is running.

Unstaged paths that belong to this member:

- `rust/crates/gbrain-store/src/facts/quote.rs`
- `rust/crates/gbrain-napi/src/families/facts_trust.rs`
- `src/core/engine-members/facts-statements.ts`
- `src/core/engine-sql/facts-trust.ts`
- `src/core/rust-engine/members/facts.ts`
- `src/core/rust-engine/owner-ipc/routes.ts`
- `src/core/rust-engine/store-members/facts-trust.ts`
- `src/core/search/transcript-quote.ts`
- `test/engine-parity/facts-quoted-page-matches.test.ts` (untracked)

Current intended route:

1. The shared SQL member in `engine-sql/facts-trust.ts` accepts `{ ids, pageTypes, backstop }`, retains the existing three provenance branches (source markdown slug, derivation input page, backstop `source_session`), preserves `changed`/page-version semantics and orders by fact ID/page ID.
2. `factsFromQuotedPages` now invokes `engine.listFactQuotedPageMatches`; `quoteFacts` receives the typed member alongside its still-required `executeRaw` owner-tier read.
3. Rust store work ports the equivalent provenance route in `facts/quote.rs`; N-API exposes `list_fact_quoted_page_matches`.
4. Finish the TypeScript member interface/facades and Rust access/store registrations, then resolve current compile/test failures without overwriting these unstaged edits.
5. Perform fail-first in a scratch copy against `51fe4d` with the parity test retained, then run PGLite, `gbrain_s4` Postgres, and Rust addon arms. Record exact counts.

## Required global integration after facts is complete

Do this once after all 17 members are finished; the workers deliberately left these shared/global paths alone.

1. Remove from `test/fixtures/rule409-historical-surface.json`:
   - `countEmbeddingHeldPages`
   - `countPageChunks`
   - `countPendingProjectionPages`
   - `listFactQuotedPageMatches`
   - `probeTargetRows`
   - `projectionRebuildProgress`
   - `readProjectionReadiness`
   - `readProjectionReadinessGeneration`
   - `readRetirementHop`
   - `readStoredSlugSpellings`
   - `readWindowChunk`
   - (Earlier committed groups already removed `bumpPageRetrievals`, `findPagesByTitles`, `hasGuestSource`, `readExactSnippetChunks`, `listExactRescanChunks`.)
2. Recalculate, do not guess, the Rule409 fixture length pin in `test/part5-rule409-surface-absence.test.ts`.
3. Add the new parity files sorted to `test/postgres-unit-arms.txt`:
   - `facts-quoted-page-matches.test.ts`
   - `page-window-chunk-reads.test.ts`
   - `retrieval-coverage.test.ts`
   - `retirement-hop.test.ts`
   - `search-delivery-direct.test.ts`
   - `stored-slug-spellings.test.ts`
4. Update `test/engine-parity/coverage.ts` family assignments and run `bun test/engine-parity/coverage.ts --write`. Follow the current repository mechanism for any Rust tally/managed tally rows.
5. Update `test/engine-surface-coverage.test.ts`, `test/helpers/postgres-engine-sql-cases.ts`, Rust owner-IPC/write-map classifications as each member requires.
6. Prune only the raw-SQL baseline rows that fell from caller migrations:
   - `ops/get-page-body.ts` 2 -> 0
   - `ops/slug-params.ts` remove sole row
   - `ops/search.ts` 1 -> 0
   - `search/evidence-delivery.ts` 2 -> 1
   - resolver retirement route decreases by one
   - retrieval/readiness and transcript-quote rows as the current ratchet reports
7. Run `bun run regen:all --goldens`; retain generated plugin output exactly, even though `git diff --check` flags Unicode/template whitespace in that generated bundle. Manually trimming it makes `check:openclaw-plugin` stale.
8. Run focused typecheck/gates and hand off the final integration to the main integration process; do not independently rerun full verify per group.

## Repository state at handoff

- Branch head: `61e67d5821`
- No running builds or tasks.
- Deliberately dirty only for unfinished facts paths listed above; do not discard, reset, stash, or overwrite them.
- Non-test/non-fixture source total against base (before the uncommitted facts member): `1135 additions, 572 deletions, net +563` from:
  `git diff --numstat 51fe4d369b51d9c2c51132bb19cc2054925260bb HEAD -- . ':!test' ':!**/fixtures/**'`

## EMBER-5b-held-pages-gap correction checkpoint

- Correction commit: `045c5fef34 Keep embedding-held pages off the engine surface`.
- `countEmbeddingHeldPages` was removed from `BrainEngine`, both SQL façades, Rust member/capability/access surfaces, and public parity coverage. The historical Rule409 fixture entry remains unchanged.
- `countEmbeddingHeld` again uses the established SQL helper on SQL engines and calls `requireLegacyPart5Sql(engine, 'countEmbeddingHeldPages')` before raw SQL, producing the pinned typed refusal on Rust:
  `{ code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=countEmbeddingHeldPages capability=raw_sql outcome=none written=nothing' }`.
- Added named C1a gap owner: `embedding-held pages: later 5b slice, not C1a`.
- Fail-first: the new Rust refusal pin failed against the old zero stub (received no refusal). Final focused Rust refusal pin passed.
- Focused checks: Rust held-page refusal pin passed; SQL Postgres readiness/JIT suite passed 4/4; remaining retrieval-coverage parity passed 5/5. Rule409 test confirms fixture uniqueness/sorting but its historical-absence assertion remains red only for ten other unintegrated 5b-04 typed members (not `countEmbeddingHeldPages`). Engine-surface coverage likewise remains red only for the other unintegrated 5b-04 members plus unfinished facts work; held pages is absent from both lists.
- Typecheck was run once and is blocked only by preserved concurrent/uncommitted facts/R3 errors: `entity-duplicates` privacy literal, facts meta-hook missing `listFactQuotedPageMatches` through a narrow Pick, and evidence-delivery `FrozenHitRow` record typing.
- No full verify or regeneration was run.

## One-time 55-route C1a sweep

1. Unsafe stub corrected above: `src/core/rust-engine/store-members/retrieval-coverage.ts:30-33` previously returned a zero held-embedding count while ignoring brain, scope, and relevance.
2. `rust/crates/gbrain-store/src/persistence/effect_scans.rs:153-165` `listEffectRecoveries` validates inputs and unconditionally returns `Ok(Vec::new())`. It is documented native absence for a missing worktree recovery model, but the owner instruction requests the same refusal/gap/pin treatment. This is a **DECISION / scope gap**: no code was committed for it, no storage was introduced, and its native route remains untouched. The next owner decision must name its later-slice owner and whether to remove the native route and restore a legacy `raw_sql` refusal.
3. No other unconditional `[]`, `{}`, `null`, `0`, or scope-ignoring no-op was found among the selected 55 routes. Data-dependent empty/null guards were reviewed and are not placeholders.

## Cancellation / process status

- The prior `build-facts` task was cancelled by the task platform without a stated cause; its unstaged work remains preserved.
- An accidentally started `cargo check -p gbrain-napi && cargo test -p gbrain-store effect_scans` was stopped immediately at owner direction. `cargo check` had completed in 49.86s; the test phase was killed before completing. Do not treat it as test evidence.
