# 5b-03 handoff evidence — named sync/import routing

## Final state

- Branch: `vorflux/part5b-c1a-s3`
- Final SHA: `97cfd943b1fcd7d16f51877b83822d24a175ec7a`
- Base: `51fe4d369b51d9c2c51132bb19cc2054925260bb`
- Local commits, in order:
  1. `0ade7dadb1` — `Route sync reads through engines`
  2. `2d19634756` — `Cover routed sync engine members`
  3. `97cfd943b1` — `Refresh generated engine artifacts`
- Worktree was clean after the final commit.
- Source-only delta against base (excluding `test/**` and fixtures): 1,182 added, 825 deleted, net +357.

## Built members: caller, SQL implementation, and Rust store route

Every row below is exposed through both Postgres and PGLite facades and classified in the Rust engine member table.

| Member | Primary callers switched | Shared SQL route | Rust store route |
|---|---|---|---|
| `admitJob` | `minions/queue.ts`; idempotency coalesce helper | `engine-sql/jobs.ts#admitJob` | `store-members/jobs.ts#admitJob`; calls native `brain.admitJob`, with a transaction capacity probe only when policy requires lock/capacity checks |
| `isSourceClaimed` | `persistence/sync-authority.ts` | `engine-sql/sources.ts#isSourceClaimed` | `store-members/write-misc.ts#isSourceClaimed` -> native `brain.isSourceClaimed` |
| `listQuarantinedSlugs` | `quarantine.ts` | `engine-sql/sources.ts#listQuarantinedSlugs` | `store-members/cli-sources.ts#listQuarantinedSlugs` -> native `brain.listQuarantinedSlugs` |
| `readReasonPurgeTombstones` | `reason-trailers.ts`, `page-state/versions.ts`, `repair/purged-change-reasons.ts` | `engine-sql/sources.ts#readReasonPurgeTombstones` | `store-members/cli-sources.ts#readReasonPurgeTombstones` -> native `brain.readReasonPurgeTombstones` |
| `readSourceMaxPageId` | `persistence/file-claims.ts`, `persistence/sync-hold-delete.ts` | `engine-sql/file-claims.ts#readSourceMaxPageId` | `store-members/file-claims.ts#readSourceMaxPageId` -> native `brain.readSourceMaxPageId` |
| `listFileClaimCandidates` | `persistence/file-claims.ts`, `persistence/sync-hold-delete.ts` | `engine-sql/file-claims.ts#listFileClaimCandidates`; uses fragment rendering to bind the path/URI branches safely | `store-members/file-claims.ts#listFileClaimCandidates` -> native `brain.listFileClaimCandidates` |
| `listMentionSourceIds` | `mentions/pass.ts` | `engine-sql/mention-pass.ts#listMentionSourceIds` | `store-members/mention-pass.ts#listMentionSourceIds` -> native `brain.listMentionSourceIds` |
| `readPageStampTimes` | `commands/extract.ts` | `engine-sql/mention-reads.ts#readPageStampTimes` | `store-members/mention-pass.ts#readPageStampTimes` -> native `brain.readPageStampTimes` |
| `pruneSatisfiedWantedMarkers` | `notifier/store.ts` | `engine-sql/notifier.ts#pruneSatisfiedWantedMarkers` | `store-members/notifier.ts#pruneSatisfiedWantedMarkers` -> native `brain.pruneSatisfiedWantedMarkers` |
| `recordNotifierSyncerHost` | `notifier/store.ts` | `engine-sql/notifier.ts#recordNotifierSyncerHost` | `store-members/notifier.ts#recordNotifierSyncerHost` -> native `brain.recordNotifierSyncerHost` |
| `readPageDatabaseOnlyReason` | `persistence/mirror-read-only.ts`, `persistence/unbound-source.ts`, `persistence/origin-twins.ts` | `engine-sql/write-guards.ts#readPageDatabaseOnlyReason` | `store-members/write-guards.ts#readPageDatabaseOnlyReason` -> native `brain.readPageDatabaseOnlyReason` |
| `readPageFileOrigin` | `facts/facts-home.ts`, `facts/unfenced-facts.ts`, `write-through.ts` | `engine-sql/facts-cycle.ts#readPageFileOrigin` | `store-members/facts-cycle.ts#readPageFileOrigin` -> native `brain.readPageFileOrigin` |
| `readSourceLocalPath` | filing rules, rename/slug/frontmatter repair, fact forget/fence, page and memory mutations | `engine-sql/memory-mutation-reads.ts#readSourceLocalPath` | `store-members/memory-mutation-reads.ts#readSourceLocalPath` -> native `brain.readSourceLocalPath` |
| `readStoredPageHead` | `persistence/page-mutations.ts` | `engine-sql/page-mutation-reads.ts#readStoredPageHead` | `store-members/page-mutation-reads.ts#readStoredPageHead`; composes `body_storage` from native `brain.readStoredPageLabels` because it is stored with labels |
| `readSyncDispatchRow` | `sync-dispatch-read.ts` | `engine-sql/sync-dispatch.ts#readSyncDispatchRow`; preserves the one-row raw statement shape required by the GBRA-133 statement-count test | `store-members/cli-reads-import.ts#readSyncDispatchRow`; composes source, binding, receipt, and managed-mode data |

