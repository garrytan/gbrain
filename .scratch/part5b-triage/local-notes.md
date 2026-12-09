# Local-member audit: 169 rows

## TL;DR

We learned that most missing local tokens still have live SQL product equivalents; they are not dead merely because their promised engine members are absent. Prioritize local read readiness, init/storage identity, sync routing and ordinary write completion. Results: **96 A, 13 B, 53 C, 7 D; no unresolved classifications; 0 newly carried**. Every input member appears once in `local-result.json`; status is separately 156 remaining / 13 named. This is static analysis only; no builds, tests, network messages or source edits ran.

The 13 B rows match exact named guards and existing source pins in the supplied `exact-stop-recheck.json`. They remain losses, not implementation. They were excluded from the 517 remaining-gap denominator by the parent census; do not add them back as new gaps. The 7 D private helpers are a subset of the remaining 156 assigned rows, not newly discovered additions to 590. All 14 former scope exceptions now belong to A under the authorized broad-personal-Part5 ruling.

## Evidence pins and semantics

- Master evidence: `8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2`, `/code/garrytan/gbrain`.
- Current Part5 cut: `51fe4d369b51d9c2c51132bb19cc2054925260bb`, `/code/garrytan/part5b-audit`.
- Original-only promise: `b8820dcf10524cd0e27a5f38de3e4b07009617f4`, `/code/garrytan/part5b-original` (extracted src/rust, not a Git worktree).
- Shared `parsed.json.current` means Part5, **not master**. Master lacks `requireLegacyPart5Sql` entirely. Each raw code anchor includes an exact-line match back to master where found; audit-only guards are explicitly labelled.
- Original member caller ancestry identifies the equivalent current containing function and its raw SQL. Rows identify when that equivalence runs through a differently named helper. Original measurements/declarations are always marked original-only.
- Class A means **existing local product-path debt after prerequisite closure**, not literal evidence of an executable fresh `init --rust` today. Parent verified no fresh Rust init exists; `init.ts:57-63,128,206` is an external C1 prerequisite. Global remote MCP refusal (`mcp/dispatch.ts:1024`, `engine-access-refusal.ts:14-25`) is another prerequisite, not evidence that the local function is dead.
- `c1: true` marks the core C1 capability dependency set (47 rows), including conditional core paths after earlier blockers are fixed. Doctor-only and standalone embed/stale recovery rows remain outside strict C1. Seven named-sync dependency rows are now C1 because the pinned fresh-init proof actually invokes first and incremental named sync at original test/rust-fresh-init-e2e.serial.test.ts:453,466. Other sync maintenance stays false. Only the direct contextual embedding input-hash seam in L04 remains a strict C1 dependency. It does not assert every one executes in the tiny original fixture or is the earliest failure. In particular re-init identity, archived embedding counts, file/twin routing and no-op effect settlement depend on state/options. C1 also needs external init and remote access work not counted here.

## C1 blockers first

1. **Search readiness is SQL, and loss can become `unknown`.** `ops/search.ts:426-427` calls projection readiness; `search/projection-readiness.ts:47-50` reads generation/catalog state and `:106-123` reads visible pending state then catches failure as unknown. `search/retrieval-coverage.ts:149` is the shared raw count for pending/held pages. Get/search/recall call last-retrieved updates (`ops/pages.ts:200,311`; `ops/search.ts:255,863,1246`; `ops/facts.ts:567`) whose replacement is `last-retrieved.ts:224` raw SQL. No member-specific named stop protects these 9 rows.
2. **Init has content-freshness/source and embedding identity SQL.** `commands/init.ts:1172-1174,1281,1454-1456,1590` reaches `shared-skills/setup.ts:20-21,68-84`; `stored-embedding-identity.ts:8,19,28` probes Postgres catalogs. The future fresh Rust entrypoint must replace rather than route blindly through these. `init-embedding-plane.ts:19-28` skips some identity work on known-fresh state, so not every identity read is an unconditional first failure.
3. **Ordinary remember completion uses the effect consumer, even with no managed Git checkout.** `persistence/service.ts:120,132,142-162` starts a full consumer for ordinary local writes; `consumer.ts:900-915` invokes no-op embedding settlement and `runPersistenceEffects`. The latter is already named-stopped as `hasRearmableTargets` at `effects.ts:817`; after that boundary is implemented the recovery/claim/outcome/mirror and heartbeat raw equivalents must also move. Do not defer all these because the same consumer also serves Part6.7 managed work. `consumer-heartbeat.ts:235` bypasses PGLite only, not Rust; renewal/deletion uses raw/direct SQL at `:239,264,291` and can be swallowed/logged.
4. **Named sync routing still falls back into SQL, and the fresh-init proof calls it.** `commands/sync/run.ts:143-146`, `perform.ts:223` -> `sync-dispatch-read.ts:46-51`; failures become undefined, then `persistence/sync-authority.ts:44-53` reads claim state via SQL. Page source/head/file-origin and remember response target helpers are real existing raw equivalents, not dead historical methods.
5. **A; only input-hash embedding seam marked strict C1: embedding projection work remains SQL.** `embedding-readiness.ts:13,58,87,100,111`, `page-state/contextual-proof.ts:12-26`, and `page-body/segmented-embedding.ts:119,155` cover archived/stale/pending projection and input-hash paths. Basic served vectors do not carry these operations.
6. **Sync's notifier side effects already run outside the later resident, including the proved named sync.** `notifier/store.ts:284-291` records syncer host and prunes satisfied markers under caught best-effort calls. Class A with Part6.4 integration owner, not C solely because their table serves a resident too.

