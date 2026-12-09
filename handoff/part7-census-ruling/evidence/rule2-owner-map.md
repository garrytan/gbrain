# RULE2 real-owner mapping and exact RULE3 source

> P1 FOLLOW-UP CORRECTION: The earlier CUT-SIDE P1 label below is superseded by `rule2-p1-boundary.md` / `.json`. All375 owner-absent mappings have explicit matching cutter ownership:84 own7.1 and291 otherparts, all live. Owner+own-only restoration would hide291 capabilities. P1 is HELD under the existing inventory rule; no safe narrow patch and no files edited. Earlier restore directions are boundary evidence, not an executable authorization.


## TL;DR

**We learned the C-order, UTC, fingerprint-v2 and ANN changes really are present in the part6 owner. Keep them HELD.** Complete implementation blob comparisons and every cited source are pinned below. Do not convert those held semantics back to older master just to make pins pass.

**We also learned the stand-in is not an exact owner baseline:** runtime classification2554 at6.7 and2602 at6.8 vs real-owner2227,345/375 extra keys (6.7 also misses18 owner keys); stand-in golden631 vs real-owner2227. Real owner has refreshed golden bytes. All132 owner-present changed SQL variants and27 owner-present driver variants match;14 source variants and14 matching driver variants sit outside the real-owner surface. Preserve the distinction between held production semantics and cut-side dropped/boundary fixtures.

**RULE3 exact source is FOUND, not a decision blocker.** Current master,9bf owner and both stand-ins share old blob045d6da34f. Restore existing migrated blob9ec14cfff0 from pinned cutter input379043be (also stack-wip7d916e72). It deletes D35 and adds the original planner read to E36 while preserving >=2. No new contracts.

## Comparison points

- standin6.7: `e3ece1a2b6786ab0180f454774b648b094ee613e`
- standin6.8: `a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe`
- part6_real_owner: `{'branch': 'origin/vorflux/part6-6.1-6.8', 'sha': '9bf4a4971d7dbb3de785ccae00849edf57972713'}`
- master: `d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8`
- part6_cutter_input: `379043be4fced323a30c0ce7b61afa1e6fd3e94a`
- part6_stack_wip: `7d916e72c869cf8d33184772095b307e2c1e6822`
- matcher11227_read_only_head: `6b610c8bbfbecced41288cfb4eb5a545cde84deb`

## Explicit ruling per case/group

| Group | Census cases | Ruling | Exact owner citation | Action |
|---|---|---|---|---|
| C | 5 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/retention-purge.ts:101–108` | The real owner has the exact same bounded expiring-origin member AND the old JIT-probe trace. Master feb2bfec06b097712fa851d8f3efeff61b818eb7 intentionally moved timeout handling ahead of the probe. Therefore this pin is prerequisite-owned, not an own-part7 statement mismatch; do not put an unbounded probe back. |
| N | 6,7 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/repair-bookkeeping.ts:97–104` | The real owner has identical bound-array read/lock protocol and identical six-kind pin. Master a23587ceb2515559a2753951519dcda529d56478 added published-works to the common list. Keep seven production kinds after master carry-up; changing the prerequisite pin remains held. |
| P1 | 8 | **CUT-SIDE MISTAKE** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `test/helpers/postgres-engine-sql-cases.ts:209–217` | The same 78 legacy reclassifications are present in the real owner, but the total inventory is NOT the same: stand-in6.7 runtime2554 and6.8 runtime2602 vs owner2227 (6.7 has345 extra/18 missing owner keys;6.8 has375 extra/0 missing); stand-in golden631 vs refreshed owner2227. All375 stand-in-only keys are boundary extras, not owner-held inventory. The owner and stand-in agree on every2227 common classification. Restore exact owner baseline bytes before adding only separately proven own-part7 members; do not blindly repin2602. |
| P2 | 9 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/pages.ts:521–531` | The real owner carries the same C-order/keysets and snapshot/fingerprint bytes. 38/38 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P3 | 10 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/links.ts:670–680` | The real owner carries the same C/BFS ties, deterministic aggregates, path wrapper and snapshot bytes. 20/20 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P4 | 11 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/tags.ts:14–24` | The real owner carries the same C DISTINCT and ORDER BY. 3/3 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P5 | 12 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/timeline.ts:182–192` | The real owner carries the same explicit UTC date/time SQL. 10/10 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P6 | 13 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/sources.ts:222–232` | The real owner carries the same C ordering, JSON and source parameter protocols. 28/28 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 14 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P7 | 14 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/chunks.ts:415–425` | The real owner carries the same C source tie ordering and snapshot/fingerprint bytes. 13/13 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P8 | 15 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts.ts:605–615` | The real owner carries the same C ontology ordering/aggregate plus ANN distance/id wrapper. 8/8 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P9 | 16 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/salience.ts:106–116` | The real owner carries the same C aggregate/tie ordering. 11/11 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P10 | 17 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/code-edges.ts:74–84` | The real owner carries the same three master-identical SQL statements plus typed executor route. 1/1 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 0 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| P11 | 18 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/code-edges.ts:74–84` | The real owner carries the same unsafe/tagged protocol additions. 27/27 owner-present changed variants match exact textSha256, lane, parameter shapes and events; 14 variants are absent from owner fixture coverage. No contradictory owner-present variant exists. Prerequisite production semantics are HELD, not an own-part7 mistake. |
| I | 24,25,28,29 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:179–183` | The complete owner facts-recall.ts blob equals both stand-ins. C collation on pair DISTINCT/order is therefore a real prerequisite change, not an own-part7 collation rewrite. Preserve it; master quarantine additions do not authorize collation reversal. |
| L | 37,38 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:62–68` | The exact v2 fallback and v2 match term exist in the real part6 owner, byte-identical to both stand-ins. Matcher11227 head does not contain this term; that does not displace the verified part6 owner. Keep matcher held and do not restore older master v1-only SQL. |
| M | 39,40 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:53–60` | The real owner has the exact same C region cursor/order and C sample-slug sort; target_pages is unchanged. These are prerequisite-owned semantics, not own-part7 bytes to restore. |
| H-ANN | 30,31,32,33,34 | **HELD** | Rust engine part6 owner; origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` | The exact inner distance-only ANN LIMIT plus outer distance,id tie sort and duplicated vector binds exist in the real owner (complete facts-recall.ts blob identity). Preserve the wrapper. The missing master f.value projection is separate RULE1 work, not permission to replace this prerequisite wrapper. |

