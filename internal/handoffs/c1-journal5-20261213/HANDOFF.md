# HANDOFF: EMBER-journal-5 to its successor (Rust journal write lane)

TL;DR: branch `vorflux/c1-journal` is at `4f5f4ebf057fe5bf1495b427d9b152be3cc010d1` (pushed, no force, parent
`5ca17861128b8a18f8a796ff60a61325944c89fb`). Step 1 of the brief (PASS-CAPACITY) is in that commit. It is test-only.
Step 2 has research and a design below, but no code yet. The brief is still `/code/.uploaded_artifacts/13895.md`
(EMBER-journal-5); follow its order of work from step 2.

We learned that the harness `recordingEngine` Proxy hides pool holds from `physicalPool`. You should run any pass that
checks pool capacity with the arm's own engine, as `c1-effect-pass-capacity.test.ts` does.

## Step 1 result (commit 4f5f4ebf05)

- `test/engine-parity/c1-effect-pass-capacity.test.ts` (sha256[:16] `721e1483ecda7a98`): one `parityTest` over the
  three arms. Step (0) runs `pass(5)` on an empty brain before any storage call. The pass runs with the arm's own engine
  (see the learned item). Rust is pinned: `rustArmTally {compared:0, refused:1, diverged:0}` and an exact refusal block
  `member=hasRearmableTargets capability=raw_sql outcome=none written=nothing`.
- Regenerated coverage.tsv (readPageSnapshot 40->41, putPage 586->587, setConfig 54->55). Lane row added to
  `test/postgres-unit-arms.txt`.
- 3 arms: rc=0, 14 pass, 0 fail; pglite 1 served, postgres 1 served, rust 1 refused (`evidence/step1/cap-3arm-v2.txt`).
- Gate: `FILES 160 TOTALS {pass 2171, fail 0, skip 6, todo 1} NONZERO []` (`evidence/step1/gate-cap2.out`).
- `bun run verify`: first run 110 pass, 1 fail: typecheck timed out at 121s under the 8-way pool (cold incremental
  cache). Standalone `bun run typecheck` passed (rc=0, 125s). Rerun with the warm cache: 111 pass, 0 fail, 1 skip
  (moved-skills). Both runs are in `evidence/step1/`.
- `check:silent-read-catches` ok (2213 sites). `test/pregate-allowlist-cache-keys.test.ts` 65 pass, 0 fail.
- Mutants M17-M22 (`mutants/`): all KILLED on PGLite and on Postgres, each rc=1 pass=1 fail=2, src_restored=True.
  Oracle hash `test/helpers/effect-order-oracle.ts` 2fc6a24c89cd0159 unchanged; `test/effect-order-model.test.ts`
  87c6407cb70da090 unchanged.

| Mutant | Change | Failure |
|---|---|---|
| M17 | no clamp | PGLite "LIMIT must not be negative"; Postgres diff |
| M18 | no skipped-target cap | p105/skipped 105 vs p100/100 |
| M19 | GIT_GROUP_SIZE off by one | claimed/unclaimed diff |
| M20 | recoveries outside the pass budget | links 5/4 vs 2/0 |
| M21 | no upper bound | 21/0 vs 20/1 |
| M22 | no lower bound | 0 vs 1 |

Each mutant also failed the Rust-tally test (refused 0 vs 1).