## Deferred ownership evidence

Every C row now has either an `exact_manifest_product_owner` record naming the specific containing product file and manifest part, or `managed_multiuser_branch` evidence at current source lines. Owner strings no longer guess a later capability. For example notifier store/resident is exactly Part6.4; worktree/consumer diagnostics is exactly Part6.7; origin repair is exactly Part7.5. Access and shared policy files assigned Part5 are C only for their proven credential/member/shared-bundle branch, not because a later part number was guessed. `readWriteRequestsByRequestId` is the special cross-principal operator fallback (`ops/persistence.ts:94-107`); ordinary own-principal receipt reads are different members. `readReasonPurgeTombstones` was moved to A because the Part5.1h sync reason-trailer route is live; it is C1 only for the proof-called named sync.

## Exactly named boundaries already present (B)

`claimCoalescedGitEffects`, `hasRearmableTargets`, `countWaitingJobs`, `readHeldConceptRows`, `listUnreviewedSyncTombstones`, `probeUntypedPathPrefix`, `countLivePagesAtPathPrefix`, `setSourceContextualMode`, `listActiveSourceIds`, `countConversationPipelinePages`, `countLegacyUnknownBySource`, `readPurgeSourceLocalPath`, `listGitEffectsCarryingReason`.

Their row evidence contains exact guard and test lines. Common helper `legacy-part5-surface.ts:6-7` checks `lacksRawSql` and throws `capabilityMissing('raw_sql', exactMember)`; `rust-engine/errors.ts:20-25` constructs `engine_capability_missing` with member/capability/outcome. Existing guards/tests were read statically, not run; coverage/pin preservation belongs in the proposed work. B need not imply first-day route: several are explicit purge/repair/schema commands, and the owner field names that workflow.

## Resolved historical-only tokens (D)

All seven have **zero identifier references anywhere in current master `src/**/*.ts` and Part5 `src/**/*.ts`**, zero current definitions/callers, and original private declarations:

| Token | Original-only declaration |
|---|---|
| attributionReads | pglite-engine.ts:3388 |
| cleanupSql | postgres-engine.ts:639-641 |
| entityIdentityRead | pglite-engine.ts:5990 |
| linkTemporal | pglite-engine.ts:3866 |
| lockingPreparationRead | postgres-engine.ts:766-772 |
| repairBookkeepingReads | pglite-engine.ts:3322 |
| telemetryRead | pglite-engine.ts:3932 |

These are executor getters/helpers, not seven missing public APIs. For example original `linkTemporal` feeds many separately named public methods (`pglite-engine.ts:3867-3895`), and `entityIdentityRead` feeds `listEntityIdentityRows`/`readCanonicalTwin`. Do not infer those real operations are dead. Original `linkTemporal` is also a module-import alias in a store registry, still not a callable member.

## Authorized broad personal Part5 A ruling applied

EMBER-5b-broad-A: “Include all live personal Part5 features inA with C1false when not strict path.” Applied to all 14 former scope exceptions (the initial 12 plus local checkpoint bookkeeping and catalog migrations found during owner recheck). There are no unresolved classifications.

`countLivePagesByType`, `countPagesByTypeForSource`, `pagePrefixSamples`, `pageTypeTotals`, `listAliasCandidatePages`, `listLinkCandidatePages`, `listTypeOrphanRows`, `probeRetypeRows`, `invalidateQueryCacheRows`, `renameSource`, `readFactsFtsIndexState`, `swapFactsFtsIndex`, `purgeStaleCheckpoints`, `listCatalogRelations` are now **A, c1:false**. Each JSON row has its command/operation entrypoint and current raw SQL file:line, matched back to master where possible.

Examples: schema detect `commands/schema.ts:80,505` -> `schema-pack/detect.ts:110,126`; review-orphans `commands/schema.ts:90` -> `schema-pack/review.ts:153,167`; personal unify-types `schema-pack/unify-types-handler.ts:252,302,315,321` -> retype/page-to-link/page-to-alias SQL; source rename `commands/sources.ts:1932` -> `:1118`; reindex-search-vector CLI -> `commands/reindex-search-vector.ts:191` -> `facts/fts-index.ts:27,54-55`; cycle bookkeeping `core/cycle.ts:3110` -> `cycle/bookkeeping-gc.ts:24-25` -> `op-checkpoint.ts:518`; apply-migrations/upgrade -> `commands/migrations/v0_28_0.ts:75` catalog SQL. None is marked dead merely because it is optional or not in the small C1 fixture.

### Fresh proof C1 correction

