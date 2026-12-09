# Part 7 SQL-pin census — accepted-ruling stable-head refresh

## Result
- The 43-path union (original 39 plus four Rule 1 suites) ran serially on all five stable Part 7 heads with Bun 1.4.5.
- 31 residual failures are all `HELD` prerequisite fixtures with verified real-owner provenance; `new bugs: 0`; no `DECISION` cases remain.
- All owned Rule 1 corrections pass where present. Original master `72d115ef232ad86ee825659ed41d651aaa8a0645` is explicitly reused, not rerun.

## Exact heads
| Ref | Exact SHA | Passing suites | Failing suites | ABSENT suites | Failing cases |
|---|---|---:|---:|---:|---:|
| `vorflux/part7-1-facts` | `646a83c1fc7c7a3e455a45c18d6054d5f7856ec9` | 26 | 5 | 12 | 31 |
| `vorflux/part7-2-facts` | `e5479c8596c34f39edb7561483c1639b29f29534` | 30 | 5 | 8 | 31 |
| `vorflux/part7-3-purge` | `7a89230e7b89159b152b646b53949da4824681f0` | 35 | 5 | 3 | 31 |
| `vorflux/part7-4-repair` | `1957a298e00bd988612982095afd90e8867ad5b0` | 32 | 5 | 6 | 31 |
| `vorflux/part7-5-repair` | `a0cc36747adedf18b1dcbd53c203316684a0835e` | 33 | 5 | 5 | 31 |

Counts in the matrix are `pass/fail/error`; `ABSENT` means that exact path does not exist at that ref, not a skipped test.

