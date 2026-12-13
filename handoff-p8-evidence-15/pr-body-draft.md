# Part 8 PR body draft (named limits section)

This PR was opened through the sandbox's GitHub login; GitHub shows the repository owner's account as author.

## Named limits

These limits are known and not fixed in part 8. Each one is pinned by a test or a recorded run.

1. The `identity_links` jsonb_agg holds at most one element. The constraint `entity_identities_page_uniq UNIQUE (source_id, page_id)` (src/core/schema-migrations/v137-entity-identities.ts:43) allows one link per page. The Rust store keeps one record per page.
2. `ownerIdentity` still refuses on the Rust engine, as on master: it calls executeRaw at src/core/identity/owner.ts :85, :119 and :132. The owner tests run on PGLite and Postgres.
3. All Postgres runs use pgvector/pgvector:pg16@sha256:484e8380 (glibc 2.36). A Postgres on glibc 2.41 or later refuses the shadow seed (fail-closed, master en-us-v1 table).
4. take-vector-search on Rust is 0 pass / 3 refused / 0 fail. take-trust-fields on Rust is 2 / 5 / 0: 4 cases refuse at readRowTrustRows (capability timeline) and 1 at insertTrustProposal (capability pages).
5. L4 limits: 8 cycle-lock cases refuse on Rust (capability minion_queue). Rust refuses expirations in the last ~30 years of the PG range. Steal-grace arithmetic is not covered. Page-embedding lease paths stay on minutes_us.
6. L5 does not cover part8-291. On Rust, an outer transaction's config read (readConfigForUpdate, a read member) can see a nested savepoint's value that is later rolled back. SQL queues the outer statement while the child is open.
7. decided_at NUL: SQL engines split on master; Rust matches PGLite. PGLite refuses a NUL in an identity decision's decided_at with 22021. The Postgres engine stores the instant written before the NUL (postgres.js sends `new Date(text).toISOString()`), and rejects in the client with `Invalid Date` when nothing readable comes before the NUL. Pinned per arm by test/engine-parity/exact-identity-nul.test.ts.
8. Alias lookups on Rust sort in byte order. On a Postgres or PGLite brain, `resolveAliases` sorts by the database collation, as master does. The Rust store sorts the same rows in byte order, so on a brain whose collation is not C the row order can differ. The swap report names this difference (`KNOWN_COLLATION_ORDER_REPORT`). The set of rows is the same.
9. Chunk listing order is not master's order. The two chunk reads at src/core/engine-sql/chunk-reads.ts:146 and :152 sort by source, slug, chunk index and id in byte order. Master gave these reads no defined order, so no single master output exists to match.
10. The take grade read at src/core/engine-sql/takes-reads.ts:309 keeps its byte-order sort. Master's open draft PR 11613 changes the same read; this PR leaves it as is until that PR lands.
11. The query cache's nearest-match read (src/core/search/query-cache.ts:264) breaks a distance tie by cache id in byte order. Master gave no tiebreak, so master's order for a tie is not defined.
12. The held-input read of derived generations (src/core/engine-sql/derived-generations.ts:123) sorts by source and owner key in byte order. Master has no such read; it is new in this PR.
13. The chunk language list (src/core/engine-sql/chunk-reads.ts:102) reads distinct languages in byte order. Master's read had no ORDER BY, so master's order is not defined.
14. A NUL refusal (22P05) on the Rust engine has no Postgres `detail` or `where` field. No user sees the difference: the CLI prints only the error message (src/cli.ts:78), MCP structured errors do not copy `detail` or `where` (src/mcp/dispatch.ts:1144), and import and page input strip NUL first.
15. A segmented page id above the 32-bit range is refused differently on Rust. No caller can send one: the id always comes from `pages.id`.
16. A malformed mention generation is `invalid_argument` on Rust where Postgres says 22P02. No TypeScript caller sends a generation to the store.
17. A non-hex purge-sweep cursor is `invalid_argument` on Rust. The cursor is internal; the engine wrappers are its only callers, and the SQL error code is not pinned by a test.
18. Five engine-shared reads have no output order dependence: jobs-status.ts:44/:67/:89 feed sums or Map lookups; eval-harness-reads.ts:91 builds a scan whose final output sorts every field; repair-busy.ts:27 feeds only Set.has. They keep byte order where master had no defined order or no corresponding read.
19. eval-harness-reads.ts:189 sorts hidden table names in byte order. The exception joins those names in order. No product caller exists today; the exception text is a named limit.
20. repair-busy.ts:25 sorts sync cursor fingerprints in byte order. With two missing manifests, the message names the first run in that order. A three-arm preservation pin checks a-1 before a0 (en_US reverses them). This pin needs an en_US Postgres arm; CI supplies it, and part7b-74-c2-master-sql-pin.test.ts:35 also pins COLLATE "C". Master names an unspecified run because it has no ORDER BY.
21. Outside a transaction, a refused later batch of manifest rows now keeps the earlier batches on Rust, as on PGLite and Postgres. Outer-transaction cases are direct-member pins, not full import/put/edit/append flows: current Rust callers refuse earlier at stageBatchBytes. Full-flow cases become required when that Rust path becomes reachable. A caller that catches a refusal can still commit other statements on Rust; SQL aborts the transaction. No current stageManifestRows caller catches it inside the transaction.
22. Caught ordinary refusals do not abort Rust transactions generally, not only stageManifestRows: Store::write_under uses Transaction::statement, which drops a failed statement layer without aborting the transaction (lib.rs:1246-1269; transactions.rs:737-776). Refusals before the statement and ordinary read errors likewise do not mark it aborted. Panics and rollback/merge failures can mark it aborted; errors that escape the TypeScript transaction callback trigger full rollback (rust-engine.ts:747-758).