Additional preparation-read registration: `bounded-reads.ts` includes `readSourceMaxPageId`, `listFileClaimCandidates`, `readPageDatabaseOnlyReason`, `readStoredPageHead`, `readSourceLocalPath`, and `readPageFileOrigin`, so their Postgres work stays within the claim deadline.

## Fail-first proof, then parity result

All four new parity files were copied into a scratch tree whose non-test implementation files were restored to the base SHA. The base did not expose these members, so each case failed before executing any arm-specific capability path.

| Parity file | Base result | Base PGLite arm | Base Postgres arm | Base Rust arm | Head result | Head PGLite arm | Head Postgres arm | Head Rust arm |
|---|---:|---|---|---|---:|---|---|---|
| `sync-routing-reads-direct.test.ts` | 0 pass / 3 fail | 0 served, 0 typed refusals, 0 capability exclusions | 0 served, 0 typed refusals, 0 capability exclusions | 0 equal, 0 typed stops, 0 expected divergences | 3 pass / 0 fail | 3 served, 0 typed refusals, 0 capability exclusions | 3 served, 0 typed refusals, 0 capability exclusions | 3 equal to PGLite, 0 typed stops, 0 expected divergences |
| `sync-routing-file-claims-direct.test.ts` | 0 pass / 3 fail | 0 served, 0 typed refusals, 0 capability exclusions | 0 served, 0 typed refusals, 0 capability exclusions | 0 equal, 0 typed stops, 0 expected divergences | 3 pass / 0 fail | 3 served, 0 typed refusals, 0 capability exclusions | 3 served, 0 typed refusals, 0 capability exclusions | 3 equal to PGLite, 0 typed stops, 0 expected divergences |
| `sync-routing-notifier-direct.test.ts` | 0 pass / 2 fail | 0 served, 0 typed refusals, 0 capability exclusions | 0 served, 0 typed refusals, 0 capability exclusions | 0 equal, 0 typed stops, 0 expected divergences | 2 pass / 0 fail | 2 served, 0 typed refusals, 0 capability exclusions | 2 served, 0 typed refusals, 0 capability exclusions | 2 equal to PGLite, 0 typed stops, 0 expected divergences |
| `sync-routing-job-admission-direct.test.ts` | 0 pass / 3 fail | 0 served, 0 typed refusals, 0 capability exclusions | 0 served, 0 typed refusals, 0 capability exclusions | 0 equal, 0 typed stops, 0 expected divergences | 3 pass / 0 fail | 3 served, 0 typed refusals, 0 capability exclusions | 3 served, 0 typed refusals, 0 capability exclusions | 3 equal to PGLite, 0 typed stops, 0 expected divergences |

Totals: base 0 pass / 11 fail; head 11 pass / 0 fail. On head all 11 cases served on PGLite and Postgres, and all 11 were equal to PGLite on Rust. There were no typed refusals, typed stops, capability exclusions, or expected divergences in this new coverage.

The final focused command also included SQL-text and surface coverage tests: 38 pass / 0 fail.

## Pins, registrations, golden files, documentation, and baseline changes

### Test and surface registrations

