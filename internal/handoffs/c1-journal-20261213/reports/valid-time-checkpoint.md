TL;DR: Publication adapters serve the two-page retry without a whole-call refusal. Rust mention-link effects remain queued at the worker capability gate.

We learned that publication progress is not full effect-worker support. You should address the named journal guard findings next, then map the worker before carry sync.

## Commits

- 0000d1abf4d864683893ad79547012b6052e5a50: Read stored valid-time advisory fields on every engine
- e7ed945b2e57cad5fe3d2413cdcd1642fbd3fe8b: Read batch link effect states without raw SQL
- f875c9284cf87f92e3769ac8bf7d52316d026ac5: Rearm published batch link effects through the native adapter
- c6f0f1677082593d7c2a9801ae53c8ab32a578a8: Verify committed publication receipts and pin queued Rust link effects
- 26ec1cd5bcaf82d810e24e0198943a26643e9ef8: Preserve original advisory SQL bytes and complete publication checks

Assertions and exact-byte/inventory follow-ups are separate commits c6f0f16770, 26ec1cd5bc and a26293562f. No rebase, squash, or force push.

## Exact SQL restoration

Lesson: a SQL text move must preserve the original bytes. Formatting a moved literal counts as a new reader and changes the SQL golden.

Both extracted literals are 147 bytes. cmp exit 0. Independent capture test: red 0/1 before restoration, green 1/0 after; exact toBe, no whitespace normalization, binds [sourceId, slug]. The exported constant has zero repository hits.

Old literal from 1508dc619a:
```sql
SELECT frontmatter, compiled_truth, timeline, body_storage, content_hash FROM pages
      WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL
```
New function-local const:
```sql
SELECT frontmatter, compiled_truth, timeline, body_storage, content_hash FROM pages
      WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL
```

Goldens generated only with `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/engine-sql-sql-text.test.ts`. The SQL-text case captures the same text sent by the shared PGLite/Postgres implementation.

Additional generator-only evidence commit: a26293562f0f29ca460c453bb30dd899acc94d2a. It adds the new SQL case to gauge and RLS goldens through `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/postgres-engine-gauge-golden.test.ts test/postgres-rls-scope-inventory.test.ts` (3/0).

## Ratchets

- Raw SQL generator prune removed `src/core/persistence/valid-time-advisory.ts execute_raw 1` (1→0).
- Raw SQL generator prune removed `src/core/persistence/page-batch.ts execute_raw 1` (1→0).
- canonical-projections.ts remains 13. Total: two fewer raw sites across these slices.
- Main file sizes equal approved ceilings: engine.ts 3706; pglite-engine.ts 3556; postgres-engine.ts 3922.
- Page-reader baseline: exactly two removed, one added. One SQL/INLINE row moved unchanged from withValidTimeAdvisory to readValidTimeAdvisoryRow; note retains the old reason. --prune removed the stale large-page row. bodyKey field/INLINE remains because the guard still hits it.
- Page-reader guard green, 835 rows.

### Baseline diff (2 removed, 1 added)

