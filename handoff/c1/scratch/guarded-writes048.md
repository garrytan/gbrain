# EMBER-c1-048 item4 — guarded search/query write map

Read-only map of `/code/c1-stacktop-probe` at `fd8d01899e9d78b0d4e6259aa6e2edb65dc467e3`; comparison checkout `/code/garrytan/gbrain` at `0a7fdd4ef6fd056b0e54483ceaf9a03ea90ed88c`. Both worktrees were clean on inspection; evidence HEAD stayed unchanged. `c3b0f5933793daa584c06e887854566fdb68ae31` is an ancestor and adds the guards in `src/core/ops/search.ts` only. No guard change or code edit was made.

## Entry points and sequencing

- `/code/c1-stacktop-probe/src/core/ops/search.ts`: `search.handler` calls `requireLegacyPart5Sql(ctx.engine, 'search')` at line 741; `query.handler` calls it at line 965. They run before timer setup, parsing, scope resolution, reads, or writes. The comment gives the contract: avoid doing coverage reads and then writing retrieval timestamps before a later stop. The helper `/code/c1-stacktop-probe/src/core/legacy-part5-surface.ts` refuses engines lacking raw SQL.
- Search has a keyword branch (`stampKeywordRows`, ~line 250), plus standard hybrid search at ~869. Query uses the hybrid pipeline / optional image-vector arm, then `bumpLastRetrievedAt` around 1255. Standard search/query assemble answer metadata via `buildRetrievalResponseMeta` (~line 335), which fans out reads concurrently. The query's saved-fact arm additionally uses `matchingSavedFacts` and `entitySavedFacts`.
- Empty resolved source scopes may return early, but only after guard admission. The guards are before every operation path.

## Raw reads/writes reachable after admission

**Shared response metadata (`buildRetrievalResponseMeta`)**

- Live safe-index check: `hasUnsealedPagesInScope` (`search.ts`; engine-level/typed page and projection access where present).
- Projection readiness, counts, rebuild progress: `probeProjectionReadiness`, `countPendingProjections`, `countProjectionRebuild` in `search/projection-readiness.ts` and associated typed engine members.
- Saved/entity facts: `search/saved-facts-match.ts` has a raw `facts` SQL match (including validity, visibility, projection eligibility, FTS and ordering); `search/entity-facts.ts` has raw entity-fact reads. Follow-up helpers include `slot-ends.ts`, `fact-relevance.ts` (`applySlotEnds`, entity links/collapse reads), and related privacy policy reads. Carry has the `matchSavedFacts` typed member, but it explicitly refuses world-only policy and some other unsupported variants; its existence does not cover the full SQL-engine query.
- Held file reads/stamps: `persistence/held-reads.ts` (`stampHeldHits`, held read coverage; raw SQL via read path) and its helper reads.
- Source freshness: `notifier/status.ts` `readSourceFreshness` uses typed `readNotifierStatusRows` and `hasNotifierCoverage`, plus typed `getConfig`; it does not invoke git. These are carried in `engine.ts` and Rust `store-members/c1-carry-reads.ts` (at least `hasNotifierCoverage`; freshness API coverage is noted below).
- Embedding-held coverage: `search/retrieval-coverage.ts` `countEmbeddingHeld` calls the pinned SQL function `engine-sql/retrieval-coverage.ts:countEmbeddingHeldPages` after `embeddingsDisabled`. This has its own second guard at `retrieval-coverage.ts:112`; it still refuses raw-SQL engines independently of the outer guard.
- Optional filter hint: `searchFilterHint` and its search/filter helpers, including search-vector/relational reads.
- `readMentionCoverage` is used by alias-fanout notices (`search.ts:362`) and backlinks; it directly queries mention-index state, live-page totals, and coverage/config fields in `mentions/coverage.ts`. This function is not called for every ordinary query; only when an entity fanout notice is applicable.

**Retrieval/update and telemetry side effects**

- `bumpLastRetrievedAt` is called for actual returned search/query rows (keyword and standard search, query); it notes returned IDs for access-read collection, schedules fire-and-forget after-response work, checks `isTrackingEnabled`, then calls typed engine member `bumpPageRetrievals`. The SQL-engine member executes `engine-sql/pages.ts:bumpRetrievalsFragment`; Rust carry already has `bumpPageRetrievals` in `store-members/page-ops.ts`. Empty IDs are no-op. Results are throttled to one write per page per five minutes.
- Exact statement text in reference `1e6fb5f1df3f0b06f62a4797947583d8733eb2cc` (`engine-sql/pages.ts`, `$1` = int page-ID array):
  ```sql
  INSERT INTO page_retrievals (page_id, last_retrieved_at)
  SELECT p.id, NOW() FROM pages p LEFT JOIN page_retrievals r ON r.page_id = p.id
   WHERE p.id = ANY($1::int[]) AND (r.page_id IS NULL OR r.last_retrieved_at < NOW() - INTERVAL '5 minutes')
  ON CONFLICT (page_id) DO UPDATE SET last_retrieved_at = EXCLUDED.last_retrieved_at
    WHERE page_retrievals.last_retrieved_at < NOW() - INTERVAL '5 minutes'
  ```