- `test/engine-parity/coverage.ts`: added four families mapping all 15 new members to the four parity files.
- `test/engine-parity/coverage.tsv`: regenerated. Coverage changed from 789/1029 to 804/1044; all 15 entries are `serves` on Rust.
- `test/postgres-unit-arms.txt`: registered the four new parity files for the Postgres lane.
- `test/engine-surface-coverage.test.ts`: added all 15 members to the explicit interface classification list so no public member is unclassified or uncalled.
- `test/helpers/postgres-engine-sql-cases.ts`: added one out-of-scope SQL-text classification bucket for the 15 typed sync-routing/admission members.
- `test/fixtures/goldens/sql-text/_classification.json`: regenerated from that classification.
- `test/fixtures/goldens/exports/runtime.json` and `types.json`: regenerated public export/method goldens to add all 15 members.
- `test/fixtures/rule409-historical-surface.json`: removed these names now deliberately exposed: `admitJob`, `isSourceClaimed`, `listFileClaimCandidates`, `listMentionSourceIds`, `listQuarantinedSlugs`, `pruneSatisfiedWantedMarkers`, `readPageDatabaseOnlyReason`, `readPageFileOrigin`, `readPageStampTimes`, `readReasonPurgeTombstones`, `readSourceLocalPath`, `readSourceMaxPageId`, `readSyncDispatchRow`, `recordNotifierSyncerHost`.
- `test/part5-rule409-surface-absence.test.ts`: lowered the historical fixture/count pin from 409 to 395 after the 14 historical names moved onto the public engine surface. `readStoredPageHead` was not present in the historical fixture, so it does not affect that count.
- `rust/docs/store/cli-reads-import.md`: updated the old statement that no typed sync routing read existed; now documents `brain.readSyncDispatchRow` and the composed Rust answer.
- `changelog.d/part5b-c1a-s3.md`: documents Rust support for named sync/import routing reads.

### Ratchet baselines, all lowered or removed because typed members eliminated caller raw SQL

- `scripts/engine-raw-sql-baseline.tsv`: pruned 26 stale raw-SQL rows. The changed source paths are:
  - `src/commands/extract.ts`
  - `src/core/cycle/filing-rules.ts`
  - `src/core/facts/facts-home.ts`
  - `src/core/facts/fence-write.ts`
  - `src/core/facts/forget.ts`
  - `src/core/facts/unfenced-facts.ts`
  - `src/core/mentions/pass.ts`
  - `src/core/minions/idempotency-coalesce.ts`
  - `src/core/minions/queue.ts`
  - `src/core/notifier/store.ts`
  - `src/core/page-state/versions.ts`
  - `src/core/persistence/file-claims.ts`
  - `src/core/persistence/memory-mutations.ts`
  - `src/core/persistence/mirror-read-only.ts`
  - `src/core/persistence/origin-twins.ts`
  - `src/core/persistence/page-mutations.ts`
  - `src/core/persistence/sync-authority.ts`
  - `src/core/persistence/unbound-source.ts`
  - `src/core/quarantine.ts`
  - `src/core/reason-trailers.ts`
  - `src/core/repair/frontmatter.ts`
  - `src/core/repair/purged-change-reasons.ts`
  - `src/core/repair/rename-identity.ts`
  - `src/core/repair/slug-spelling.ts`
  - `src/core/sync-dispatch-read.ts`
  - `src/core/write-through.ts`

  Reasons: each count fell because the listed caller changed from `executeRaw` to a typed engine member; rows at zero were removed.

- `scripts/module-size-limits.tsv`: lowered the `src/core/minions/queue.ts` ceiling from 2574 to 2259 because extracting job admission into `engine-sql/jobs.ts` shrank the queue implementation.
- `scripts/function-size-baseline.tsv`: removed the two obsolete `MinionQueue.add` rows (498-line method and 359-line nested transaction callback). The method is now 205 lines, below the 300-line baseline threshold.
- `scripts/silent-read-catches-baseline.tsv`: removed `src/core/cycle/filing-rules.ts#resolveBrainRepoPath capability_refusal_swallowed` because the typed `readSourceLocalPath` route eliminated that catch pattern.

### Generated artifacts

- `internal/docs/designs/rust-engine/status.md`
- `plugins/gbrain-context-engine/index.js`
- `src/shadow/adapter-digests.generated.ts`