```diff
diff --git a/scripts/page-body-readers-baseline.tsv b/scripts/page-body-readers-baseline.tsv
index 6cb2ac2a04..3677e8c009 100644
--- a/scripts/page-body-readers-baseline.tsv
+++ b/scripts/page-body-readers-baseline.tsv
@@ -570,7 +570,6 @@ src/core/persistence/forget-prepare.ts	prepareForgetMutation	field	INLINE	the in
 src/core/persistence/git-gap.ts	readDirectionEvidence	field	INLINE	direction evidence (d4) compares inline page_versions bodies only: segmented versions are skipped, and a segmented page is compared by its streamed export blob id (no_evidence otherwise)
 src/core/persistence/git-gap.ts	readDirectionEvidence	sql	INLINE	direction evidence (d4) compares inline page_versions bodies only: segmented versions are skipped, and a segmented page is compared by its streamed export blob id (no_evidence otherwise)
 src/core/persistence/import-prepare.ts	prepareManagedImportMutation	call:serializePageToMarkdown	SEGW	
-src/core/persistence/large-page-guard.ts	assertLargePageAdmission	sql	META	stored size = body_bytes for a segmented page, octet_length of the columns for an inline page
 src/core/persistence/links-maintenance.ts	extractManagedStaleLinks	field	NONE	not the page body: result.timeline counter
 src/core/persistence/links-maintenance.ts	formatManagedStaleExtraction	field	NONE	not the page body: result.timeline counter
 src/core/persistence/links-preparation.ts	prepareAutomaticLinks	field	STREAM	reads the incoming parsed page, not a stored body
@@ -639,7 +638,7 @@ src/core/persistence/sync-prepare.ts	prepareSyncMutation	call:serializePageToMar
 src/core/persistence/sync-prepare.ts	prepareSyncMutation	field	SEGW	lane 1d file: preserveProtectedTakes over fenceBody (an unread body is fence-free)
 src/core/persistence/takes-prepare.ts	prepare	call:serializePageToMarkdown	SEGW	
 src/core/persistence/valid-time-advisory.ts	bodyKey	field	INLINE	text compare for inline pages only; a segmented page compares content_hash, which also covers frontmatter, so its date-only edit reads as a body change
-src/core/persistence/valid-time-advisory.ts	withValidTimeAdvisory	sql	INLINE	reads the written page's body columns, NULL for a segmented page (bodyKey then compares content_hash)
+src/core/engine-sql/pages.ts	readValidTimeAdvisoryRow	sql	INLINE	moved from persistence/valid-time-advisory.ts withValidTimeAdvisory unchanged: reads the written page's body columns, NULL for a segmented page (bodyKey then compares content_hash)
 src/core/persistence/writer-guard-schema.ts	MANAGED_WRITER_GUARD_FUNCTION_SQL	sql	STREAM	managed-writer guard tuple (lane 1a adds body_generation)
 src/core/pglite-engine.ts	PGLiteEngine.putPage	call:putPage	SEGW	delegation to engine-sql putPage
 src/core/pglite-engine.ts	PGLiteEngine.refreshPageBody	call:refreshPageBody	SEGW	delegation to engine-sql refreshPageBody
```

## Revision and timestamp cases

- Batch: both revisions differ across arms; UUID shape and first/terminal stability checked before masking. getPage exposes no revision. Full first/terminal JSON strings equal after conditional mask.
- Single: revision, created_at and updated_at differ; valid UUID/timestamps and first/terminal stability checked before masking. getPage exposes no revision. Full write/first-terminal/terminal JSON strings equal. Only Postgres running-versus-queued first-poll embedding normalization is permitted; terminal is exact.

## Recorder and pause

Recorder cause: an inherited SQL recorder used raw.apply(baseEngine), so a PGLite transaction awaited the base connection held by itself. raw.apply(this) fixes it, recording on all arms. Close timeout followed the blocked transaction; no separate leak claimed. Reproduced at candidate and 1508dc619a.

Pause API: existing consumer.withBackgroundEffectsPaused, no new seam or production change. Both batch receipt and dependent-row captures occur within the pause on all arms.

## Final link states

| Both pages | PGLite | Postgres | Rust after 30 s |
|---|---|---|---|
| Effects | committed | committed | queued |
| Error | null | null | null |
| Outcome | added 0, links committed, removed 0, skipped_targets [] | same | null |
| Outlinks/backlinks | [] / [] | [] / [] | [] / [] |
| Batch links receipt | committed, pages 2, added 0 | same | queued, pages 2, added 0 |

LINKS-WORKER-1 (owner: this lane, next worker slice): On Rust the background effect worker stops at its raw_sql capability gate before any effect runs, so mention links stay queued on a fresh Rust brain.

Boundary stack: consumer.ts:917 drainEffects → effects.ts:954 runPersistenceEffects/requireLegacyPart5Sql(member=hasRearmableTargets) → legacy-part5-surface.ts:7 → sql-engine-kind.ts:24. code=engine_capability_missing, reason=raw_sql, detail=member=hasRearmableTargets capability=raw_sql outcome=none written=nothing. No executed SQL statement exists at this boundary. Native hasRearmableTargets and its adapter already exist; gate removal alone does not serve the worker. No bypass attempted.

Rough worker map estimate only: 5–15 members / 100–300 TS source lines, native mix unknown beyond hasRearmableTargets. The read-only next map must establish the exact reachable subset, native presence, and ordering model before implementation.

