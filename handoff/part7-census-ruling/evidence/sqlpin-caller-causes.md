# Caller and raw-skip causal evidence

No shared worktree, pin or production change. Seven cases classified CUT-ONLY against exact master; five caller suites are ABSENT at master, two raw-skip cases pass there.

## Case evidence
### 1. caller raw SQL moved into typed members keeps its Postgres text byte for byte > listLinkPageMetadataForSlugs/default (src/core/link-reconciliation.ts:220 fileLinkOwnership scoped metadata (at 3c72fae727))
CUT-ONLY; first part7-1; master ABSENT; causal commit(s): `5663bae4c2a7d8108598e2aa244544f8f00288e7`, `3752997fb98acc4b6131d230d0af5d1d87cdae6d`.

5663bae ports current-master attendance metadata into LINK_PAGE_METADATA; the unchanged scoped pin still expects six old columns. Output now additionally returns page_aliases, email, emails, subtype, legacy_type, category, source_type and tags (eight additional result fields).

- At first cut src/core/engine-sql/cli-reads-import.ts:200-213 defines shared LINK_PAGE_METADATA and the scoped SELECT; git diff 5663bae^1 5663bae changes exactly these lines, leaving the caller pin untouched.
- Exact master src/core/link-reconciliation.ts:43-50 and :283-287 selects the same new metadata fields, but via PAGE_ALIASES_JOIN LEFT JOIN LATERAL and jsonb_agg(alias_norm) without ORDER BY. Typed output instead uses a correlated scalar subquery with jsonb_agg(a.alias_norm ORDER BY a.alias_norm COLLATE C), puts knowledge_revision earlier, and adds COLLATE C to the page order. This is not byte-identical master SQL.
- 3752997fb98acc4b6131d230d0af5d1d87cdae6d adds the master attendance fields and scoped caller query. The full relevant file diff was read; field consumers include makeIndexedLinkResolver and isLinkPageMetadataAttendanceOrigin.

DECISION: 5663bae carries required master attendance fields but rewrites master's LATERAL alias aggregation/order. Options: (1) port the exact master scoped query and then update the prerequisite pin, or (2) explicitly approve correlated aggregation plus byte-order changes and pin that separately. Recommend 1 for the SQL-preservation contract; do not revert required master metadata or silently refresh the existing pin.

### 2. caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/default (src/core/chronicle/backfill.ts:139 runChronicleBackfill (no scope, no since; the literals 5 and 500 spelled in), at 3ac6224f3b)
CUT-ONLY; first part7-1; master ABSENT; causal commit(s): `5663bae4c2a7d8108598e2aa244544f8f00288e7`, `f7922a38a14b4dffc3c6700f0daf8b724eca1fef`.

5663bae adds rederiveHiddenSql, quarantineFilterFragment and archived-source exclusion to the typed all-source batch; the old prerequisite pin has none.

- First cut src/core/engine-sql/chronicle-reads.ts:46-56 adds two AND lines after the type/pattern/cursor conditions; git diff 5663bae^1 5663bae is the direct changing commit.
- Exact master src/core/chronicle/backfill.ts:145-153, changed by f7922a38, contains the identical three guard builders before the type/pattern/cursor predicates. Both have extractor version $3, cursor $4, limit 500 and attempt cap 5. The guards match master semantically but statement layout/order does not match byte for byte.

DECISION: retain f7922a38's rederive/quarantine/archive exclusions carried by 5663bae. Options: (1) preserve exact master predicate order/layout and then repin the prerequisite test, or (2) approve equivalent reordered SQL as a separate exception. Recommend 1; old no-guard SQL must not be restored to satisfy the pin.

### 3. caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/sources-since (src/core/chronicle/backfill.ts:139 runChronicleBackfill (a source list and since), at 3ac6224f3b)
CUT-ONLY; first part7-1; master ABSENT; causal commit(s): `5663bae4c2a7d8108598e2aa244544f8f00288e7`, `f7922a38a14b4dffc3c6700f0daf8b724eca1fef`.

Same 5663bae guard port in sourcesSince variant, whose old pin still lacks rederive/quarantine/archive guards.