### Every exact census identity

| # | Exact failing suite / case | Ruling | Owner, branch@fullsha, file:line |
|---|---|---|---|
| 5 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > listExpiringOriginPages/default (src/core/repair/origin-carry.ts:196 expiringOrigins, at 85ad984039) | **HELD** (C) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/retention-purge.ts:101–108` |
| 6 | `test/engine-sql-dynamic-pins-b.test.ts` — repair-bookkeeping.ts rendered SQL > listConnectorSources matches the connector kinds with one bound array | **HELD** (N) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/repair-bookkeeping.ts:97–104` |
| 7 | `test/engine-sql-dynamic-pins-b.test.ts` — repair-bookkeeping.ts rendered SQL > listConnectorSources with a lock takes the lock statement first and binds the kinds in both | **HELD** (N) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/repair-bookkeeping.ts:97–104` |
| 8 | `test/engine-sql-sql-text.test.ts` — EO8 classification > every PostgresEngine prototype member is classified exactly once | **CUT-SIDE MISTAKE** (P1) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `test/helpers/postgres-engine-sql-cases.ts:209–217` |
| 9 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > pages: every method completes and its SQL text matches master | **HELD** (P2) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/pages.ts:521–531` |
| 10 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > links: every method completes and its SQL text matches master | **HELD** (P3) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/links.ts:670–680` |
| 11 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > tags: every method completes and its SQL text matches master | **HELD** (P4) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/tags.ts:14–24` |
| 12 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > timeline: every method completes and its SQL text matches master | **HELD** (P5) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/timeline.ts:182–192` |
| 13 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > sources: every method completes and its SQL text matches master | **HELD** (P6) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/sources.ts:222–232` |
| 14 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > chunks: every method completes and its SQL text matches master | **HELD** (P7) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/chunks.ts:415–425` |
| 15 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > facts: every method completes and its SQL text matches master | **HELD** (P8) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts.ts:605–615` |
| 16 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > salience: every method completes and its SQL text matches master | **HELD** (P9) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/salience.ts:106–116` |
| 17 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > code-edges: every method completes and its SQL text matches master | **HELD** (P10) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/code-edges.ts:74–84` |
| 18 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > driver facts (tagged vs unsafe, param count, unsafe options) match master | **HELD** (P11) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/code-edges.ts:74–84` |
| 24 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (one source) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys | **HELD** (I) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:179–183` |
| 25 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys | **HELD** (I) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:179–183` |
| 28 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (no filters) <- src/core/search/fact-relevance.ts:355 poolEntityPairs | **HELD** (I) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:179–183` |
| 29 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (remote, trust floor, every filter) <- src/core/search/fact-relevance.ts:355 poolEntityPairs | **HELD** (I) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:179–183` |
| 30 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column without declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | **HELD** (H-ANN) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` |
| 31 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column with declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | **HELD** (H-ANN) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` |
| 32 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (halfvec column) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | **HELD** (H-ANN) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` |
| 33 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan strict_order: version read, settings read, settings set, select, settings reset) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | **HELD** (H-ANN) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` |
| 34 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan off: only ef_search is set) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | **HELD** (H-ANN) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/facts-recall.ts:133–147` |
| 37 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — claim_keys sends the old keying statement | **HELD** (L) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:62–68` |
| 38 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — claim_matches sends the old fingerprint match statement | **HELD** (L) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:62–68` |
| 39 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — split_fence_slots sends the old split fence statement | **HELD** (M) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:53–60` |
| 40 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — target_pages and sample_slugs send the old page reads | **HELD** (M) | Rust engine part6 owner (Vorflux AI source commits); origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713, `src/core/engine-sql/withdrawal-discovery.ts:53–60` |

P1 is a genuine nonidentical owner boundary, not a blanket HELD inventory. Exact restore sources are `git show 9bf4a4971d7dbb3de785ccae00849edf57972713:test/helpers/postgres-engine-sql-cases.ts` and the same ref’s `test/fixtures/goldens/sql-text/_classification.json`; all375 extra keys/values and full exact owner bytes are embedded in JSON. Restore the owner boundary, then account for own-part7 additions separately; do not delete later owned members by whole-file copying.

### Golden fixture omission is separate from held SQL

Real-owner refreshed golden files are embedded byte-for-byte in JSON `owner_baseline_files` with Git blob and SHA-256. P2–P10 SQL semantics and P11 owner-present driver protocol remain HELD. The stand-in’s older fixtures omitted those real-owner baselines. This report does not edit them or grant blanket refresh permission. In particular,14 source fixture variants (11 member names) and14 driver variants are absent from owner coverage; their implementation functions existing in a module is not proof that those members belong to that owner cut.

### Exact owner source excerpts

#### C: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/retention-purge.ts:101–108`