Original-only `test/rust-fresh-init-e2e.serial.test.ts:447-466` explicitly exercises `sync --source` twice (first import and incremental commit), so `isSourceClaimed`, `readSyncDispatchRow`, `readPageStampTimes`, `listMentionSourceIds`, `recordNotifierSyncerHost`, `pruneSatisfiedWantedMarkers`, and `readReasonPurgeTombstones` are now C1. This changes the previous strict-interpretation count from 40 to 47. The proof contains no direct doctor command. Original test reads are evidence of intended scope, not an executed passing test.

### Seven D rows revalidated

A new bounded exact-identifier scan across both current `src/**/*.ts` trees found zero references for every D token. Original-only positive-control hits were respectively 12, 2, 8, 52, 3, 81, and 20 in the table order above. Rows include these counts in `current-no-caller-recheck`. The historical helpers do have historical internal users; that does not create a current public member caller. Separately named real public operations remain counted independently.

## Draft capability slices and source estimates

Measured original non-test symbol-line unions below come from `measured-original-symbols.json`: TypeScript AST function spans and Rust lexical function spans. Getter declarations missing from that census were measured directly. Unions are deduplicated per slice, not whole shared files per member. These are **implementation floors**, not estimates of complete PR scope: supporting types, helper closure, registry/NAPI routing and current caller rewrites add work. Suggested budgets are conservative planning allocations, not fabricated measured totals; all stay below 15K source lines. Tests excluded. No test executions were needed for this measurement.

| Slice | Rows | Measured original lines | Draft source budget |
|---|---:|---:|---:|
| L01 init/embedding identity | 6 | 178 | 1,500 |
| L02 read readiness/retrieval | 9 | 515 | 3,000 |
| L03 local doctor state | 11 | 293 | 2,000 |
| L04 embedding work/recovery | 8 | 310 | 2,500 |
| L05 ordinary consumer/effect journal | 15 | 229 | 5,000 |
| L06 page projections/segmented state | 11 | 534 | 4,000 |
| L07 sync/write-target/reason routing | 12 | 347 | 3,000 |
| L08 fact fences/import labels | 4 | 270 | 2,000 |
| L09 session cursor/cleanup | 4 | 215 | 1,500 |
| L10 managed Git/worktree refresh | 6 | 205 | 5,000 |
| L11 resident notifier | 6 | 171 | 2,500 |
| L12 direct sync notifier side effects | 2 | 56 | 1,000 |
| L13 remote/member access | 14 | 430 | 3,500 |
| L14 shared-skill governance | 8 | 225 | 3,500 |
| L15 retention/purge/reservations | 11 | 420 | 4,000 |
| L16 repair/special fact maintenance | 8 | 510 | 4,000 |
| L18 optional personal Part5 commands | 14 | 445 | 3,000 |
| L19 existing exact named stops | 13 | 500 | preserve coverage/pins; implement within owning capability slices |
| L20 historical private helpers | 7 | 15 | no public implementation needed |

Rows carry per-member measured source spans and their sum. Do not sum the budgets or per-row measurements into a claim of complete project LOC: slices share helpers and later owners. The supplied 118/116/etc count slices describe the 590 denominator minus 8, not the 517 gaps; these local capability slices describe this 169-row assignment only.

## Hypotheses evaluated

- **Absent historical typed name means dead** — rejected for 162 rows: the current caller exists, often issuing equivalent raw SQL under a different name. Accepted only for the 7 proven private implementation-helper tokens above.
- **A generic raw-SQL refusal is enough for B** — rejected: no exact member identity. Accepted B only for the 13 validated literal named guards with source pins.
- **Everything owned by Part6 persistence can be deferred as C** — rejected for ordinary consumer/no-op/effect/heartbeat and core sync routes because everyday remember/import/sync calls them. Accepted C for state-dependent managed worktrees, resident leases, explicit retention/repair and multiuser publication/access paths.
- **Remote global refusal makes local/core member routes unreachable** — rejected: it is an external access prerequisite, not proof the implementation is dead.
- **Optional local schema/source/FTS commands belong to later6-9** — rejected where manifest says Part5.1i or no exclusive later ownership can be proven. All 14 are now A, C1 false under the authorized broad-personal-Part5 ruling.
- **Everything is immediately callable from a fresh Rust install** — rejected: missing fresh Rust init is a separate prerequisite; A is scoped to local product-path debt after that prerequisite closes.

## Verification and environment

Validated 169 distinct output rows against the 169-member input; classes are exclusively A/B/C/D, every A has a boolean C1 flag, all 14 revised A rows have current raw SQL evidence, seven D rows have fresh zero-current/positive-original controls, exact named status count is 13 and newly carried is 0. No tracked source changes were made. Output-only scripts/files live under `.scratch/part5b-triage/`.

Gstack install check on this machine: `gstack: fail not-installed — no gstack checkout at /home/ubuntu/.local/share/gstack`. No workflow ran and no setup changed; read-only analysis is exempt from autoplan and the request explicitly prohibited builds/tests. No build/test or runtime success is claimed. 0 VMs left.