## Six remaining maintenance/raw sites — separate from worker boundary

### executeRaw src/core/page-body/projection.ts:235:29

User paths observed: remember-1, remember-supersede, put_pages, idle. Caller stack: src/core/page-body/projection.ts:235:29 → src/core/persistence/consumer.ts:122:9.
```sql
SELECT s.id AS source_id,
      j.source_incarnation::text AS source_incarnation, j.slug, j.revision::text AS revision
    FROM page_projection_jobs j JOIN sources s ON s.incarnation=j.source_incarnation AND NOT s.archived
    JOIN pages p ON p.source_id=s.id AND p.slug=j.slug AND p.deleted_at IS NULL AND p.body_storage='segmented'
    WHERE (j.reason IS DISTINCT FROM 'rebuild_failed' OR j.updated_at<now()-interval '30 seconds') AND NOT (split_part(j.reason,':',1)='segmented_projecting' AND j.updated_at>=now()-interval '60 seconds') AND NOT (split_part(j.reason,':',1)='chunk_replacement_continuing' AND j.updated_at>=now()-interval '60 seconds') ORDER BY j.updated_at, j.slug LIMIT $1
```

### executeRawDirect src/core/persistence/journal.ts:873:29

User paths observed: remember-1, put_pages. Caller stack: src/core/persistence/journal.ts:873:29 → src/core/persistence/claim-lease.ts:108:9 → src/core/persistence/consumer.ts:1260:13.
```sql
UPDATE persistence_requests SET
    claim_expires_at=now()+($3::double precision*interval '1 millisecond'),updated_at=now(),claim_phase=COALESCE($4::text::jsonb,claim_phase)
    WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running' AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING id
```

### executeRaw src/core/persistence/journal.ts:1224:30

User paths observed: remember-supersede. Caller stack: src/core/persistence/journal.ts:1224:30 → src/core/persistence/consumer.ts:727:44.
```sql
SELECT EXISTS (SELECT 1 FROM page_body_stagings) OR EXISTS (SELECT 1 FROM page_segment_texts) AS present
```

### executeRaw src/core/persistence/forget-prepare.ts:111:31

User paths observed: remember-supersede. Caller stack: src/core/persistence/forget-prepare.ts:111:31 → src/core/persistence/memory-mutations.ts:264:14.
```sql
SELECT id,entity_slug,source_markdown_slug,row_num,expired_at,trust_tier FROM facts
    WHERE id=$1 AND source_id=$2 AND ($3::boolean=false OR visibility='world')
```

### executeRaw src/core/persistence/worktree-refresh.ts:1243:29

User paths observed: put_pages, idle. Caller stack: src/core/persistence/worktree-refresh.ts:1243:29 → src/core/persistence/topology-recovery.ts:223:9.
```sql
SELECT f.*,f.updated_at<now()-($2::double precision*interval '1 millisecond') AS stale FROM persistence_worktree_refreshes f
    JOIN persistence_worktrees w ON w.id=f.worktree_id WHERE w.owner_host_id=$1::uuid AND f.state IN ('draining','fenced','merged','syncing') AND (f.state<>'syncing'
      OR f.updated_at<now()-($2::double precision*interval '1 millisecond') OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=ANY(f.source_ids) AND (s.last_commit IS NULL OR s.last_commit=f.old_head)))
    ORDER BY f.state='syncing', f.created_at LIMIT 16
```

### executeRaw src/core/persistence/memory-proposals.ts:193:28

User paths observed: put_pages. Caller stack: src/core/persistence/memory-proposals.ts:193:28.
```sql
UPDATE memory_proposals SET state='expired', reason=$1, decided_by='gbrain:expiry', decided_at=now(), updated_at=now()
      WHERE state='awaiting_owner' AND expires_at<=now() RETURNING 1
```

remember-supersede still refuses at the existing raw forget-target read. Projection upkeep refuses and its caller catches the refusal. This census is not fresh-init success.

## Shadow evidence epoch

`git diff 1508dc619a -- src/shadow/write-map.ts src/shadow/write-compare.ts src/shadow/rule-tags.ts` is empty. memberKind("rearmLinksEffects") remains "unmapped"; rearm remains in UNMAPPED_WRITE_MEMBERS. Explicit WRITE_MEMBERS membership only records the pre-existing owner-IPC writer-wait behavior.