These were regenerated by `bun run regen:all --goldens`. The plugin contains generator-emitted trailing whitespace, so `git diff --check` reports it; `bun run regen:all --check` confirms all 25 generated artifacts are fresh. The generated state was committed rather than manually altered.

## First failed verification run and fixes

The initial `bun run verify` after implementation failed as follows; each was fixed before the final run.

1. **Parallel typecheck timed out at the verifier’s 120-second per-check budget.**
   - Fix: standalone locked typecheck completed with zero errors; the final verifier’s typecheck completed in 73 seconds.

2. **Generated artifact freshness failed** for the Rust engine status page, OpenClaw plugin, and shadow adapter digests.
   - Fix: regenerated with `bun run regen:all --goldens` and committed all three outputs. `bun run regen:all --check` later reported all 25 artifacts fresh.

3. **Module and function ratchets were stale after the queue shrink.**
   - Fix: lowered the queue module ceiling to 2259 and removed the now-under-limit `MinionQueue.add` baseline rows.

4. **Silent-read-catches ratchet had one stale filing-rules row.**
   - Fix: removed the eliminated row from its baseline.

5. **Raw SQL ratchet had 26 stale rows.**
   - Fix: pruned the counts after replacing those caller-side raw reads/writes with typed engine members. No counts increased.

6. **Dynamic engine-SQL guard rejected the first implementation.**
   - The guard found hand-written positional placeholders in `file-claims.ts` and `sources.ts`, and a composed/interpolated `MANAGED_MODE_SQL` fragment in `sync-dispatch.ts`.
   - Fix: changed file-claim predicates to `sqlFragment`/`renderFragment`, changed the quarantine query to a trusted constant fragment with a bound source id, and retained the routing row as one fixed raw statement using the literal managed-mode subquery. This preserves GBRA-133’s top-level `executeRaw` statement-count contract while satisfying the dynamic SQL guard.

7. **`sync-dispatch-read-gbra133` failed during the temporary fragment conversion.**
   - Cause: its instrumentation patches `engine.executeRaw`, while the fragment form used `run`; the row was no longer observed and one direct parity wrapper did not offer `run`.
   - Fix: retained the constant one-statement `executeRaw` routing route described above. The GBRA-133 test passed on PGLite and Postgres afterward.

Final `bun run verify` result: 111 pass, 0 fail, 1 expected self-skip (`check:moved-skills`, no destination configured).

## Limits, decisions, and caveats

- **No required 5b-03 member was left unbuilt.** All 15 planned members are implemented and parity-covered on all three arms.
- **`readStoredPageHead` is intentionally narrowed.** It returns type, trust tier, title, frontmatter, and `body_storage`, but not page id. The caller already has `{ sourceId, slug }`. Rust composes `body_storage` from `readStoredPageLabels` because native storage keeps that value there.
- **`listMentionSourceIds` uses byte ordering (`COLLATE "C"`)** to make ordering equal across SQL/Rust rather than the base’s locale-dependent plain `ORDER BY id`.
- **The claimed-source parity fixture does not call the ordinary worktree claim helper on Rust.** That helper currently needs raw SQL (`getWorktreeBinding`) and would stop on Rust. The test writes an equivalent source binding through native Rust store primitives, then proves the normal `isSourceClaimed` and `readSyncDispatchRow` behavior. This is a fixture limitation, not a member refusal; all three completed parity arms have 0 typed stops.
- **Confirming-read registrations use existing proxy names.** `readNotifierStatusRows` and `listWaitingByQueue` are used as confirmation witnesses because a wanted-marker read and `getJob` are not standalone public engine members. `readNotifierStatusRows` was already listed in Rust member metadata but is not a native store member yet.
- **`isOriginTwinPage(engine: object)` remains a cast-typed adapter**, matching its sibling typed adapters (`mirror-read-only` and `unbound-source`), rather than widening that legacy object signature.
- **Standalone `test/rust-engine-member-access.test.ts` failed in this worktree on 16 stale listed members outside this slice.** Those names were already present in `member-access.ts` at the base SHA; the test itself was not rerun against the base, so this report does not claim a fully verified base failure. The final full verifier passed.
- **No Rust tally generator/file existed at this checkout.** `test/engine-parity/rust-tally.ts` and its tally TSV files were absent, so no tally artifact was edited; the registered parity coverage TSV records each of these 15 members as Rust `serves`.