- First cut src/core/engine-sql/chronicle-reads.ts:71-78 appends the new guards after source list $4, since date $5, cursor $6.
- Exact master src/core/chronicle/backfill.ts:118-123 builds those same $4/$5 scope slots and :145-153 places its three guards before type/pattern/scope/cursor conditions. Precise SQL bytes/order differ; no missing new guard was found in this variant.

DECISION: for 5663bae sources-since, retain all master filters; choose exact-master query layout then prerequisite repin (recommended), or explicitly authorize reordered equivalent SQL. No blind pin refresh.

### 4. caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/source (src/core/chronicle/backfill.ts:139 runChronicleBackfill (one source), at 3ac6224f3b)
CUT-ONLY; first part7-1; master ABSENT; causal commit(s): `5663bae4c2a7d8108598e2aa244544f8f00288e7`, `f7922a38a14b4dffc3c6700f0daf8b724eca1fef`.

Same 5663bae guard port in one-source variant, whose old pin still lacks rederive/quarantine/archive guards.

- First cut src/core/engine-sql/chronicle-reads.ts:79-86 adds the new guards after source $4 and cursor $5.
- Exact master src/core/chronicle/backfill.ts:118-123 builds source $4 then cursor $5; :145-153 places rederive/quarantine/archive exclusions first. Typed guard meaning and parameter slots agree, but the preservation pin's exact-text claim does not.

DECISION: for 5663bae one-source, retain f7922a38 guard semantics and align exact master layout before repinning the prerequisite test (recommended), or explicitly approve an SQL-text equivalence exception.

### 5. caller raw SQL moved into typed members keeps its Postgres text byte for byte > listExpiringOriginPages/default (src/core/repair/origin-carry.ts:196 expiringOrigins, at 85ad984039)
CUT-ONLY; first part7-1; master ABSENT; causal commit(s): `feb2bfec06b097712fa851d8f3efeff61b818eb7`.

The prerequisite pin expects an unbounded SELECT current_setting('jit') probe before the bounded origin query. Master feb2bfec06 makes timeoutMs take the bounded envelope before needsJitOff, so the probe is intentionally absent on every exact cut.

- Exact master src/core/repair/origin-carry.ts:32-36 and :184-193 builds originSql as (p.type = 'atom' OR NOT privacyPartSql('p')), hours argument and options {timeoutMs:120000,jitOff:true,prepare:false}. That whole caller file is blob 7e8b8dd652f5bf66eb7e71d9efc5be2a309e51af at both master and cut1.
- First cut src/core/engine-sql/retention-purge.ts:101-109 emits the same SQL with the same hours parameter and bounded options; master and cut executeRaw function bodies are byte-identical, with timeoutMs path before needsJitOff.
- Full feb2bfec06 postgres-engine.ts diff adds timeoutMs early return before JIT probe. The test's only diff is the extra expected SELECT current_setting('jit') AS jit. Its old expectation was introduced by e3ece1a2, not by 83e018a7 or a sandbox runtime.

DECISION: prerequisite pin e3ece1a2 is stale after master feb2bfec06. Options: (1) authorize a prerequisite-test-only correction deleting its leading expected JIT probe, retaining BEGIN/SET LOCAL/query/COMMIT exactly (recommended), or (2) hold that prerequisite until its owner updates the pin. Do not reintroduce the unbounded probe; not an own-part7 pin authorization.

### 35. startup persistence reads on an engine without raw SQL > retired managed-marker cleanup has nothing to clean
CUT-ONLY; first part7-1; master PASS (suite 8/0/0); causal commit(s): `e3ece1a2b6786ab0180f454774b648b094ee613e`, `4e0f4976c4127a1fff7fca97ba8735363427c22e`.

e3ece1a2 carries the earlier 4e0f4976 connect-gate migration removing lacksRawSql early return and substituting typed hasPersistenceTable/listRetiredDeactivations. The fixture remains a PGLite-kind proxy dropping raw_sql, but typed methods are bound to target PGLite, so hasPersistenceTable succeeds and readPersistenceBrain(proxy) calls refused executeRaw. Native Rust instead uses readWriterAdminState; no native Rust failure is proven by this proxy.