23. Repair-busy input NULs are unreachable from current product callers: source ids, incarnations and run ids come from stored text, which cannot contain NUL. Rust read_repair_busy_rows returns empty sets for a NUL sourceId or incarnation (fail-open), while SQL throws 22021 (fail-closed); readOpCheckpointRecord returns invalid_argument on Rust versus SQL 22021. Callers: repair-io.ts:104, drift-classify.ts:737, fast-import-head.ts:248, file-repair.ts:313, frontmatter.ts:545, segmented-tiling.ts:315. This joins the separate test-first no_nul-callers item after batch 3.
24. A scalar JSON string intent "renameFrom" matches PostgreSQL's ? operator but not Rust sync_queued. All current writers store object intents. This joins the separate test-first edge-input item after batch 3.
25. Rust reads the three repair-busy result sets from one snapshot; SQL runs up to three queries. Rust gives a stricter snapshot. Results agree without an intervening concurrent commit.
26. Rust refuses unknown repair-busy option keys with engine_capability_missing and enables ignoreNonSyncQueued only for === true. Current callers use only excludeIds and a literal true.

27. RawValue-key preservation is limited to page-body/segmented-body and manifest JSON paths. The shared PageRecord.frontmatter field also protects inline stored reads as a necessary dependency. Other JSON members still interpret the key as serde_json raw transport until the separate test-first sweep. Census: https://github.com/garrytan/gbrain/blob/vorflux/part8-evidence-15/handoff-p8-evidence-15/rawvalue-census.md

## Reviews this PR needs

- The Rust store change that commits each manifest batch on its own outside a transaction changes transaction behavior. It needs a careful read by the merge owner: pending.
- Round 1 used a different family from the opus author at default effort: OpenAI Codex CLI, `model: gpt-6.3-astra`, `reasoning effort: none`; no blockers, risk 3/10. The same round's in-family review found stale coverage and transaction-doc issues, fixed in 5cdd03f586. The high-effort different-family review remains pending at PR time as round 2 and the final round: Gemini carbon + neon pair plus Astra high, with the C diff named. The merge owner's careful read remains pending at PR time.

- The missing-manifest preservation pin received one clean light read on gemini-4-carbon, with no must-fix. The read covered both changed files, TS/SQL repair-busy, the Rust member, repair_plan_scans.rs, op_checkpoint.rs, kv.rs, the parity harness and CI workflows. No further review round follows for this pin.

## Pending findings and byte-count hold

- Repair-busy cursor ordering is accepted with the preservation pin in named limit 20. No runtime ordering change is needed.
- The independent byte-count check used `gpt-6.3-astra`, effort `high`, with rounds 1 and 2 recorded. It found a pre-existing blocker: a nested `$serde_json::private::RawValue` key changes decoded JSON and byte counting. A scratch probe confirmed SQL returns 22003 while Rust returns 22P05 one byte beyond the accounted boundary. Branch `vorflux/part8-bytecount` stays at 61c3dabfd3, unchanged and unmerged; a separately reviewed narrow fix is required on vorflux/part8-rawvalue before integration.
- The byte-count helper conservatively counts one extra comma byte per nonempty batch on both implementations. Tests pin master's accounted boundary, not emitted JSON length. No assertion changed.
- Other untested native input differences: non-finite numbers, undefined fields or array entries, lone surrogates, typed integer conversion, and nesting limits. These remain coverage gaps for the after-batch-3 edge-input item, not proven bugs.

## Follow-up items (after this PR)

- One shared JavaScript number formatter: page_body's new `js_number.rs` is the third copy (the others are facts.rs and vectors.rs; the facts.rs copy prints 1e-7 and 1e21 unlike JavaScript). Test-first, a red case per changed message.
- Facts reserve and source-pages asymmetry; links and repair-busy `no_nul` callers; scalar JSON string intents; typed int columns given 1e10, 1.5 or 1e21, and a lone surrogate, on Rust versus SQL. Each test-first.

## Approvals

- Owner go-ahead (2026-12-12 PST): <dated line, filled in when the PR opens>

## /ship receipts

<copied byte for byte from the /ship run on the final pushed commit>


## Ordinary frontmatter numeric-text coverage limit

Literal numeric spelling from stored SQL text is checked by a Rust test only. No JS write can produce it, and the parity suite has no raw-seed fixture. The native test exercises Store::import_relation, PageRecord stored serialization/deserialization and readIdentitySiblingCandidates text output. The three-arm putPage case checks only JS-representable numbers, Unicode, key order and nested containers. Both new cases pass before and after the scoped fix; dropping kept text makes the native case fail.


## Held serializer and float precision follow-up

The scoped serializer routing fix is 1805a1fde1; ordinary fractions remain red on the routing branch. Separate unmerged float_roundtrip candidate fd1b9af1c8 fixes stored finite-number drift and expanded PostgreSQL maximum-number parsing. Its full Rust library and affected parity files pass; isolated parse microbenchmark costs 13.64% more elapsed time, not an end-to-end latency claim. Scope ruling/review remains pending. RawValue reopen evidence and owned JSON path gaps are recorded on evidence-15 in logs/rawvalue/float-fix/STATUS.md and part8-owned-json-paths.md.