## Per-suite case-count matrix
| Suite | 7.1 | 7.2 | 7.3 | 7.4 | 7.5 |
|---|---:|---:|---:|---:|---:|
| `test/belief-purge-ledger-sql-pin.test.ts` | ABSENT | ABSENT | 6/0/0 | ABSENT | ABSENT |
| `test/chronicle-executor-sql-pin.test.ts` | 21/0/0 | 21/0/0 | 21/0/0 | 21/0/0 | 21/0/0 |
| `test/derivation-sweep-sql-pin.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/dream-cycle-sites-sql-pin.test.ts` | 35/0/0 | 35/0/0 | 35/0/0 | 35/0/0 | 35/0/0 |
| `test/engine-sql-caller-raw-sql-pins.test.ts` | 716/5/0 | 716/5/0 | 716/5/0 | 716/5/0 | 716/5/0 |
| `test/engine-sql-dynamic-pins-a.test.ts` | 19/0/0 | 19/0/0 | 19/0/0 | 19/0/0 | 20/0/0 |
| `test/engine-sql-dynamic-pins-b.test.ts` | 31/2/0 | 31/2/0 | 31/2/0 | 31/2/0 | 31/2/0 |
| `test/engine-sql-held-take-rows-golden.test.ts` | ABSENT | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/engine-sql-page-awaits-rederive-golden.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/engine-sql-sql-text.test.ts` | 4/11/0 | 4/11/0 | 4/11/0 | 4/11/0 | 4/11/0 |
| `test/extract-takes-sql-pin.test.ts` | ABSENT | 13/0/0 | 13/0/0 | 13/0/0 | 13/0/0 |
| `test/fact-purge-sites-sql-pin.test.ts` | ABSENT | ABSENT | 36/0/0 | ABSENT | ABSENT |
| `test/facts-conversation-sites-sql-pin.test.ts` | 41/0/0 | 40/0/0 | 40/0/0 | 40/0/0 | 39/0/0 |
| `test/facts-cycle-sites-sql-pin.test.ts` | 36/0/0 | 36/0/0 | 36/0/0 | 36/0/0 | 36/0/0 |
| `test/facts-entity-dated-sql-pin.test.ts` | ABSENT | 12/0/0 | 12/0/0 | 12/0/0 | 12/0/0 |
| `test/facts-purge-sites-sql-pin.test.ts` | ABSENT | ABSENT | 40/0/0 | ABSENT | ABSENT |
| `test/facts-repair-sites-sql-pin.test.ts` | ABSENT | ABSENT | ABSENT | 29/0/0 | 29/0/0 |
| `test/facts-rest-sites-sql-pin.test.ts` | 54/9/0 | 54/9/0 | 54/9/0 | 54/9/0 | 54/9/0 |
| `test/family-tail-sites-sql-pin.test.ts` | 44/0/0 | 44/0/0 | 44/0/0 | 44/0/0 | 44/0/0 |
| `test/handover-reads-sql-pin.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/large-page-sql-pin.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/list-reads-sql-pin.test.ts` | 3/0/0 | 3/0/0 | 3/0/0 | 3/0/0 | 3/0/0 |
| `test/page-visibility-sql-pin.test.ts` | 19/0/0 | 19/0/0 | 19/0/0 | 19/0/0 | 19/0/0 |
| `test/persistence-upkeep-sql-pin.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/projection-rebuild-sql-pin.test.ts` | 19/0/0 | 19/0/0 | 19/0/0 | 19/0/0 | 19/0/0 |
| `test/purge-plan-sql-pin.test.ts` | ABSENT | ABSENT | 4/0/0 | ABSENT | ABSENT |
| `test/raw-sql-skip.test.ts` | 7/0/0 | 7/0/0 | 7/0/0 | 7/0/0 | 7/0/0 |
| `test/refusal-swallow-sites-sql-pin.test.ts` | ABSENT | ABSENT | ABSENT | 6/0/0 | 6/0/0 |
| `test/relational-reads-sql-pin.test.ts` | 14/0/0 | 14/0/0 | 14/0/0 | 14/0/0 | 14/0/0 |
| `test/remote-read-statements-golden.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/rust-raw-sql-inventory.test.ts` | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 |
| `test/schema-detect-sql-pin.test.ts` | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/scripts/engine-raw-sql-ratchet.test.ts` | 23/0/0 | 23/0/0 | 23/0/0 | 23/0/0 | 23/0/0 |
| `test/scripts/engine-sql-ratchet.test.ts` | 7/0/0 | 7/0/0 | 7/0/0 | 7/0/0 | 7/0/0 |
| `test/segmented-purge-writes-sql-pin.test.ts` | ABSENT | ABSENT | 5/0/0 | ABSENT | ABSENT |
| `test/withdrawal-discovery-reads-sql-pin.test.ts` | 0/4/0 | 0/4/0 | 0/4/0 | 0/4/0 | 0/4/0 |
| `test/withdrawal-fence-sql-pin.test.ts` | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 |
| `test/withdrawal-pages-sql-pin.test.ts` | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 |
| `test/write-misc-sql-pin.test.ts` | 27/0/0 | 27/0/0 | 27/0/0 | 27/0/0 | 27/0/0 |
| `test/rule1-meta-sql-pin.test.ts` | 4/0/0 | 4/0/0 | 4/0/0 | 4/0/0 | 4/0/0 |
| `test/facts-recall-master-candidate-pin.test.ts` | 3/0/0 | 3/0/0 | 3/0/0 | 3/0/0 | 3/0/0 |
| `test/facts-publication-ruling-j-sql-pin.test.ts` | ABSENT | 1/0/0 | 1/0/0 | 1/0/0 | 1/0/0 |
| `test/facts-publication-ruling-k-sql-pin.test.ts` | ABSENT | ABSENT | ABSENT | ABSENT | 1/0/0 |

## Owned corrections verified
| Ruling / suite | Result |
|---|---|
| Rule 1 metadata — `rule1-meta-sql-pin` | 4/0/0 on all five cuts. |
| Rule 1 recall — `facts-recall-master-candidate-pin` | 3/0/0 on all five cuts. |
| J42 — `facts-publication-ruling-j-sql-pin` | 1/0/0 on 7.2–7.5; `ABSENT` on 7.1. |
| O43 — `purge-plan-sql-pin` | 4/0/0 only on 7.3; `ABSENT` on the other cuts. It audits statements 1/2/8 of the real 101-call plan, not an aggregate hash. |
| K44 — `facts-publication-ruling-k-sql-pin` | 1/0/0 only on 7.5; `ABSENT` elsewhere. |
| Rule 3 — `raw-sql-skip` | 7/0/0 on every cut. Exact source `9ec14cfff05407dd82b38851de98b24302608817`: D35 deleted; E36 retains `>=2` after `readPlannerStatsState`. |

