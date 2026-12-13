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
18. Six engine-shared reads now sort in byte order where master's SQL had no ORDER BY, so master's order was not defined. No output shows their order: the job counts are summed or looked up by key (src/core/engine-sql/jobs-status.ts:44, :67, :89), the two eval-harness reads feed a fully sorted scan or one error message with no CLI caller (src/core/engine-sql/eval-harness-reads.ts:91, :189), and the held paths only feed a Set lookup (src/core/engine-sql/repair-busy.ts:27).
19. Outside a transaction, a refused later batch of manifest rows now keeps the earlier batches on Rust, as on PGLite and Postgres. These are direct-member tests, not end-to-end import/edit tests: current Rust callers refuse earlier at stageBatchBytes. Inside a transaction, a caller that catches the refusal can still commit the other statements on Rust; PGLite and Postgres abort the transaction. No caller catches it today.

## Reviews this PR needs

- The Rust store change that commits each manifest batch on its own outside a transaction changes transaction behavior. It needs a careful read by GBrain Minder: pending.
- Review from a different model family (counted inside the review cap): done in round 1 by OpenAI Codex CLI. Exact log: `model: gpt-6.3-astra`, `reasoning effort: none`. This is one default-effort round, not a high-effort review. No blockers, risk 3/10. The same round's in-family review found one blocker (stale parity coverage list) and risk 4/10; both reviews' doc findings were fixed in the same commit.

## Pending findings and byte-count hold

- Repair-busy cursor ordering reaches the run id in the missing-manifest error. The branch sorts fingerprints in byte order; master had no defined ordering. Owner ruling pending. The other six rows have no current order-sensitive product output; see the seven-row evidence table.
- The independent byte-count check used `gpt-6.3-astra`, effort `high`, with rounds 1 and 2 recorded. It found a pre-existing blocker: a nested `$serde_json::private::RawValue` key changes decoded JSON and byte counting. A scratch probe confirmed SQL returns 22003 while Rust returns 22P05 one byte beyond the accounted boundary. Branch `vorflux/part8-bytecount` stays at 61c3dabfd3, unmerged and unchanged, pending Minder's answer.
- The byte-count helper conservatively counts one extra comma byte per nonempty batch on both implementations. Tests pin master's accounted boundary, not emitted JSON length. No assertion changed.
- Other untested native input differences: non-finite numbers, undefined fields or array entries, lone surrogates, typed integer conversion, and nesting limits. No fix starts before the owner ruling.

## Follow-up items (after this PR)

- One shared JavaScript number formatter: page_body's new `js_number.rs` is the third copy (the others are facts.rs and vectors.rs; the facts.rs copy prints 1e-7 and 1e21 unlike JavaScript). Test-first, a red case per changed message.
- Facts reserve and source-pages asymmetry; links `no_nul` callers; typed int columns given 1e10, 1.5 or 1e21, and a lone surrogate, on Rust versus SQL. Each test-first.

## Approvals

- Owner go-ahead (2026-12-12 PST): <dated line, filled in when the PR opens>

## /ship receipts

<copied byte for byte from the /ship run on the final pushed commit>