Unreached capacities (for census items 053/056/058): `brain_recovery_bytes`, and the publication lanes' higher
writer-pool limit (#5984).

## Step 2 status

The 2 preclaim scans (listEffectRecoveries, listGatedMirrorRequests) were DONE in A1 (handoff
`c1-journal4-20261213` effect-worker-map.md:51/:141 and README.md:19). Remaining: 4 remote-link adapters,
retryParkedEffects, source-basename cache read, plus positive resolver, endpoint and privacy tests.

### Remote-link members

Declared at engine.ts:3148-3154; PGLite 3163-3166 and Postgres 3323-3326 (impl `src/core/engine-sql/remote-links.ts`);
Rust members/persistence.ts:140-143 ('persistence_journal'); used by confirming-reads.ts :327 and :755-756. On Rust they
refuse today because no store member is registered.

To serve: new `src/core/rust-engine/store-members/remote-links.ts`, spread into store-members/index.ts (near
`...effectWorker`, ~:227). member-access.ts READ_MEMBERS: readOwnedLinks, readLinkTargetPages, setEffectTransactionLimits
(no store call, like requireSynchronousCommit at :437); WRITE_MEMBERS (:476): deleteOwnedLinks. Update coverage.ts
FAMILIES, engine-surface-coverage INTERFACE_METHODS, `test/helpers/postgres-engine-sql-cases.ts` DOMAIN_OF if needed.
Regenerate adapter digests (name the evidence-epoch reset) and goldens.

Napi:
- `brain.readOwnedLinks(linkSource, String(originPageId))` -> [{id, slug}].
- `brain.deleteOwnedLinks(String(originPageId), linkSource, ids.map(String))` -> count; validate safe integer like
  rearmLinksEffects.
- `brain.readLinkTargetPages(sourceId, slugs, policy|null, honorAliases)`.
- A non-bigint id refuses with `invalid input syntax for type bigint: "<id>"`. Check the id types the TS side returns
  against PGLite rows.

setEffectTransactionLimits follows cli-reads-export.ts setLocalStatementTimeout: throw
`mapStoreError({code:'store_closed'}, {member})` when `this._txScope?.ended`, else no-op.

readLinkTargetPages translation (rust/docs/store/remote-links.md; precedents storeMemberReadPolicy / storePageTextPolicy
in private-provenance.ts):
- `honorAliases = privacyPartSql('p').includes(privacyAliasSql('p'))`; empty slugs -> []; null policy sent as null.
- Refuse (engine_capability_missing) when `identities.length !== 1`.
- Applied sets: identity = sorted unique valid ids, satisfied = sorted unique valid qualified rule ids, else [].
  Refuse an empty identity with a non-empty satisfied set or owner.
- Text check: `renderWriterReadPolicy(policy,'p',false)` must equal, for restricted in [true,false],
  `withoutCallerAccess(() => withCallerAccess({restricted, ...remotePolicy}, () => renderWriterReadPolicy(applied,'p',false)))`;
  refuse on no match.
- Store policy from `pagePolicyFlags(member, text)`; owner: honorAliases/entityPrivacy from the text, ownerOnly 'off',
  refuse any ownerOnlyPageSql form; identity/satisfiedRuleIds/folderCoverage when non-empty; callerRecord true; open
  when unrestricted; labelledOnly {identity, satisfiedRuleIds} when policy.labelledOnly.
- Then `refuseUnmodelledLineage(brain, member, policy, {slug: slugs[0]})` (includes folder_rules_unseeded).
- Gap: the doc names a TS member, tests (test/rust-remote-links-writer-policy.test.ts,
  test/engine-parity/mixed-set-forwarding.test.ts) and helpers (sqlAppliedSets/labelledOnlyTerms) that do not exist on
  this branch.

### retryParkedEffects (src/core/persistence/effect-retry.ts:134)

Raw reads to move into a new `src/core/engine-sql/effect-retry.ts` with exact bytes (the doc names this file):
request by id, requests by request_id LIMIT 2, tracked effects SELECT, `SELECT * FROM persistence_effects WHERE id=$1
FOR UPDATE`. Typed members: readSourceRequestById, listSourceRequestsByRequestId, listRetryTrackedEffects, lockEffectRow.
Rust napi exists in families/effect_retry.rs. The requeue UPDATE refuses engine_capability_missing at its own boundary;
on Rust only --dry-run completes. storedAuthorityRefusal and guardRetriedEffect run other reads: test where Rust stops.
Callers: git-conversion.ts:1141, git-durability-administration.ts:240, segmented-mirror-gate.ts:96,
effect-retry.ts:225/:240. retryIndexLockParks swallows all errors at :218-221 (baselined as
capability_refusal_swallowed; check it).

### Source-basename cache (src/core/persistence/links-preparation.ts:40-71)

Finding: link-extraction.ts:1772 `basenameIndex = await opts.basenameIndex().catch(() => idx);` swallows every error.
On Rust the raw_sql refusal becomes an empty basename index: a silent skip. Plan: when `lacksRawSql(engine)`
(engine-capabilities.ts:141) build the index from `engine.getAllSlugs({sourceId})` (served on Rust,
store-members/page-ops.ts:199), no cache; and make the catch rethrow capability refusals. engine-sql/pages.ts:623
getAllSlugs with sourceId is `SELECT slug FROM pages WHERE source_id = $1` (no deleted_at filter), the same set as the
raw `array_agg(slug) FROM pages WHERE source_id=$1`. Add a test that fails before the fix.

## Machine notes

- Postgres 17: port 55432, socket /var/tmp/pg, data /var/tmp/pg/data; dbs gbrain_test, gbrain_test_dev.
- Test env: `DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1
  GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/a1-rebuild.node TMPDIR=/var/tmp`.
- Runners in `runners/`; gate extras: c1-canonical-timeline-insert, effect-order-model, c1-effect-scans,
  effect-recoveries-gap, c1-effect-pass-capacity.
- 4 inherited C1 files may appear (list, do not fix): fold-hook-noop-6712, part5-refusal-other,
  refresh-barrier-state-audit, rust-cli-parity.serial. None appeared in the step-1 gate.
- `bun run verify` can time out typecheck on a cold incremental cache; run `bun run typecheck` once first.