## Residual HELD prerequisite fixtures
These 31 identities are not new Part 7 bugs and require no decision. Owner citations are from `rule2-owner-map.md` / `rule2-p1-boundary.md`; no prerequisite fixture, golden, or `BASE_SQL` helper was edited.

| Group | Cases | Residual fixture identities | Real owner source | Why HELD |
|---|---:|---|---|---|
| A1 / B2–B4 | 4 | listLinkPageMetadataForSlugs; readChronicleBackfillBatch (default, sources-since, source) | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `test/engine-sql-caller-raw-sql-pins.test.ts:4086–4091, 4124–4152` | Exact master-aligned production now passes independent Rule 1 pins; broad prerequisite fixture remains old. |
| C | 1 | listExpiringOriginPages/default | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/retention-purge.ts:101–108` | Prerequisite trace retains old JIT probe; current master retains bounded timeout without that probe. |
| N | 2 | listConnectorSources; locked listConnectorSources | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/repair-bookkeeping.ts:97–104` | Prerequisite six-kind fixture; master adds published-works as a seventh kind. |
| P1 | 1 | classification inventory | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `test/helpers/postgres-engine-sql-cases.ts:209–217` | HELD boundary: owner has 2227 keys; live 2602 includes 84 own and 291 other-part live members. No narrow safe refresh. |
| P2–P11 | 10 | pages, links, tags, timeline, sources, chunks, facts, salience, code-edges, driver facts | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `engine-sql/{pages:521–531, links:670–680, tags:14–24, timeline:182–192, sources:222–232, chunks:415–425, facts:605–615, salience:106–116, code-edges:74–84}` | Owner-present SQL/driver variants match; these are prerequisite semantics, not new Part 7 defects. |
| I | 4 | listPoolUnbackedKeys (2); listPoolEntityPairs (2) | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/facts-recall.ts:179–183` | C collation/pair ordering is real prerequisite behavior. |
| H-ANN | 5 | listNearestFacts (five ANN variants) | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/facts-recall.ts:133–147` | Distance/id ANN wrapper is held; independent Rule 1 nearest projection pin passes. |
| L | 2 | claim_keys; claim_matches | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/withdrawal-discovery.ts:62–68` | v2 fallback/match is prerequisite-owned. |
| M | 2 | split_fence_slots; target_pages and sample_slugs | `9bf4a4971d7dbb3de785ccae00849edf57972713` — `src/core/engine-sql/withdrawal-discovery.ts:53–60` | C cursor/sample ordering is prerequisite-owned. |

## Execution evidence and handoff
- Command per present suite: `bun --no-env-file test --timeout=60000 ./<suite>`; one Bun process per file; outer timeout 300 seconds.
- Script, suite input, raw result JSON, and all 181 per-suite logs are preserved at `/code/.plans/part7-preserved-evidence/rule-refresh-execution/`.
- Original unchanged master baseline is retained from the prior census artifact at exact `master72d115ef232ad86ee825659ed41d651aaa8a0645`.
- Protected test remained unchanged during the refresh.

## Not run
- Fresh master execution (the original exact-72 baseline was reused).
- Per-cut `typecheck` / `verify` (main-owned).
- Full PGLite/Postgres/PgBouncer/Rust-addon/managed-Rust/cargo/full-build gates; no overlap with the final-gate work.
- New fixes, golden edits, prerequisite `BASE_SQL` edits, PR/CI/bot/platform Test Report.

## Scope hygiene
- No production, golden, prerequisite helper, or source-suite edit was made by this census refresh. No PR, CI, bot contact, or platform submission occurred.