- Keyword-only search calls best-effort `recordLookupTelemetry(KEYWORD_SEARCH_TELEMETRY_MODE)`. Hybrid search records aggregate telemetry (`recordSearchTelemetry`) through a per-engine async bucket writer; `recordSearchTelemetry` / `readSearchStats` are carry typed members (`engine-members/ledgers.ts`, `rust-engine/store-members/telemetry.ts`). The writer's flush is non-awaited on the hot path and uses the typed member.
- Hybrid cache can read candidate rows and payloads and asynchronously update `hit_count`/`last_hit_at`; on a miss it can `INSERT ... ON CONFLICT UPDATE` a `query_cache` row (`search/query-cache.ts`, `SemanticQueryCache.lookup`, `bumpHit`, `store`). `hybridSearchCached` schedules cache write after response. This is direct raw SQL and is not a typed carry member in the checkout inspected.
- Query can call `captureEvalCandidate` when eval capture is enabled (`search.ts` ~1265), a best-effort persistent write. Hybrid can also capture eval candidates (`maybeCaptureSearch`). These are conditional configuration paths, not unconditional.
- For callers enrolled in access-read collection, `bumpLastRetrievedAt` calls `noteReturnedPages`; `access/read-log.ts` later batches `INSERT access_read_log` and prunes with two `DELETE`s. This is buffered/best-effort and runs outside answer construction; no read-log write occurs for unlogged callers.

## Carry member coverage and first missing boundary

At `0a7fdd4ef6` carry has usable counterparts for:

- `bumpPageRetrievals` (`store-members/page-ops.ts`); `recordSearchTelemetry` / `readSearchStats` (`store-members/telemetry.ts`); `matchSavedFacts` / `listFactQuotedPageMatches` (`store-members/facts-trust.ts`); and `countPendingProjectionPages` / `projectionRebuildProgress` (`store-members/retrieval-coverage.ts`).
- Notifier freshness includes `readNotifierStatusRows` / `hasNotifierCoverage` in the BrainEngine type and the Rust c1 carry-read module. `readSourceFreshness` itself composes them.
- Existing retrieval path's first named outright guard is `search` or `query` at handler entry. If these outer checks were merely hypothetically allowed, a search can proceed through many typed page/vector/fact members, then the first explicitly still-guarded helper is `countEmbeddingHeldPages` if answer metadata reaches that leg. Not all calls reach it: metadata invokes embedding coverage alongside other independent reads, and it is called in the metadata builder.
- Other independent raw-only gaps include the direct search cache reads/writes, direct `readMentionCoverage`, saved/entity fact SQL variants beyond the Rust member's supported subset, held-read coverage, and access-read-log persistence. Their owner boundaries are fact/search-cache/mentions/persistence/access-ledger respectively; do not group all as “search.”
- Part 8/9 filenames: carry divides search/embeddings/facts/projections across `engine-members/part8-82.ts` and adjacent files; queue and journal are distinct store-member domains, with no evidence in these traces that they own these search helper gaps. Retrieval bump and telemetry have existing typed methods; the cache/mention/held/access log gaps need their respective family ownership. PR11505/parts 8–9 ownership remains unassigned here wherever evidence does not establish it.

## Embed stale sweep size / docs alternative

At the current carry checkout, embed-stale is already described as typed in `rust/docs/store/embed-stale-work.md`: `store-members/embed-stale-work.ts` plus `embeddings.rs`; the stale-chunk family is `store-members/embeddings.ts` plus `embeddings.md`. Documented members include `countEmbedPendingProjections`, `listEmbedPendingProjections`, `listEmbedProjectionRepairPages`, `listUnembeddedChunkIndexes`, `sumEmbedBackfillChars`, `hasEmbeddingSignatureDrift`, `invalidateContentDriftChunks`, `readPageProvenanceComplete`, and related methods. The explicit boundary is one store vector column (`embedding`); requesting another column is refused before store call. Also documented: chunk IDs differ on Rust, so cursors are brain-local; content-drift invalidation walks bounded chunks.

This is not a <=30-line change: the sweep spans a family of reads/writes, SQL parity, TypeScript adapters, Rust store methods and parity tests. Recommend an exact limitation row in the relevant store README/docs rather than a superficial TS shim. Existing working alternative for stale work is the typed `gbrain embed --stale` path/importing the embed-stale work member flow; for the non-default vector-column limitation, use the supported single `embedding` column (no import alternative can map a second vector space). No code was changed.