```ts
const bounded = { timeoutMs: 120_000, jitOff: true, prepare: false };

/** The soft-deleted privacy origins (an atom, or a page the privacy rules hide) expired past `hours`, by id. */
export async function listExpiringOriginPages(exec: Raw, hours: string): Promise<ExpiringOrigin[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - (${hours} || ' hours')::interval AND (p.type = 'atom' OR NOT ${trustedSql(privacyPartSql('p'))}) ORDER BY p.id`);
  const rows = await exec.executeRaw<{ id: number; source_id: string; slug: string }>(text, params, bounded);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/retention-purge.ts#L101

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/postgres-engine.ts:5224–5245`

```ts
  async executeRaw<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    opts?: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; jitOff?: boolean; prepare?: boolean },
  ): Promise<T[]> {
    // try/finally (not .finally on the promise): runUnsafe throws
    // SYNCHRONOUSLY on a pre-aborted signal, which would skip a chained
    // .finally and leak the counter.
    throwIfRequestAborted();
    this.checkoutGauge.acquire('raw');
    try {
      if (opts?.jitOff || (opts?.timeoutMs !== undefined && !this._pageTransaction)) return await holdSearchConnection(async () => {
        if (opts.jitOff && await needsJitOff(this.sql, this._pageTransaction)) return await runJitOffStatement<T>(this.sql, this._pageTransaction, sql, params, opts, (c, s, p, o) => this.runUnsafe(c, s, p, o), () => this.checkoutGauge.checkedOut());
        // #6278: a transaction-local statement_timeout, which holds through a transaction-mode pooler (postgres-engine/bounded-statement.ts).
        return opts.timeoutMs !== undefined && !this._pageTransaction ? await runBoundedStatement<T>(this.sql, sql, params, { ...opts, timeoutMs: opts.timeoutMs }, () => this.checkoutGauge.checkedOut()) : await retryReadOnlyAutocommit(this.sql, c => this.runUnsafe<T>(c, sql, params, opts));
      }, opts.signal);
      return await retryReadOnlyAutocommit(this.sql, c => this.runUnsafe<T>(c, sql, params, opts));
    } finally {
      this.checkoutGauge.release('raw');
    }
    // Pre-#406 behavior: throw on any error including connection death.
    // Per-call auto-retry is not safe here because executeRaw is also used
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/postgres-engine.ts#L5224

`9bf4a4971d7dbb3de785ccae00849edf57972713` `test/engine-sql-caller-raw-sql-pins.test.ts:4300–4303`

```ts
    case: { method: 'listExpiringOriginPages', variant: 'default', run: e => e.listExpiringOriginPages('48') },
    // originSql('p') at 85ad984039 (origin-carry.ts:43), spelled in; the caller sent it bounded (jit off, 120 s timeout).
    texts: () => ["SELECT current_setting('jit') AS jit", 'BEGIN READ WRITE; SET LOCAL jit = off; SET LOCAL statement_timeout = 120000', `SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND (p.type = 'atom' OR NOT ${privacyPartSql('p')}) ORDER BY p.id`, 'COMMIT'],
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/test/engine-sql-caller-raw-sql-pins.test.ts#L4300

`d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8` `src/core/postgres-engine.ts:3563–3567`

```ts
        // #6278/#11243: pipeline SET LOCAL jit = off + statement_timeout directly under timeoutMs without an unbounded needsJitOff probe.
        if (opts.timeoutMs !== undefined && !this._pageTransaction) return await runBoundedStatement<T>(this.sql, sql, params, { ...opts, timeoutMs: opts.timeoutMs }, () => this.checkoutGauge.checkedOut());
        if (opts.jitOff && await needsJitOff(this.sql, this._pageTransaction)) return await runJitOffStatement<T>(this.sql, this._pageTransaction, sql, params, opts, (c, s, p, o) => this.runUnsafe(c, s, p, o), () => this.checkoutGauge.checkedOut());
        return await retryReadOnlyAutocommit(this.sql, c => this.runUnsafe<T>(c, sql, params, opts));
      }, opts.signal);
```

https://github.com/garrytan/gbrain/blob/d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8/src/core/postgres-engine.ts#L3563

#### N: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/repair-bookkeeping.ts:97–104`

```ts
export async function listConnectorSources(exec: SqlExecutor, opts: { lock?: boolean } = {}): Promise<ConnectorSourceRow[]> {
  const kinds = [...CONNECTOR_SOURCE_KINDS];
  if (opts.lock) {
    const lock = renderFragment(sqlFragment`SELECT id FROM sources WHERE config->>'kind' = ANY(${kinds}::text[]) ORDER BY id FOR SHARE`);
    await exec.executeRaw(lock.text, lock.params);
  }
  const { text, params } = renderFragment(sqlFragment`SELECT id,incarnation::text,local_path,config,archived FROM sources WHERE config->>'kind' = ANY(${kinds}::text[])`);
  return exec.executeRaw<ConnectorSourceRow>(text, params);
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/repair-bookkeeping.ts#L97

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/persistence/connector-kinds.ts:7–9`

```ts
export type ConnectorKind = 'google' | 'github' | 'meetings' | 'slack' | 'imessage' | 'apple-contacts';

export const CONNECTOR_SOURCE_KINDS: readonly ConnectorKind[] = ['google', 'github', 'meetings', 'slack', 'imessage', 'apple-contacts'];
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/persistence/connector-kinds.ts#L7

`d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8` `src/core/persistence/connector-kinds.ts:7–9`

```ts
export type ConnectorKind = 'google' | 'github' | 'meetings' | 'slack' | 'imessage' | 'apple-contacts' | 'published-works';