The adapter version moves, so a brain on a release that carries this slice starts a new shadow evidence epoch. No comparison rule changed. Only adapter-digests.generated.ts differs under src/shadow. It was generated with bun scripts/build-adapter-digests.ts; --check passes; shadow-adapter-identity tests 30/0.
```diff
diff --git a/src/shadow/adapter-digests.generated.ts b/src/shadow/adapter-digests.generated.ts
index 9050a99a83..a13bd28675 100644
--- a/src/shadow/adapter-digests.generated.ts
+++ b/src/shadow/adapter-digests.generated.ts
@@ -5,7 +5,7 @@
 export const ADAPTER_FILE_DIGESTS: ReadonlyArray<readonly [string, string]> = [
   ["chunk-input.ts", "7faf5c358291715fd190f275ce34c6665622dd8161bbb2f857129d8d012ce909"],
 
-  ["members.ts", "05017e43772fc3c35b4ac286133791d36c8a6881671df718d5d0c564426e53c1"],
+  ["members.ts", "422e79ae7a856750fb8dd4817cf3df90ec4d316a1e38815c09fdc732155c3dd5"],
 
   ["members/access.ts", "d7e469ac90f62cc85896505f893ed29baa1bb20f15cac461aec61b841e83278d"],
 
@@ -31,7 +31,7 @@ export const ADAPTER_FILE_DIGESTS: ReadonlyArray<readonly [string, string]> = [
 
   ["members/part8.ts", "1ae44eb191504d0d614fbfe460249fdd4c0e01b28cfd0cabceddf95ca9b144ea"],
 
-  ["members/persistence.ts", "81ce249d60fc9e27df21fcb512d18a8f9180ba810e46488166d42df29c499d0f"],
+  ["members/persistence.ts", "93547d128be9cdd2f0fe55db171f5b33c77ae820a43abe92c25ce75f32642734"],
 
   ["relationship-refresh.ts", "fc4957e233ca08c55eac9b838cdaec9ea341d5119076d3381de67fcb0bf15012"],
 
@@ -151,7 +151,7 @@ export const ADAPTER_FILE_DIGESTS: ReadonlyArray<readonly [string, string]> = [
 
   ["store-members/dream.ts", "b81cfdfadbd1c8f375ff12d09061fd209c19998351475ddbc31b45b5038d6853"],
 
-  ["store-members/effect-worker.ts", "3668d41e56fd3bcfe43873effe44e5475f6e9ac717e86b17a75a36533db76b4b"],
+  ["store-members/effect-worker.ts", "8be716f020b0d02d11fa9263228d02972dd024aa021ad66bda89b737f331997f"],
 
   ["store-members/embed-stale-work.ts", "046c17ba60e63cd59503244cb85000ea326affd3e64d35089265195585ffefa6"],
 
@@ -275,7 +275,7 @@ export const ADAPTER_FILE_DIGESTS: ReadonlyArray<readonly [string, string]> = [
 
   ["store-members/page-extraction-state.ts", "875e5b459e64eb71d32b8a9f913d662ec8100c7ba8dcf4dbcd7d0edeca3783f4"],
 
-  ["store-members/page-mutation-reads.ts", "c80d80b4e90ce409629c0eba6248a1387017fa1ad9bb9777e519cde06769adab"],
+  ["store-members/page-mutation-reads.ts", "b58b207c18248cabc6849dc1b6c1ab58a890c1092d07c59cb0bcd4203654553b"],
 
   ["store-members/page-ops.ts", "3aec685022b0f66d64e26470dffb7619c82c89051238aee67e03605ecdff56e1"],
 

```

## Journal-owned CI findings

DYNAMIC-SQL-1: seven journal-owned guard violations. Master and carry are clean per coordinator verification. This is not inherited from master/carry.

| Site | Introducing journal commit |
|---|---|
| facts-purge.ts:215 | d32f12475a4 |
| facts-purge.ts:219 | d32f12475a4 |
| facts-purge.ts:231 | ff76f5640ed |
| facts-purge.ts:234 | ff76f5640ed |
| persistence-idle-probe.ts:28 | 88c209519b5 |
| persistence-owner-scans.ts:56 | 8b1f58d8fbf |
| persistence-state.ts:68 receipt authorization | 842fd262408 |