- Full git diff e3ece1a2^1 e3ece1a2 -- src/core/persistence/deactivation.ts and original git show 4e0f4976 -- that path both show removal of lacksRawSql and raw table probe at cleanup entry.
- First cut deactivation.ts:342-346 and managed-mode.ts:52-66,:93-98 trace hasPersistenceTable -> readPersistenceBrain -> kind === rust? typed state : executeRaw.
- Test raw-sql-skip.ts:36-67 preserves kind pglite, drops only raw_sql, binds non-raw methods to underlying target; line84 expects no-op. Census log proves engine_capability_missing, member=executeRaw, stack managed-mode.ts:97 -> deactivation.ts:345.
- First cut rust-engine/store-members/connect-gate.ts:16,:42-43 explicitly serves persistence tables and retired deactivations. Restoring an unconditional no-raw skip would suppress those intended typed reads.
- Original prerequisite 4e0f4976 also REMOVED this obsolete no-raw cleanup case from test/raw-sql-skip.test.ts; the stand-in e3ece1a2 carries its production migration but retains the old master test blob. This is the concrete lost-test-migration root, not merely a conjectured contract change.

DECISION: e3ece1a2/4e0f4976 prerequisite changed the no-raw contract. Options: (1) migrate this obsolete fixture to fake the typed table/deactivation/state members and separately assert native Rust startup behavior (recommended), or (2) explicitly require every capability-stripped non-Rust proxy to no-op and add a narrowly justified guard. Do not attribute to 83e018a7, label inherited, or restore a blanket Rust no-op.

### 36. startup persistence reads on an engine without raw SQL > control: PGLite runs the same reads through executeRaw
CUT-ONLY; first part7-1; master PASS (suite 8/0/0); causal commit(s): `e3ece1a2b6786ab0180f454774b648b094ee613e`, `4e0f4976c4127a1fff7fca97ba8735363427c22e`.

The same prerequisite typed-table and retired-read migration bypasses the fixture's executeRaw spy because proxy non-raw functions bind to target. Only direct readPersistenceBrain remains visible, so count drops to 1 rather than >=2. This is not evidence that SQL database reads were omitted.

- Census log test/raw-sql-skip.test.ts:98 expected >=2 and received1. Test counted() line64 binds all non-raw methods to target, so nested typed SQL bypasses proxy interception.
- First cut pglite-engine.ts:2672,:2676,:2679 implements segmented gate, table probe and retired deactivation reads through engineSql. Exact master cleanup used raw table probe/readRetired directly; exact cut cleanup calls typed counterparts from e3ece1a2.
- The raw-sql-skip suite is present and 8/0 on exact master; therefore this remains CUT-ONLY relative to master even though the responsible change is earlier prerequisite e3ece1a2 (original connect-gate commit4e0f4976), not part7 commit83e018a7.
- e3ece1a2 also removes lacksRawSql from segmentedGateEvidence while preserving typed readSegmentedGateEvidence. Therefore the raw call counter is unsuitable for both controls after the prerequisite migrations.

DECISION: migrate prerequisite e3ece1a2's control to assert the typed member calls and their dedicated SQL contracts rather than lowering >=2 to1 (recommended); alternative retain raw-entry counting only by instrumenting target engineSql too. Do not weaken the assertion generically or call it inherited.

## Hypotheses
- All failures inherited from master: discarded. master raw-sql-skip suite passes; caller suite ABSENT, which proves no inherited failure.
- First four caller pins are safe refreshes because new master enhancements were retained: discarded as blanket authorization. Enhancement intent is verified, but exact master differs in alias aggregation/order and chronicle predicate order; pins are prerequisite-owned.
- Missing expiring-origin JIT probe is environment noise: discarded. Precise deterministic branch change is master feb2bfec06, and master/cut executeRaw bodies match byte for byte.
- raw-sql-skip proves native Rust startup regression: discarded. Fixture kind remains pglite; real Rust has typed state/table reads. The observed regression is an obsolete capability-only proxy assumption.
- raw-sql-skip divergence predates part7 but is CUT-ONLY against exact master: accepted. e3ece1a2 removes guard before a5556758 and83e018; master passes same test blob.