export const CONNECTOR_SOURCE_KINDS: readonly ConnectorKind[] = ['google', 'github', 'meetings', 'slack', 'imessage', 'apple-contacts', 'published-works'];
```

https://github.com/garrytan/gbrain/blob/d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8/src/core/persistence/connector-kinds.ts#L7

`9bf4a4971d7dbb3de785ccae00849edf57972713` `test/engine-sql-dynamic-pins-b.test.ts:145–157`

```ts
  test('listConnectorSources matches the connector kinds with one bound array', async () => {
    const { calls, exec } = recorder();
    await listConnectorSources(exec);
    expect(calls).toEqual([{ text: "SELECT id,incarnation::text,local_path,config,archived FROM sources WHERE config->>'kind' = ANY($1::text[])", params: [KINDS] }]);
  });

  test('listConnectorSources with a lock takes the lock statement first and binds the kinds in both', async () => {
    const { calls, exec } = recorder();
    await listConnectorSources(exec, { lock: true });
    expect(calls).toEqual([
      { text: "SELECT id FROM sources WHERE config->>'kind' = ANY($1::text[]) ORDER BY id FOR SHARE", params: [KINDS] },
      { text: "SELECT id,incarnation::text,local_path,config,archived FROM sources WHERE config->>'kind' = ANY($1::text[])", params: [KINDS] },
    ]);
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/test/engine-sql-dynamic-pins-b.test.ts#L145

#### P1: CUT-SIDE MISTAKE

`9bf4a4971d7dbb3de785ccae00849edf57972713` `test/helpers/postgres-engine-sql-cases.ts:209–217`

```ts
export const DOMAIN_OF: Record<string, string> = {
  'listGraduationPendingRequests': OOS.callerRawSql,
  'listGraduationTopologyRecoveries': OOS.callerRawSql,
  'listGraduationEffectRecoveries': OOS.callerRawSql,
  'listForeignHostBindings': OOS.callerRawSql,
  'hasOAuthBoundSourceColumn': OOS.callerRawSql,
  'listDanglingOAuthClients': OOS.callerRawSql,
  'listPreviewHashCheckpoints': OOS.callerRawSql,
  'readSourcePurgeEpoch': OOS.callerRawSql,
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/test/helpers/postgres-engine-sql-cases.ts#L209

`9bf4a4971d7dbb3de785ccae00849edf57972713` `test/fixtures/goldens/sql-text/_classification.json:1–8`

```ts
{
  "golden": {
    "counts": {
      "chunks": 18,
      "cjk-search": 2,
      "code-edges": 9,
      "facts": 19,
      "files": 4,
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/test/fixtures/goldens/sql-text/_classification.json#L1

#### P2: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/pages.ts:521–531`

```ts
export async function listPages(exec: ScopedRead, filters?: PageFilters): Promise<Page[]> {
    const limit = filters?.limit || 100;
    const offset = filters?.offset || 0;
    const updatedAfter = filters?.updated_after;

    const typeCondition = filters?.type ? sqlFragment`AND p.type = ${filters.type}` : sqlFragment``;
    const tagJoin = filters?.tag ? sqlFragment`JOIN tags t ON t.page_id = p.id` : sqlFragment``;
    const tagCondition = filters?.tag ? sqlFragment`AND t.tag = ${filters.tag}` : sqlFragment``;
    // v0.45.7 keyset (updated_at, slug) supersedes updated_after when set.
    const keyset = filters?.updatedAfterKeyset;
    const updatedCondition = keyset
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/pages.ts#L521

#### P3: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/links.ts:670–680`

```ts
export async function traverseGraph(
  exec: LegacyUnscopedRead,
    slug: string,
    depth: number = 5,
    opts?: TraverseGraphOpts,
  ): Promise<GraphNode[]> {
    const privacy = (page: string, link?: string) => opts?.excludePrivate
      ? trustedSql(`AND ${privatePagesFilterForCaller(page)}${link ? ` AND ${privateLinkOriginFilterForCaller(link)}` : ''}`) : sqlFragment``;
    // v0.34.1 (#861 — P0 leak seal): visited pages are scoped to the caller's
    // source(s) at the seed and at every step, and the per-node `links`
    // aggregation only includes edges to in-scope pages.
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/links.ts#L670

#### P4: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/tags.ts:14–24`

```ts
export async function getTags(
  exec: LegacyUnscopedRead,
  slug: string,
  opts?: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; liveOnly?: boolean },
): Promise<string[]> {
    // #2200: federated grant (sourceIds[]) wins over scalar sourceId. Use
    // `page_id IN (subquery)` — NOT `= (subquery)` — because a federated read of
    // a slug present in >1 allowed source resolves multiple page-ids, which would
    // throw under the scalar-subquery form. DISTINCT unions tags across the
    // matched pages. Scalar/unscoped path keeps the legacy `?? 'default'` default.
    const scope =
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/tags.ts#L14

#### P5: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/timeline.ts:182–192`

```ts
export async function getSince(exec: LegacyUnscopedRead, date: string, opts?: ChronicleTimelineOpts): Promise<ChronicleTimelineRow[]> {
    const limit = opts?.limit ?? 200;
    const kindCond = opts?.kind ? sqlFragment`AND ep.frontmatter->'event'->>'kind' = ${opts.kind}` : sqlFragment``;
    const rows = (await exec.run(sqlFragment`
      SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
             te.page_id, p.slug AS page_slug,
             te.event_page_id, ep.slug AS event_slug,
             ${UTC_EFFECTIVE_DATE} AS effective_date,
             ep.frontmatter->'event'->>'kind' AS kind
      FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/timeline.ts#L182

#### P6: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/sources.ts:222–232`

```ts
export async function listSourceIds(exec: LegacyUnscopedRead): Promise<string[]> {
  const rows = await exec.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id COLLATE "C"');
  return rows.map(r => r.id);
}

/** The only source's id, or null when the brain has none or more than one (corpus-source.ts, sweep, doctor memory_writeback). Unscoped on master. */
export async function readSoleSourceId(exec: LegacyUnscopedRead): Promise<string | null> {
  // The order never reaches output: an id is returned only when exactly one row exists, so no order changes the result.
  const rows = await exec.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id LIMIT 2');
  return rows.length === 1 ? rows[0]!.id : null;
}
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/sources.ts#L222

#### P7: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/chunks.ts:415–425`

```ts
export async function getChunks(
  exec: ScopedRead,
  column: string,
  slug: string,
  scope: { sourceIds?: string[]; sourceId: string },
  opts?: { includeEmbedding?: boolean; excludePrivate?: boolean; requireSafeChunks?: boolean; includeUnsealed?: boolean; hideRederive?: boolean; chunkManifest?: boolean; indexRange?: { from: number; to: number; ordinal?: boolean } },
): Promise<Chunk[]> {
      const colId = trustedSql(quoteIdentifier(column));
      const includeEmbedding = opts?.includeEmbedding === true;
      // #2544: explicit non-vector column list — most callers discard
      // embeddings, so `cc.*` shipped every vector over the wire only to be
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/chunks.ts#L415

#### P8: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/facts.ts:605–615`

```ts
export async function findCandidateDuplicates(
  exec: LegacyUnscopedRead,
    source_id: string,
    entitySlug: string,
    factText: string,
    opts?: { k?: number; embedding?: Float32Array; embeddingModel?: string | null; arm?: 'keyword'; attributedTo?: FactAttribution | null; excludeMemberPages?: boolean; onlyPage?: string },
  ): Promise<FactRow[]> {
    const k = Math.min(Math.max(opts?.k ?? 5, 1), 20);
    const speaker = opts?.attributedTo
      ? sqlFragment`AND (attributed_to IS NULL OR attributed_to = ${opts.attributedTo})`
      : sqlFragment``;
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/facts.ts#L605

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/postgres-engine.ts:4040–4077`

```ts
  async getOntology(entitySlug: string, opts?: OntologyReadOpts): Promise<OntologyValue[]> {
    const sql = this.sql;
    const minConf = opts?.minConfidence ?? 0;
    const includeQ = opts?.includeQuarantined ?? false;
    const asof = opts?.asof ?? null;
    const scope = opts?.sourceIds && opts.sourceIds.length
      ? sql`AND source_id = ANY(${opts.sourceIds})`
      : sql`AND (${opts?.sourceId ?? null}::text IS NULL OR source_id = ${opts?.sourceId ?? null})`;
    // Provenance/entity page gates and the deleted-page hide, BEFORE DISTINCT ON: the caller gets the newest value they may see.
    const privacy = sql.unsafe(`AND ${deletedPageProjectionHiddenSql('facts', 'facts')} AND ${rederiveHiddenSql('facts', 'facts')}${opts?.excludePrivate ? ` AND ${privateFactFilterForReader('facts')}` : ''}${opts?.excludeDiary ? ` AND NOT starts_with(COALESCE(source_markdown_slug, ''), 'life/diary/')` : ''}`);
    const visibility = opts?.visibility ? sql`AND visibility = ANY(${opts.visibility})` : sql``;
    const rows = await sql<OntologyValue[]>`
      SELECT DISTINCT ON (dimension COLLATE "C")
        dimension, value, confidence,
        source_markdown_slug AS source, valid_from, valid_until AS valid_to,
        COALESCE(dim_status, 'active') AS status, id AS fact_id
      FROM facts
      WHERE entity_slug = ${entitySlug} AND dimension IS NOT NULL AND expired_at IS NULL AND ${sql.unsafe(NOT_CONVERSATION_SLOT_SQL)}
        ${scope} ${privacy} ${visibility}
        AND COALESCE(valid_from, '-infinity'::timestamptz) <= COALESCE(${asof}::timestamptz, now())
        AND COALESCE(valid_until, 'infinity'::timestamptz) > COALESCE(${asof}::timestamptz, now())
        AND confidence >= ${minConf}
        AND (${includeQ}::boolean OR dim_status IS NULL OR dim_status = 'active')
      ORDER BY dimension COLLATE "C", valid_from DESC NULLS LAST, confidence DESC, id DESC`;
    return rows.map((r) => ({ ...r, confidence: Number(r.confidence), fact_id: Number(r.fact_id) }));
  }

  async discoverOntologyDimensions(opts?: { sourceId?: string; sourceIds?: string[] }): Promise<OntologyDimensionStat[]> {
    const sql = this.sql;
    const scope = opts?.sourceIds && opts.sourceIds.length
      ? sql`AND source_id = ANY(${opts.sourceIds})`
      : sql`AND (${opts?.sourceId ?? null}::text IS NULL OR source_id = ${opts?.sourceId ?? null})`;
    const rows = await sql<{ dimension: string; entities: number; observations: number }[]>`
      SELECT dimension, count(DISTINCT entity_slug)::int AS entities, count(*)::int AS observations
      FROM facts
      WHERE dimension IS NOT NULL AND expired_at IS NULL AND ${sql.unsafe(rederiveHiddenSql('facts', 'facts'))} AND ${sql.unsafe(NOT_CONVERSATION_SLOT_SQL)} ${scope}
      GROUP BY dimension ORDER BY entities DESC, dimension COLLATE "C"`;
    return rows.map((r) => ({ dimension: r.dimension, entities: Number(r.entities), observations: Number(r.observations) }));
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/postgres-engine.ts#L4040

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/postgres-engine.ts:4086–4110`

```ts
  async findOntologyConflicts(opts?: PageReadScope & Pick<OntologyReadOpts, 'minConfidence' | 'visibility' | 'excludeDiary'>): Promise<OntologyConflict[]> {
    const sql = this.sql;
    const minConf = opts?.minConfidence ?? 0;
    const scope = opts?.sourceIds && opts.sourceIds.length
      ? sql`AND source_id = ANY(${opts.sourceIds})`
      : sql`AND (${opts?.sourceId ?? null}::text IS NULL OR source_id = ${opts?.sourceId ?? null})`;
    // Same page gates as getOntology, inside the CTE so a conflict
    // that only exists because of a hidden provenance is never reported.
    const privacy = sql.unsafe(`AND ${deletedPageProjectionHiddenSql('facts', 'facts')} AND ${rederiveHiddenSql('facts', 'facts')}${opts?.excludePrivate ? ` AND ${privateFactFilterForReader('facts')}` : ''}${opts?.excludeDiary ? ` AND NOT starts_with(COALESCE(source_markdown_slug, ''), 'life/diary/')` : ''}`);
    const visibility = opts?.visibility ? sql`AND visibility = ANY(${opts.visibility})` : sql``;
    const rows = await sql<{ entity_slug: string; dimension: string; values: OntologyConflict['values'] }[]>`
      WITH cur AS (
        SELECT entity_slug, dimension, value, source_markdown_slug AS source, confidence, id AS fact_id
        FROM facts
        WHERE dimension IS NOT NULL AND expired_at IS NULL AND valid_until IS NULL AND ${sql.unsafe(NOT_CONVERSATION_SLOT_SQL)}
          AND (dim_status IS NULL OR dim_status = 'active')
          AND confidence >= ${minConf} ${scope} ${privacy} ${visibility}
      )
      SELECT entity_slug, dimension,
             json_agg(json_build_object('value', value, 'source', source, 'confidence', confidence, 'fact_id', fact_id) ORDER BY fact_id) AS values
      FROM cur
      GROUP BY entity_slug, dimension
      HAVING count(DISTINCT value) >= 2 AND count(DISTINCT source) >= 2
      ORDER BY entity_slug COLLATE "C", dimension COLLATE "C"`;
    return rows.map((r) => ({ entity_slug: r.entity_slug, dimension: r.dimension, values: r.values }));
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/postgres-engine.ts#L4086

#### P9: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/salience.ts:106–116`

```ts
export async function getRecentSalience(exec: LegacyUnscopedRead, opts: SalienceOpts): Promise<SalienceResult[]> {
    const days = Math.max(0, opts.days ?? 14);
    const limit = clampSearchLimit(opts.limit, 20, 100);
    const slugPrefix = opts.slugPrefix;
    // Compute the boundary in JS so the SQL is identical across engines (eng review D5).
    const boundaryIso = new Date(Date.now() - days * 86400000).toISOString();
    // Escape LIKE meta for the optional prefix match.
    const prefixCondition = slugPrefix && opts.slugPrefixAlso?.length
      ? sqlFragment`AND p.slug LIKE ANY(${[slugPrefix, ...opts.slugPrefixAlso].map(prefix => prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%')}::text[])`
      : slugPrefix
      ? sqlFragment`AND p.slug LIKE ${slugPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'} ESCAPE '\\'`
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/salience.ts#L106

#### P10: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/code-edges.ts:74–84`

```ts
export async function clearCodeEdgesLeavingChunks(exec: SqlExecutor, chunkIds: number[]): Promise<void> {
    if (chunkIds.length === 0) return;
    (await exec.run(sqlFragment`DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY(${chunkIds}::int[])`)).rows;
  }

/**
 * #5439: `opts.chunkId` keys the read on chunk identity instead of the name.
 * Callers of a chunk: code_edges_chunk rows pointing at it plus
 * code_edges_symbol rows the resolver stamped with that resolved_chunk_id.
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/code-edges.ts#L74

#### P11: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/code-edges.ts:74–84`

```ts
export async function clearCodeEdgesLeavingChunks(exec: SqlExecutor, chunkIds: number[]): Promise<void> {
    if (chunkIds.length === 0) return;
    (await exec.run(sqlFragment`DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY(${chunkIds}::int[])`)).rows;
  }

/**
 * #5439: `opts.chunkId` keys the read on chunk identity instead of the name.
 * Callers of a chunk: code_edges_chunk rows pointing at it plus
 * code_edges_symbol rows the resolver stamped with that resolved_chunk_id.
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/code-edges.ts#L74

#### I: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/facts-recall.ts:179–183`

```ts
export async function listPoolUnbackedKeys(raw: EngineRawRead, scope: FactPoolScope, keys: readonly string[], limit: number): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.entity_slug = ANY(${[...keys]}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT ${limit}`);
  return raw<{ source_id: string; entity_slug: string }>(text, params);
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/facts-recall.ts#L179

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/facts-recall.ts:198–201`

```ts
/** The distinct (source_id, entity_slug) pairs with a fact in the authorized, filtered pool (the namesake check runs on these before any ranking). */
export async function listPoolEntityPairs(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, filters)} AND f.entity_slug IS NOT NULL ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C"`);
  return raw<{ source_id: string; entity_slug: string }>(text, params);
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/facts-recall.ts#L198

#### L: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/withdrawal-discovery.ts:62–68`

```ts
const CLAIM_KEYS_SQL = `WITH w AS (
      SELECT w.visibility,w.fact_hash,COALESCE(w.subject,'*') AS subject,gbrain_fact_normalize(COALESCE(w.claim,
        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint(f.fact)=w.fact_hash LIMIT 1),
        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v2(f.fact)=w.fact_hash LIMIT 1),
        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v1(f.fact)=w.fact_hash LIMIT 1))) AS norm
      FROM jsonb_to_recordset($2::text::jsonb) w(visibility text,fact_hash text,subject text,claim text)
    ) SELECT * FROM w`;
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/withdrawal-discovery.ts#L62

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/withdrawal-discovery.ts:77–81`

```ts
const CLAIM_MATCHES_SQL = `SELECT DISTINCT i.id,i.ambiguous
      FROM jsonb_to_recordset($1::text::jsonb) i(id integer,slug text,claim text,visibility text,ambiguous boolean)
      JOIN jsonb_to_recordset($2::text::jsonb) w(visibility text,fact_hash text,subject text)
        ON (i.visibility IS NULL OR i.visibility=w.visibility) AND (w.subject='*' OR w.subject=i.slug)
          AND w.fact_hash IN (gbrain_fact_fingerprint(i.claim),gbrain_fact_fingerprint_v2(i.claim),gbrain_fact_fingerprint_v1(i.claim))`;
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/withdrawal-discovery.ts#L77

`6b610c8bbfbecced41288cfb4eb5a545cde84deb` `src/core/engine-sql/withdrawal-discovery.ts:53–59`

```ts
const CLAIM_KEYS_SQL = `WITH w AS (
      SELECT w.visibility,w.fact_hash,COALESCE(w.subject,'*') AS subject,gbrain_fact_normalize(COALESCE(w.claim,
        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint(f.fact)=w.fact_hash LIMIT 1),
        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v1(f.fact)=w.fact_hash LIMIT 1))) AS norm
      FROM jsonb_to_recordset($2::text::jsonb) w(visibility text,fact_hash text,subject text,claim text)
    ) SELECT * FROM w`;
```

https://github.com/garrytan/gbrain/blob/6b610c8bbfbecced41288cfb4eb5a545cde84deb/src/core/engine-sql/withdrawal-discovery.ts#L53

#### M: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/withdrawal-discovery.ts:53–60`

```ts
const SAMPLE_SLUGS_SQL = `SELECT slug FROM pages WHERE source_id=$1 AND id=ANY($2::int[]) ORDER BY slug COLLATE "C" LIMIT 20`;

const SPLIT_FENCE_SLOTS_SQL = `SELECT m.page_id,p.slug,m.region,
        (s->>'open_start')::bigint::text AS open_start,sum((s->>'end')::bigint-(s->>'start')::bigint)::text AS bytes
      FROM page_body_manifest m JOIN pages p ON p.id=m.page_id CROSS JOIN LATERAL jsonb_array_elements(m.facts_slots) s
      WHERE p.source_id=$1 AND p.body_storage='segmented' AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.facts_slots<>'[]'::jsonb AND s ? 'open_start'
        AND ($2::text[] IS NULL OR p.slug=ANY($2::text[])) AND (m.page_id,m.region COLLATE "C",(s->>'open_start')::bigint)>($3::int,$4::text,$5::bigint)
      GROUP BY m.page_id,p.slug,m.region,(s->>'open_start')::bigint ORDER BY m.page_id,m.region COLLATE "C",(s->>'open_start')::bigint LIMIT $6`;
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/withdrawal-discovery.ts#L53

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/withdrawal-discovery.ts:99–99`

```ts
const TARGET_PAGES_SQL = `SELECT slug,id AS page_id,knowledge_revision AS revision FROM pages WHERE source_id=$1 AND id=ANY($2::int[])`;
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/withdrawal-discovery.ts#L99

#### H-ANN: HELD

`9bf4a4971d7dbb3de785ccae00849edf57972713` `src/core/engine-sql/facts-recall.ts:133–147`

```ts
export async function listNearestFacts(raw: EngineRawRead, transaction: EngineRawTransaction, q: NearestFactsQuery): Promise<PoolFactRow[]> {
  const v = q.vector;
  const cast = v.type === 'halfvec' ? '::halfvec' : '::vector';
  const dimsMatch = q.declared ? sqlFragment`` : sqlFragment` AND vector_dims(f.embedding) = ${v.dims}`;
  // The inner query orders by distance alone so the HNSW index (and its iterative scan) serves it; the outer sort breaks ties
  // inside the limit by fact id. Which rows tie at the cut stays approximate, as any ANN read is.
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)}, f.similarity FROM (
       SELECT ${trustedSql(FACT_POOL_COLUMNS)}, ${relevanceSimilarity(v)}, f.embedding <=> ${v.literal}${trustedSql(cast)} AS distance FROM facts f WHERE ${poolWhere(q.scope, q.filters)} AND f.embedding IS NOT NULL AND f.embedding_model = ${v.model}${dimsMatch}
        ORDER BY f.embedding <=> ${v.literal}${trustedSql(cast)} LIMIT ${q.limit}) f
       ORDER BY f.distance, f.id`);
  if (!q.hnswIterativeScan) return raw<PoolFactRow>(text, params);
  const mode = q.hnswIterativeScan;
  return transaction(async tx => {
    const iterative = mode !== 'off' && supportsHnswIterativeScan((await tx<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
    return withVectorSettings((s, vals) => tx(s, vals), iterative, q.limit, 20_000, () => tx<PoolFactRow>(text, params), undefined, mode);
```

https://github.com/garrytan/gbrain/blob/9bf4a4971d7dbb3de785ccae00849edf57972713/src/core/engine-sql/facts-recall.ts#L133

## RULE3: exact lost source, no invented assertions

- Authoritative migrated source: `origin/vorflux/part6-cutter-input@379043be4fced323a30c0ce7b61afa1e6fd3e94a`, `test/raw-sql-skip.test.ts`, Git blob `9ec14cfff05407dd82b38851de98b24302608817`, SHA-256 `014b3ba8cbf70bb3dc0e7f5231bdb5f6638ff2375d0dee7612f72c955af8a570`.
- Byte-identical alternative: `origin/vorflux/part6-stack-wip@7d916e72c869cf8d33184772095b307e2c1e6822`.
- Current old source is exactly blob `045d6da34f644753df5968e2ab86f89e896c5e69` at master, real owner,6.7 and6.8 stand-ins. The owner branch is not repaired.
- D35: original4e0f4976 deletes the obsolete no-raw proxy cleanup case; original real-engine connect-gate test:103–109 already tests the typed members and unchanged cleared result. Do not replace it with a new contract.
- E36: original37157a4f inserts `await readPlannerStatsState(pglite.engine);` before segmented evidence; retains `toBeGreaterThanOrEqual(2)`. Do not weaken counts.
- Full exact migrated source saved as `rule3-raw-sql-skip.owner-source.ts`; exact master-to-source unified diff saved as `rule3-raw-sql-skip.restore.patch` beside this report. JSON embeds both.

**Root cause:** Cutter input already contains migrated test bytes, but cut-plan assigns the entire test to9.4 while production deactivation goes6.7 (connect-gate member5.1h). Stand-ins and even real6.8 owner therefore retain old master test. The exact7.x restoration was stranded in a later file-unit, not absent source or intended new contract.

```diff
--- a/test/raw-sql-skip.test.ts
+++ b/test/raw-sql-skip.test.ts
@@ -1,9 +1,12 @@
 /**
- * An engine without raw SQL (the Rust engine, D18) has no persistence custody
- * tables and no query planner. The startup persistence reads and the planner
- * statistics upkeep answer "no rows" / "nothing to analyze" on it without one
- * `executeRaw` call, instead of refusing the command. PGLite reports `raw_sql`,
- * so each control below runs its SQL as before. Synthetic names only.
+ * An engine without raw SQL (the Rust engine, D18) has no query planner. The
+ * startup persistence reads and the planner statistics upkeep answer "no rows" /
+ * "nothing to analyze" on it without one `executeRaw` call, instead of refusing
+ * the command. The graduation connect row and the retired-marker cleanup read
+ * through typed members (engine-sql/connect-gate.ts; the Rust arm runs them in
+ * test/engine-parity/connect-gate.test.ts), and so does the segmented-gate writer
+ * evidence (engine-sql/writer-versions.ts; test/engine-parity/writer-versions.test.ts). PGLite reports `raw_sql`, so each
+ * control below runs its SQL as before. Synthetic names only.
  */
 import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
 import { PGLiteEngine } from '../src/core/pglite-engine.ts';
@@ -79,12 +82,8 @@
     expect(rust.calls()).toBe(0);
   });
 
-  test('retired managed-marker cleanup has nothing to clean', async () => {
-    const rust = counted(false);
-    expect(await cleanupRetiredManagedMarkers(rust.engine)).toEqual({ state: 'cleared', removed: [], pending: [] });
-    expect(rust.calls()).toBe(0);
-  });
-
+  // segmentedGateEvidence reads through the typed engine member readSegmentedGateEvidence now (the journal flip), so it
+  // sends no raw SQL on any engine; the zero-call assertion below pins that, and the control counts other raw reads.
   test('the segmented-gate writer evidence is empty', async () => {
     const rust = counted(false);
     expect(await segmentedGateEvidence(rust.engine, 7)).toEqual([]);
@@ -94,6 +93,7 @@
   test('control: PGLite runs the same reads through executeRaw', async () => {
     const pglite = counted(true);
     expect(await cleanupRetiredManagedMarkers(pglite.engine)).toEqual({ state: 'cleared', removed: [], pending: [] });
+    await readPlannerStatsState(pglite.engine);
     expect(Array.isArray(await segmentedGateEvidence(pglite.engine, 7))).toBe(true);
     expect(pglite.calls()).toBeGreaterThanOrEqual(2);
   });
```

Source permalink:
https://github.com/garrytan/gbrain/blob/379043be4fced323a30c0ce7b61afa1e6fd3e94a/test/raw-sql-skip.test.ts#L78-L99

## Evaluated hypotheses

- **DISCARDED — Real part6 owner repaired raw-sql-skip already:** 9bf4a497 has exactly the same old045d6da34f blob as master and both stand-ins.
- **DISCARDED — Exact migrated test source cannot be recovered without designing a new contract:** Cutter input379043be and stack-wip7d916e72 retain identical9ec14cfff0 migrated source; originals4e0f4976 and37157a4f explain exact deletion/insertion.
- **DISCARDED — I/L/M/H ANN deltas were accidentally invented by stand-in cutting:** Their complete implementation blobs equal verified real owner9bf4a497.
- **DISCARDED — All stand-in prerequisite inventory/goldens equal real owner:** Stand-in runtime2602 vs owner2227;375 extras. Stand-in classification golden631 vs owner2227.14 source/driver variants absent owner surface.
- **DISCARDED — P2-P10 owner-present golden mismatches prove new part7 SQL regressions:** All132 owner-present non-driver changed variants match hashes/lanes/parameter shapes/events, including full owner SQL where prior log was elided;14 extra variants are boundary exceptions.
- **DISCARDED — C missing JIT probe should be restored to production:** Master feb2bfec06 deliberately pipelines timeout first. Real owner retains old trace; current safety port must remain.
- **DISCARDED — N published-works addition is a part7 connector omission:** Real owner/stand-ins share six kinds; master a23587ce later adds seventh to common array. Production must retain master seventh kind.
- **ACCEPTED — Whole-file cutter assignment stranded migrated raw skip tests too late:** Cutter plan directly assigns test9.4 but deactivation6.7, despite migrated source present in cutter input.

## Scope and limitations

- No runtime claims; existing census execution evidence not rerun.
- gstack install check failed: /code/garrytan/gstack/scripts/install.sh missing (infrastructure8753). Read-only exemption; no workflow claimed.
- Restoration bytes are evidence/instructions, not authorization to edit held prerequisite goldens.
- Owner name is source ownership, not a contacted individual.
- No VMs or containers created by this task.
- No tests/production/goldens/fullgate were modified. No source execution or test results claimed. No owner/bot contacted or merged. No branch checkout/switch. Artifacts only.
- 0 VMs left.

https://github.com/garrytan/gbrain/tree/9bf4a4971d7dbb3de785ccae00849edf57972713