CORE-WORLD-1: engine-capability-refusal.ts STORE_ORIGIN module-level WeakSet, introduced by 16fb0858d4. Journal-owned. Master has no module-level collection. Fix next with DYNAMIC-SQL-1; no baseline row added.

Next order: journal-owned guard fixes; EFFECT-WORKER-MAP read-only with independent model/virtual time ordering proposal; merge-only carry sync. Carry 2cebffe002 remains excluded from this push.

## Limits

No native readRequestEffectRows exists. Full-row enumeration is a follow-up. Batch link-effect fields not compared across engines: id, request_id, revision, data, execution_token, updated_at, source_id, source_incarnation, worktree_id, claim_expires_at, next_attempt_at, attempts, recovery, recovery_bytes, claim_owner.

The two-page retry is now served and both pages commit. Rust link completion is not served. No PR; PR 11589 untouched; personal brain untouched. Zero extra cloud VMs created or left running, not an exhausted resource limit; sandbox, Postgres and native build resources remained available.

## Gate and push receipts

Final head: a26293562f0f29ca460c453bb30dd899acc94d2a. Origin verified at that exact head after the normal fast-forward push from 1508dc619a.

- Complete 153-file run: 2142 pass, 0 fail, 6 skip, 1 todo; all 153 processes exit 0. Original 150: 2129/0/6 skip/1 todo. New tests: advisory 8/0, status 2/0, rearm 3/0.
- Earlier complete attempts failed first on missing inventory cases/write classification, then two dependent generated goldens. These failures were fixed, not hidden; the final full rerun is green.
- Gateway cleanup's three files: 59/0, 687 expectations; resetGateway afterAll in all three.
- `bun run verify` dispatcher ran all 112 checks from its own CHECKS/SOLO_CHECKS expansion (111 pool + 1 solo), not guards-manifest.tsv: pass 109, fail 2, timeout 0, skip 1. Only failures are the authorized journal-owned DYNAMIC-SQL-1 seven sites and CORE-WORLD-1 one site. Skip: check:moved-skills, because skills/moved-skills.json names no destination yet. Every later head must make the dispatcher fully green.
- Typecheck passed. regen:all --check: 26/26 fresh. Page-reader, test-isolation, module/function, silent-read catches and raw-SQL ratchets pass. Cache-key test is in the completed standing 150. Native final rebuild succeeded and byte-compared equal to the addon used by the gate.
- Isolated advisory mutants revert/noop/read-before-apply/segmented-hash all exit 1. Isolated status kind-filter and count missing/fraction mutants all exit 1. No mutation in push tree.
- Fresh untruncated six-site census confirmed on push head; worker gate pinned separately.

Scoped real driver command:
```
GSTACK_HOST=vorflux GSTACK_SESSION_KIND=unattended TMPDIR=/var/tmp /code/garrytan/gstack/bin/gstack-ship-release push --branch vorflux/c1-journal --early --base vorflux/c1-journal --step-timeout 1800
```
Receipt:
```
REDACT_PREPUSH: false prompted=no deferred=unattended
SEALED: clear
SECRETS: pass (early push)
GUARDS: pass (regen 1 entry fresh; guards 1 guard(s) passed: regen-check)
PUSH: pushed remote=origin ref=vorflux/c1-journal head=a26293562f0f29ca460c453bb30dd899acc94d2a
policy=origin/vorflux/c1-journal@1508dc619a76:.gstack/pregate.json
```
The persisted early-push receipt verdict is pass, 545 added lines clean in 43 files; base origin/vorflux/c1-journal@1508dc619a76. The early checkpoint driver emitted no SHIP_RECEIPT line; none is fabricated. This is a scoped feature push, not PR-to-master certification.

Next immediate commit is DYNAMIC-SQL-1 plus CORE-WORLD-1. The receipt-authorization read remains on the access-review list. EFFECT-WORKER-MAP comes after that push and before the carry sync.

https://github.com/garrytan/gbrain/commit/a26293562f0f29ca460c453bb30dd899acc94d2a
