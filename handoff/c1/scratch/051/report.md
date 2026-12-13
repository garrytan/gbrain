# EMBER-c1-051 read-only runtime result

TL;DR: We learned fresh Rust MCP search/query do not touch query_cache with the protected PR11505 guard intact. They stop at requireLegacyPart5Sql. The separate MCP cache_stats operation does attempt SQL against query_cache even though semanticResultCacheAvailable() is false. You should document cache_stats' SQL-only limitation, not attribute the protected search/query refusal to query-cache storage.

## Provenance and safety

- Refreshed probe: /code/c1-053-stacktop-probe at ab14d259d36cbb63b50f82ce08f4450f888024b5; clean before and after.
- Scratch overlay: /var/tmp/c1/051/overlay, base ab14 plus all 3c90bcfc366214c08aac1b5d9df9164089322063 tracked contents EXCEPT src/core/ops/search.ts. The only pinned carry change in that file deletes its requireLegacyPart5Sql import and two guards, which this task forbids. It therefore remains byte-identical to ab14. All 20,571 tracked overlay files byte-verified against those pins, zero mismatches.
- Original addon: /code/c1-stacktop-probe/rust/target/addon/gbrain_engine.linux-x64-glibc.node. SHA-256 368dcb3ba8a293691ee5117cb66a30be44aeeade80e96fdf1626ec537b841c6c; unchanged.
- Actual MCP SDK Client/StdioClientTransport, not direct handler invocations. External preload wraps engine prototype methods, native Brain methods through process.dlopen, and capability checks without changing return values. Passive stdin emit wrapper identifies MCP requests. Original method receiver retained.
- Fresh isolated HOME/config/database for each run, Rust init --no-embedding --non-interactive and PGLite init --db-only --no-embedding --non-interactive. No owner/access binding or owner-brain path access. Clean child environment; no credential forwarding; external fetch denied. Zero fetch calls recorded in all four successful runs.
- No source checkout edits, commits, guard bypasses, providers, or external sessions. Main checkout acquired unrelated concurrent edits during investigation; they were not incorporated into scratch, changed, or reverted.

## Bounded verified traces

Both unchanged ab14 and protected carry overlay give identical outcomes:

| Actual MCP call | Rust | Fresh PGLite --db-only | query_cache attempts |
|---|---|---|---|
| search {query:'rivers sea',limit:5} | engine_capability_missing, member=search, raw_sql | [] | 0 both |
| query {query:'where do rivers meet the sea',limit:5} | engine_capability_missing, member=query, raw_sql | [] | 0 both |
| search {...,match:'keyword'} | engine_capability_missing, member=search, raw_sql | [] | 0 both |
| cache_stats {} | engine_capability_missing, member=executeRaw, raw_sql | enabled:false, all row/hit counts 0 | 1 SQL attempt each; no native cache call |

semanticResultCacheAvailable() returned false in all four server processes. All search/query request windows recorded zero engine relationExists calls, zero query_cache raw SQL attempts, zero native cache-named methods. Wrapper counts: 1684 Rust engine methods, 2468 native methods. Request windows can contain unrelated startup/housekeeping activity, so non-cache native/config calls are not attributed exclusively to search.

### Exact live stop (protected source in baseline and overlay)

search: src/core/ops/search.ts:741
query: src/core/ops/search.ts:965
  -> requireLegacyPart5Sql at src/core/legacy-part5-surface.ts:7
  -> lacksRawSql at src/core/engine-capabilities.ts:143, capabilities.has('raw_sql') == false
  -> sqlEngineKind throws capabilityMissing at src/core/sql-engine-kind.ts:24

These are captured actual MCP stacks. The guard prevents evidence about any later Rust search stage. No guard was lifted to speculate about a later failure.

### Exact live cache_stats path

src/core/ops/search.ts:1457-1460 imports/constructs SemanticQueryCache and awaits stats unconditionally.
src/core/search/query-cache.ts:422 attempts engine.executeRaw; SQL names FROM query_cache at :433.
src/core/rust-engine.ts:913 refuses executeRaw before native execution.
The hard-off check only formats enabled at src/core/ops/search.ts:1463, after stats; it does not protect stats.

Thus cache_stats makes a real TypeScript query_cache SQL attempt but does not execute SQL or touch native query-cache storage. PGLite executes the same statement successfully.

## Static only: cache-off hybrid path

src/core/search/query-cache.ts:35 hard-returns false.
src/core/search/hybrid.ts:1228-1230 short-circuits prepareSemanticCache and sets semanticCache=null.
src/core/search/hybrid/cache-stages.ts:252-254 marks null cache skipped. hybrid.ts:1273 requires semanticCache && !skipCache before lookup; hybrid.ts:1352 requires semanticCache before store (:1366-1367).
The prepareSemanticCache branch at cache-stages.ts:104 (config read :195) is dormant. Neither pinned version contains relationExists('query_cache') in this search branch. Purge-related query_cache relation checks elsewhere are not MCP search runtime evidence.
Rust lists query_cache as unsupported in src/core/rust-engine/store-members/purge-receipt.ts:16; relationExists would refuse it at :32-35, but no such call occurred in these MCP requests.

## Hypotheses evaluated

1. Search/query fail because they reach unsupported query_cache despite semantic cache off: rejected for the protected runtime. Actual stacks stop at the earlier part-5 raw_sql guard; no cache attempts.
2. All query_cache access disappears when semanticResultCacheAvailable is false: rejected. Actual MCP cache_stats attempts query_cache SQL before consulting the enabled output flag.
3. The cache_stats failure is missing native query-cache storage: refined. Its immediate runtime stop is the generic executeRaw raw_sql refusal, not relationExists or a native cache member. Adding native cache storage would neither be allowed by EMBER-c1-051 nor fix that raw SQL caller.
4. A broken MCP transport could explain Rust search refusal: rejected by successfully initialized actual SDK requests and fresh PGLite controls returning normal results. Two discarded harness starts were corrected before evidence collection (Bun preload CLI placement, then an eager stdin listener that consumed initialization input). No failed harness attempt is counted as a tool trace.

## README verdict and recommendation

Neither pinned rust/README.md has a query-cache Named limits entry. A narrow limit saying MCP cache_stats is SQL-only is runtime-justified. A limit blaming fresh MCP search/query on query_cache is not justified by these protected traces. Existing owner-bound lineage limitation at README lines 290-293 does not explain these fresh ownerless guard refusals. Preserve PR11505; report that guard as the current next stop and explicitly leave deeper Rust search behavior unproven. No recommendation to add native cache storage/members.

Evidence files: verified-summary.json, overlay-byte-verification.json, overlay-provenance.json, baseline-ab14-{rust,pglite}-{trace.jsonl,mcp.json}, overlay-v3-{rust,pglite}-{trace.jsonl,mcp.json}; all under /var/tmp/c1/051.

https://github.com/garrytan/gbrain/blob/ab14d259d36cbb63b50f82ce08f4450f888024b5/src/core/ops/search.ts#L741
