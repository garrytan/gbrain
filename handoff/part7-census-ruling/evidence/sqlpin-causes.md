# Part7 SQL-pin causal classification supplement

## TL;DR — what we learned and what to do

All **44 distinct census failures are CUT-ONLY** against exact master: **0 INHERITED, 0 SANDBOX-ONLY, 0 unclassified**. This means the failing cut differs from master; it does not mean all44 were caused by an own-part7 commit or represent a production regression. For these44 identities, master has **17 passing cases** and **27 cases in ABSENT suites**. ABSENT is never inherited and is not an executed pass.

**Four narrow own-part7 expected-text refreshes qualify:** contested-proposal local/private-hidden/trust-floor (cases19–21) and covered sources (case41). The other **40 require DECISION**, with concrete options below. Many retain prerequisite-owned baseline changes, missing master query/projection ports, or deliberate SQL semantics. Do not regenerate them as a group.

We learned the two raw-skip failures are a **lost prerequisite test migration**, not inherited failures and not proven native-Rust startup regressions. We also isolated the purge101 digest to **one wrong capture boundary**: index8 typed six-bind chunk SQL versus retained master raw five-bind SQL. Do not migrate the caller merely to recreate the obsolete hash.

**Correction to older census prose:** first appearances are **40 in part7-1, 2 in part7-2, 1 in part7-3, 0 in part7-4, 1 in part7-5**. These are distinct case identities, not suite counts or repeated Bun summary lines. Earlier preliminary five-refresh advice is superseded: cron SQL matches master but its shared expected helper is prerequisite-owned, leaving **4 refresh suggestions /40 decisions**.

No production, test or pin changes were made. The shared checkout was not switched or used for builds/diagnostic execution. Part6/matcher11227 and the held fence test remain untouched. No PR/CI/bot contacts. The permitted isolated SQL-render scratch worktree was removed after preserving its script/results.

## Exact comparison points and method

| Ref | Immutable commit |
|---|---|
| exact master | `72d115ef232ad86ee825659ed41d651aaa8a0645` |
| part7-1 | `b545282377dbd48bb3f55aa33d365bc1ea3e485e` |
| part7-2 | `438c24fd680732dc4444c136e5b139c029f5c681` |
| part7-3 | `ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3` |
| part7-4 | `cd9b737d2b4168ede109d792b90f7771994f7c05` |
| part7-5 | `7341fb9c41123f391295732014e8da5c3593c4ee` |

The supplied census JSON is the execution authority; this report supersedes its unclassified labels and erroneous first-appearance prose. `immutableRefs` supplies SHAs; the census per-cut `refs[].sha` labels are not used as commit IDs. Duplicate failure-summary refs are deduplicated. Immutable full relevant source diffs and original-master caller expressions were reviewed, not inferred from test names. First cut is observation time; causal commit is separately traced. Master already invokes typed members for withdrawal discovery and covered sources, so their typed master implementation and original extraction-era raw caller were compared where applicable.

The combined JSON embeds normalized evidence for all44, full supporting diffs/excerpts from all four investigations, full selected census logs, original expected/received golden objects, every evaluated hypothesis and the independent exact-master contested rendering proof. Bun-elided SQL displays are flagged. Display whitespace normalization is not confused with raw/canonical text hash equality.

## One line per exact failing case

Every row is **CUT-ONLY**. `PASS` means the exact master suite executed with zero failures; `ABSENT` means that suite was missing. `REFRESH` means only a narrow own-part7 suggestion, not an applied edit. Causal links include the direct changing commit and relevant original-master/prerequisite provenance; full roles are retained per case in JSON. Decision references are implementation/baseline decisions, not unclassified causes.

| # | Exact suite / exact failing case | Classification | Master | First cut | Precise causal commits | Causal text / resolution |
|---|---|---|---|---|---|---|
| 1 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > listLinkPageMetadataForSlugs/default (src/core/link-reconciliation.ts:220 fileLinkOwnership scoped metadata (at 3c72fae727)) | CUT-ONLY | ABSENT | part7-1 `b5452823` | [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [3752997f](https://github.com/garrytan/gbrain/commit/3752997fb98acc4b6131d230d0af5d1d87cdae6d) | Master metadata port adds eight fields; typed correlated/C-order alias query is not master LATERAL SQL. **DECISION A** |
| 2 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/default (src/core/chronicle/backfill.ts:139 runChronicleBackfill (no scope, no since; the literals 5 and 500 spelled in), at 3ac6224f3b) | CUT-ONLY | ABSENT | part7-1 `b5452823` | [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Master rederive/quarantine/archive guards appended after predicates rather than master ordering. **DECISION B** |
| 3 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/sources-since (src/core/chronicle/backfill.ts:139 runChronicleBackfill (a source list and since), at 3ac6224f3b) | CUT-ONLY | ABSENT | part7-1 `b5452823` | [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Same guards; sources/since $4/$5 and cursor $6 retained, but exact layout differs. **DECISION B** |
| 4 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > readChronicleBackfillBatch/source (src/core/chronicle/backfill.ts:139 runChronicleBackfill (one source), at 3ac6224f3b) | CUT-ONLY | ABSENT | part7-1 `b5452823` | [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Same guards; source $4 and cursor $5 retained, but exact layout differs. **DECISION B** |
| 5 | `test/engine-sql-caller-raw-sql-pins.test.ts` — caller raw SQL moved into typed members keeps its Postgres text byte for byte > listExpiringOriginPages/default (src/core/repair/origin-carry.ts:196 expiringOrigins, at 85ad984039) | CUT-ONLY | ABSENT | part7-1 `b5452823` | [feb2bfec](https://github.com/garrytan/gbrain/commit/feb2bfec06b097712fa851d8f3efeff61b818eb7) | Stale prerequisite trace expects JIT probe that master bounded-timeout path intentionally omits. **DECISION C** |
| 6 | `test/engine-sql-dynamic-pins-b.test.ts` — repair-bookkeeping.ts rendered SQL > listConnectorSources matches the connector kinds with one bound array | CUT-ONLY | ABSENT | part7-1 `b5452823` | [a23587ce](https://github.com/garrytan/gbrain/commit/a23587ceb2515559a2753951519dcda529d56478), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7) | Canonical published-works seventh kind absent from prerequisite six-kind bound-array pin. **DECISION N** |
| 7 | `test/engine-sql-dynamic-pins-b.test.ts` — repair-bookkeeping.ts rendered SQL > listConnectorSources with a lock takes the lock statement first and binds the kinds in both | CUT-ONLY | ABSENT | part7-1 `b5452823` | [a23587ce](https://github.com/garrytan/gbrain/commit/a23587ceb2515559a2753951519dcda529d56478), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7) | Same seventh-kind addition in both lock and read arrays; order/lane unchanged. **DECISION N** |
| 8 | `test/engine-sql-sql-text.test.ts` — EO8 classification > every PostgresEngine prototype member is classified exactly once | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [a5556758](https://github.com/garrytan/gbrain/commit/a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe) | Prerequisite expands classification631→2602 (+1971,78 reassigned); later cuts grow inventory. **DECISION P1** |
| 9 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > pages: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Prerequisite C ordering/keysets and snapshot fingerprint whitespace change; not original master SQL. **DECISION P2** |
| 10 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > links: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Prerequisite C/BFS ties, deterministic aggregates, path wrapper and snapshot/fingerprint changes. **DECISION P3** |
| 11 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > tags: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | DISTINCT tag and ORDER BY tag gain COLLATE C. **DECISION P4** |
| 12 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > timeline: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Session-zone timestamp/current_date expressions become explicit UTC. **DECISION P5** |
| 13 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > sources: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Coverage expands; C ordering, JSON and parameter protocols also differ. **DECISION P6** |
| 14 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > chunks: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | C source tie ordering plus snapshot/fingerprint changes. **DECISION P7** |
| 15 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > facts: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | C ordering and ANN inner/outer distance,id tie shape differ. **DECISION P8** |
| 16 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > salience: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | C-ordered aggregates and tie ordering differ. **DECISION P9** |
| 17 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > code-edges: every method completes and its SQL text matches master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Three added code-edge SQL texts equal master; prerequisite golden and changed exec.run route block automatic refresh. **DECISION P10** |
| 18 | `test/engine-sql-sql-text.test.ts` — EO8 SQL-text goldens (fake sql, flag off) > driver facts (tagged vs unsafe, param count, unsafe options) match master | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | 41 added source/code-edge driver variants; audit exec.run/raw gauge and explicit simple:false; no old driver entry changes. **DECISION P11** |
| 19 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (local) <- src/core/facts/contested-claims.ts:36 withDecideContested | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7) | Master quarantine renderer +26 chars; original master query equals typed bytes (local). **REFRESH** |
| 20 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, private hidden) <- src/core/facts/contested-claims.ts:36 withDecideContested | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7) | Same quarantine change; original master equals typed 52104-char private-hidden query. **REFRESH** |
| 21 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, trust floor) <- src/core/facts/contested-claims.ts:36 withDecideContested | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7) | Same quarantine change; original master equals typed bytes (remote trust floor). **REFRESH** |
| 22 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (one source) <- src/core/search/fact-relevance.ts:277 readSlotRows | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [80f189d6](https://github.com/garrytan/gbrain/commit/80f189d60b243efc5e4643a27d82563069c7c28a), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Quarantine text triggers failure; master MATERIALIZED/source-bounded shape missing and value column order differs. **DECISION F** |
| 23 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:277 readSlotRows | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [80f189d6](https://github.com/garrytan/gbrain/commit/80f189d60b243efc5e4643a27d82563069c7c28a), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Quarantine +13 plus stale +9 value projection digest; master MATERIALIZED/source-bounded shape missing. **DECISION F** |
| 24 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (one source) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Quarantine immediate trigger; prerequisite C DISTINCT/order differs master default collation. **DECISION I** |
| 25 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Same C/default-collation gap with remote/trust source scope. **DECISION I** |
| 26 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (one source) <- src/core/search/fact-relevance.ts:324 laterRetractions | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Quarantine trigger; missing master MATERIALIZED candidate/source filtering and f.value. **DECISION G** |
| 27 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:324 laterRetractions | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef) | Same missing candidate/source/value port in remote variant. **DECISION G** |
| 28 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (no filters) <- src/core/search/fact-relevance.ts:355 poolEntityPairs | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Quarantine trigger; prerequisite C on pair DISTINCT/order differs master default collation. **DECISION I** |
| 29 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (remote, trust floor, every filter) <- src/core/search/fact-relevance.ts:355 poolEntityPairs | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Same pair C/default-collation gap under all filters. **DECISION I** |
| 30 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column without declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99) | Quarantine trigger; prerequisite ANN wrapper/ties/binds and missing value differ master. **DECISION H** |
| 31 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column with declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99) | Same ANN/projection gap, declared dimensions. **DECISION H** |
| 32 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (halfvec column) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99) | Same ANN/projection gap, halfvec. **DECISION H** |
| 33 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan strict_order: version read, settings read, settings set, select, settings reset) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99) | Same ANN/projection gap, HNSW strict_order statement envelope. **DECISION H** |
| 34 | `test/facts-rest-sites-sql-pin.test.ts` — caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan off: only ef_search is set) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header | CUT-ONLY | ABSENT | part7-1 `b5452823` | [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99) | Same ANN/projection gap, HNSW off envelope. **DECISION H** |
| 35 | `test/raw-sql-skip.test.ts` — startup persistence reads on an engine without raw SQL > retired managed-marker cleanup has nothing to clean | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [4e0f4976](https://github.com/garrytan/gbrain/commit/4e0f4976c4127a1fff7fca97ba8735363427c22e) | Lost prerequisite test migration: PGLite-kind no-raw proxy reaches refused executeRaw after typed table probe. **DECISION D** |
| 36 | `test/raw-sql-skip.test.ts` — startup persistence reads on an engine without raw SQL > control: PGLite runs the same reads through executeRaw | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [4e0f4976](https://github.com/garrytan/gbrain/commit/4e0f4976c4127a1fff7fca97ba8735363427c22e) | Target-bound typed reads bypass proxy raw spy; count1 not>=2, not missing DB reads. **DECISION E** |
| 37 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — claim_keys sends the old keying statement | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Prerequisite inserts fingerprint_v2 fallback between current and v1. **DECISION L** |
| 38 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — claim_matches sends the old fingerprint match statement | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Prerequisite adds fingerprint_v2 to match IN list. **DECISION L** |
| 39 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — split_fence_slots sends the old split fence statement | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Prerequisite C collation added to split-fence region cursor and order. **DECISION M** |
| 40 | `test/withdrawal-discovery-reads-sql-pin.test.ts` — target_pages and sample_slugs send the old page reads | CUT-ONLY | PASS | part7-1 `b5452823` | [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | target_pages unchanged; sample_slugs adds C order. **DECISION M** |
| 41 | `test/extract-takes-sql-pin.test.ts` — the takes re-extract sends the hand-written Postgres statements > listCoveredSources (coveredSources) | CUT-ONLY | ABSENT | part7-2 `438c24fd` | [73c7d901](https://github.com/garrytan/gbrain/commit/73c7d9012815ac9e38317418d658917f2fde89ca), [a9c0908f](https://github.com/garrytan/gbrain/commit/a9c0908f74bc0290ca7cd7f01944bce6f4dd512a) | Own pin falsely expects C order; unchanged master/typed member uses ORDER BY 1, same JSON bind. **REFRESH** |
| 42 | `test/facts-conversation-sites-sql-pin.test.ts` — conversation publication and relink members send the statements their callers sent before the move > listClearedRelinkedFacts | CUT-ONLY | ABSENT | part7-2 `438c24fd` | [d73fd8f7](https://github.com/garrytan/gbrain/commit/d73fd8f7d8571f602413ed9e76783c0d94a19833), [36fdbb02](https://github.com/garrytan/gbrain/commit/36fdbb028fb6772a4dec8ebb2224c136007f6cd6), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Master safety port changes neutral no-query template; actual master always supplies candidate facts. **DECISION J** |
| 43 | `test/purge-plan-sql-pin.test.ts` — the plan, dry run and request finders send the same 101 statements as before (99 plus the learning_items probe), in order, on the same lanes | CUT-ONLY | ABSENT | part7-3 `ae7abbd3` | [4ed12f9f](https://github.com/garrytan/gbrain/commit/4ed12f9f39e116b2d74f5f5b4e345f83c592d5b3), [ddf550db](https://github.com/garrytan/gbrain/commit/ddf550db0450081291da8449116d9c1554508e8d), [73c7d901](https://github.com/garrytan/gbrain/commit/73c7d9012815ac9e38317418d658917f2fde89ca), [d029699d](https://github.com/garrytan/gbrain/commit/d029699d29b762b64fe0ce1ad4f8a083fc8855e3), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Own pin copied six-bind typed chunk capture; current/master raw chunk uses five binds; index8 alone explains digest. **DECISION O** |
| 44 | `test/facts-conversation-sites-sql-pin.test.ts` — conversation publication and relink members send the statements their callers sent before the move > countConversationPagesToExtract | CUT-ONLY | ABSENT | part7-5 `7341fb9c` | [fc68ddd0](https://github.com/garrytan/gbrain/commit/fc68ddd0d298b1bdd3de145e49ca3d38232d0f25), [f5f1c108](https://github.com/garrytan/gbrain/commit/f5f1c10885d3745e68b51d19cac193b0f3ea43c1), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e) | Master cron exclusion restored with $6/$7 defaults false,[]; stale expected BASE_SQL is prerequisite-owned. **DECISION K** |

## The four narrow refresh suggestions

### Cases19–21: contested proposal pairs — own pin83e018; master quarantine renderer427f5b25, applied5663bae4

Typed `src/core/engine-sql/facts-trust.ts:682–702` matches original master `src/core/facts/contested-claims.ts:27–48`: same headers, tails, active/world predicates, readable/read-policy clauses, policy-specific source/trust/private filters and id bind. Shared renderers were verified identical. An isolated fake-driver render evaluated the original-master query expression and compared exact typed bytes for all three policy variants; no database was used.

The facts quarantine fragment changes from `NOT EXISTS (... AND (COALESCE(elig_qp.frontmatter, '{}'::jsonb) ? quarantine_key))` to `(alias.source_markdown_slug IS NULL OR NOT EXISTS (... AND (elig_qp.frontmatter ? quarantine_key)))`. The source literal supplies the real key; this description abbreviates only that constant. Net +13 characters per occurrence, twice for contested n/o (+26). Keep every private/trust/RLS/read-policy clause. Only update the own expected SQL/digest, never production filtering.

| Variant | Exact new length | Exact SHA-256 of rendered SQL | Master equals typed |
|---|---:|---|---|
| local | 3046 | `c606ece14f290a118d0ffebc58e9a28468a21f3b52652226280f06d1230dd646` | true |
| remote, private hidden | 52104 | `661300b8c77813560491b2e3b1d0006d3e553de0492fa128dd254a5132f6e54e` | true |
| remote, trust floor | 4150 | `dd432e5145586f363aac3d1b31a9deec24fd1adacd73fdd6069e49ae962f54ce` | true |

The private-hidden old length52078 becomes **52104**, SHA-256 **`661300b8c77813560491b2e3b1d0006d3e553de0492fa128dd254a5132f6e54e`**. This is not permission to repin the other13 pool/nearest/cue assertions in the same file.

https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/contested-claims.ts#L27

### Case41: covered sources — own pin73c7d901 is incorrect

Change only expected `ORDER BY s.id COLLATE "C"` to **`ORDER BY 1`**. The entire `src/core/engine-sql/belief.ts` blob is equal on exact master/cut; its extraction-era original raw caller also used `ORDER BY 1`. Preserve the bound JSON string exactly: `params = ['["coverage"]']`. JSON quoting does not cause this failure. Do not change production collation to match the incorrect own test.

https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/engine-sql/belief.ts#L51

## Why other cases are not automatic stale-pin refreshes

### Caller/master preservation: cases1–7

- **Metadata1:**5663bae4 carries master3752997f attendance fields: `page_aliases`, `email`, `emails`, `subtype`, `legacy_type`, `category`, `source_type`, `tags`. Master `link-reconciliation.ts:43–50,283–287` uses `LEFT JOIN LATERAL` and unordered `jsonb_agg(alias_norm)`; typed `cli-reads-import.ts:200–213` uses correlated scalar aggregation ordered C, different column order and C page order. Enhancement intent is retained, exact SQL is not.
- **Chronicle2–4:**5663bae4 ports masterf7922a38 rederive/quarantine/archive guards. Original master `chronicle/backfill.ts:118–123,145–153` puts guards before type/pattern/scope/cursor conditions; typed `chronicle-reads.ts` appends them. Default cursor$4, sources/since/cursor$4/$5/$6, source/cursor$4/$5, attempt cap5 and limit500 remain. Keep safety guards; text order/layout is not master identical.
- **Origin5:**masterfeb2bfec puts timeout handling before `needsJitOff`, intentionally avoiding `SELECT current_setting('jit') AS jit`. Master/cut `executeRaw` bodies are byte-identical and origin-carry caller blob is `7e8b8dd652f5bf66eb7e71d9efc5be2a309e51af`. The SQL and `{timeoutMs:120000,jitOff:true,prepare:false}` match. Only the leading expected JIT probe is stale, but prerequisitee3 owns it.
- **Connectors6–7:**mastera23587ce adds valid seventh kind `published-works`;5663bae4 brings that canonical list into cuts. The two prerequisitee3 pins still hard-code six. One extra array member changes the unlocked query; it changes both lock/read arrays in the locked variant. SQL, order and lane match those pins. Original master caller is **`src/core/persistence/connector-checkpoint-migration.ts:43,109`**, not item-holds: master renders inline `IN (CONNECTOR_KINDS_SQL)`, typed renders `ANY($1::text[])`. Intended membership matches but bytes/protocol and baseline ownership do not qualify.

### Facts pool/recall: cases22–34

All16 rest-site assertions first break on master427f5b25 quarantine rendering applied by5663bae4. That identifies the immediate failure, not complete master parity. For the remaining13:

- **Slots22–23:**masterf7922a38 `fact-relevance.ts:397–442` has `WITH cand AS MATERIALIZED`, authorized-source/scoped-slot filtering and uniqSources/uniqSlugs/uniqDims extra binds. Typed retains older direct scan. Masterf3589f3e projects `f.value` before `f.value_hash`; own80f189d6 adds it after hash. Remote stale length27166→27188 is +13 quarantine +9 `, f.value`.80f189d6 is an ancestor of all five exact cuts, not a later-only cause.
- **Cues26–27:**master `fact-relevance.ts:732…` has MATERIALIZED candidate/source filtering, uniq arrays and `f.value`; typed omits these. Port masterf7922a38/f3589f3e before pinning.
- **Nearest30–34:**master is a single SELECT with distance order, `f.value` and reused vector/model/dimension slots. Prerequisitee3 uses inner ANN LIMIT plus outer distance,id tie-break, duplicates/renumbers binds and omits value. These can change projection, tie outcomes and query planning; not privacy-text-only staleness.
- **Pool keys24–25,28–29:**prerequisitee3 adds four `COLLATE "C"` uses per query in DISTINCT and ORDER BY. Original master uses default collation; non-ASCII order and LIMIT-selected rows can change.

### Relink42 and cron44

- **Relink42:**d73fd8f7 ports master36fdbb02 candidates plus active scope `{kind:none|all|windows; replace; live}`. The obsolete fixture passes no query, yielding neutral `TRUE AND`, `CASE WHEN FALSE…` and formatting changes. Actual master always sends nonempty candidates and `ANY($3::text[])`; no matching master whole-page no-query call exists. The actual typed candidate template retains master all/none/windows semantics. Keep safety, redesign own fixture with realistic candidates and active-window cases; shared BASE_SQL is prerequisite-owned.
- **Cron44:**fc68ddd0 ports masterf5f1c108 plannedAdmissions filter `cronExcludedPageSql(p,$6,$7)` with defaults `false, []`. Full noise-scrubber-config blob is identical; typed SQL/binds match master. However the expected BASE_SQL helper originatede3, even though own83e018 added the test case. It therefore requires an explicit own-case expectation or separately authorized prerequisite-helper correction, not automatic shared-helper repinning.

### Raw-skip35–36: root cause beyond the exception

Exact master executes the unchanged suite **8pass/0fail**; cuts execute6pass/2fail. Prerequisite **e3ece1a2**, carrying original **4e0f4976**, removes `lacksRawSql` cleanup early-return and replaces raw table/deactivation reads with typed members. Its old proxy still reports `kind:pglite`, drops only `raw_sql`, and binds non-raw methods to the underlying PGLite target. Thus typed `hasPersistenceTable` succeeds, then `readPersistenceBrain(proxy)` follows its PGLite branch into refused `executeRaw`.

Observed error: **`OperationError` / `engine_capability_missing`**, detail **`member=executeRaw capability=raw_sql outcome=none written=nothing`**, stack **`managed-mode.ts:97 → deactivation.ts:345 → raw-sql-skip.test.ts:84`**. The control sees1 instead of>=2 because target-bound typed reads bypass the proxy raw spy, not because required database reads were dropped.

Tracing further proves the migration mismatch: original4e0f4976 **also removed the obsolete cleanup test**, but stand-ine3 retained the old master test blob while carrying the production change. Test blob `045d6da34f644753df5968e2ab86f89e896c5e69` is equal on master/all cuts. Real Rust serves typed writer state, persistence tables and retired-deactivation reads, so these proxy failures do not prove native Rust startup is broken. Migrate fixtures/assertions, do not blanket restore no-raw skips or simply lower the count. Both are CUT-ONLY relative to passing master, never INHERITED or blamed on83e018.

### Withdrawal37–40

Master suite passes4/0; all cuts fail0/4. Caller and test blobs are unchanged master/cuts; master caller already invokes `readWithdrawalDiscovery`. Prerequisitee3 is the exact changing commit:

| Case | Actual SQL delta versus exact master member |
|---|---|
|37 claim_keys|`COALESCE` adds a `gbrain_fact_fingerprint_v2` lookup between current and v1; retained-v2 fallback precedence is behavior, not formatting.|
|38 claim_matches|fingerprint IN adds v2 alongside current/v1.|
|39 split_fence_slots|`m.region COLLATE "C"` in both cursor tuple and ORDER BY; non-ASCII pagination can differ.|
|40 target_pages + sample_slugs|target_pages stays equal; sample `ORDER BY slug` becomes `ORDER BY slug COLLATE "C" LIMIT 20`.|

Existing pin origina9c0908f is not own-part7; exact master lacks v2/C changes. Decide compatibility/ordering explicitly before authorizing prerequisite baseline changes.

### Purge43: exact101-statement digest isolation

Only cut3 contains this failing suite; master and cuts1,2,4,5 are ABSENT. Own pin **4ed12f9f** copies unchanged capture **ddf550db**, but not its chunk-caller migration. Cut/master `facts/withdrawal-discovery.ts:153…` still emits the raw chunk query. Static reconstruction, without repository imports or database execution, reproduces both digests:

| Sequence | Statements | SHA-256 |
|---|---:|---|
|Current cut3 / pin-introduction behavior|101|`04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38`|
|Replace ONLY zero-based index8 with capture-era typed chunk statement|101|`cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc` — exact expected pin|

All100 other statements, order and lanes remain equal. Current/master raw chunk binds are **`["src-a", "[]", 0, 128, []]`** with source$1,keyJSON$2,after$3,limit$4,subjects$5 reused. Capture-era typed chunk binds are **`["src-a",0,[],[],"[]",128]`** with source$1,after$2,subjects$3/$4,keyJSON$5,limit$6, plus FROM/indentation differences. This proves the wrong capture boundary; learning_items/probe count, order, JSON escaping and later safety changes do not explain this red.

Still **DECISION**, not strict automatic refresh: the full typed sequence differs from original master at index1 `planFactPurgeIds` repeated subject$4/$5, explicit casts and newline; index2 takes indentation; prerequisite v2 at index3 and C at index7. Activation73c7d901/memberd029699d ande3 provenance are included in JSON. Keep master raw chunk read; either restore exact master protocol first and separately decide v2/C, or explicitly authorize all deltas plus corrected own hash after parity. Prefer an audited per-statement baseline over another opaque wrong-boundary hash.

### EO8 goldens8–18

Exact master15/0, every cut4/11. Prerequisite **e3ece1a2** causes all domain SQL/coverage deltas; **a5556758** adds48 classification members. The eight changed behavior domains are not original-master SQL. The code-edge SQL addition is master-identical but its golden is prerequisite-owned and route changed. All ten SQL/driver capture objects are identical across five cuts; classification alone grows **2602/2625/2625/2626/2630**.

Classification grows631→2602: **+1971 members,78 reassigned,no removals**;e3 adds1923 present members anda555 adds48. Nine domain golden objects contain **74 changed method keys /146 variants** (coverage additions included); driver adds41 variants with no changed old entry. Normalizer, fragment, executor and dialect are unchanged. Original raw `runUnsafe` already defaults `prepare:true`: do not misreport it as unprepared; audit raw gauge routing and explicit `simple:false` separately.

Below is the complete per-member/variant textual causal index. Full old/new objects and hashes, immutable source excerpts and full relevant diffs are embedded in JSON; elided Bun display strings are never used to assert raw byte equality.

| Case/domain | Member / variant | Exact causal delta (all prerequisitee3 unless classification noted) |
|---|---|---|
| 9/pages | `countStaleFrontmatterKeyPages` / default | GROUP BY source_id ORDER BY source_id gains COLLATE "C". |
| 9/pages | `createVersion` / default | Canonical readPageSnapshot changes: source tie-break, tags and ledger aggregates gain C collation; fingerprint [[:space:]]+ becomes FACT_SPACE_CLASS+. |
| 9/pages | `findByTitleFuzzy` / default | ORDER BY sim DESC, slug ASC -> slug COLLATE "C" ASC, affects locale tie winner. |
| 9/pages | `findByTitleFuzzy` / lowSimilarity | ORDER BY sim DESC, slug ASC -> slug COLLATE "C" ASC, affects locale tie winner. |
| 9/pages | `findByTitleFuzzy` / sourceId | ORDER BY sim DESC, slug ASC -> slug COLLATE "C" ASC, affects locale tie winner. |
| 9/pages | `getPage` / default | readPageSnapshot SQL: source ordering, tags/withdrawal/purge aggregates gain C; locale whitespace fold replaced by explicit FACT_SPACE_CLASS. |
| 9/pages | `getPage` / includeDeleted | readPageSnapshot SQL: source ordering, tags/withdrawal/purge aggregates gain C; locale whitespace fold replaced by explicit FACT_SPACE_CLASS. |
| 9/pages | `getPage` / sourceId | readPageSnapshot SQL: source ordering, tags/withdrawal/purge aggregates gain C; locale whitespace fold replaced by explicit FACT_SPACE_CLASS. |
| 9/pages | `getPage` / sourceIds | readPageSnapshot SQL: source ordering, tags/withdrawal/purge aggregates gain C; locale whitespace fold replaced by explicit FACT_SPACE_CLASS. |
| 9/pages | `listAllPageRefs` / default | ORDER BY source_id, slug gains C collation on both. |
| 9/pages | `listPages` / default | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / effective_after | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / effective_before | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / excludePrivate | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / includeDeleted | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / slugPrefix | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / sort | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / sourceId | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / sourceIds | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / tag | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / type | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / updatedAfterKeyset | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPages` / updated_after | PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. |
| 9/pages | `listPrefixSampledPages` / default | row_number tie order pp.slug ASC -> pp.slug COLLATE "C" ASC, pp.source_id COLLATE "C" ASC; final prefix gains C. |
| 9/pages | `listPrefixSampledPages` / sourceIds | row_number tie order pp.slug ASC -> pp.slug COLLATE "C" ASC, pp.source_id COLLATE "C" ASC; final prefix gains C. |
| 9/pages | `purgeDeletedPages` / dryRun | dryRun final ORDER BY deleted_at ASC, slug ASC -> slug COLLATE "C" ASC; embedded hold SQL source compared, hold predicate functions unchanged. |
| 9/pages | `putPage` / expectedRevision | expectedRevision canonical snapshot changes (C aggregate/source order + explicit fingerprint whitespace). |
| 9/pages | `readPageSnapshot` / default | Canonical snapshot source/tag/ledger C order + explicit whitespace fingerprint class. |
| 9/pages | `readPageSnapshot` / sourceId | Canonical snapshot source/tag/ledger C order + explicit whitespace fingerprint class. |
| 9/pages | `readPageSnapshotsBatch` / default | Batch snapshot tags, source-wide and page ledger aggregate ordering gains C; both fingerprint regexp classes become explicit FACT_SPACE_CLASS. |
| 9/pages | `resolveSlugs` / excludePrivate | Fuzzy fallback ORDER BY sim DESC -> sim DESC, slug COLLATE "C", source_id COLLATE "C". Exact probe unchanged. |
| 9/pages | `resolveSlugs` / fuzzy | Fuzzy fallback ORDER BY sim DESC -> sim DESC, slug COLLATE "C", source_id COLLATE "C". Exact probe unchanged. |
| 9/pages | `resolveSlugs` / sourceId | Fuzzy fallback ORDER BY sim DESC -> sim DESC, slug COLLATE "C", source_id COLLATE "C". Exact probe unchanged. |
| 9/pages | `resolveSlugs` / sourceIds | Fuzzy fallback ORDER BY sim DESC -> sim DESC, slug COLLATE "C", source_id COLLATE "C". Exact probe unchanged. |
| 9/pages | `restorePage` / default | assertRevivalUnclaimed raw query -> listRevivalPages with ORDER BY source_id COLLATE "C". |
| 9/pages | `restorePage` / sourceId | assertRevivalUnclaimed raw query -> listRevivalPages with ORDER BY source_id COLLATE "C". |
| 9/pages | `updateSlug` / moved | Initial canonical snapshot gains C aggregate/source order + explicit fingerprint class. |
| 9/pages | `updateSlug` / noop | Initial canonical snapshot gains C aggregate/source order + explicit fingerprint class. |
| 10/links | `findOrphanPages` / default | ORDER BY p.slug -> p.slug COLLATE "C"; existing full source filters preserved. |
| 10/links | `findOrphanPages` / inbound | ORDER BY p.slug -> p.slug COLLATE "C"; existing full source filters preserved. |
| 10/links | `findOrphanPages` / sourceId | ORDER BY p.slug -> p.slug COLLATE "C"; existing full source filters preserved. |
| 10/links | `findOrphanPages` / sourceIds+excludePrivate | ORDER BY p.slug -> p.slug COLLATE "C"; existing full source filters preserved. |
| 10/links | `listLinkSources` / default | ORDER BY count DESC, l.link_source ASC NULLS LAST -> link_source COLLATE "C". |
| 10/links | `listLinkSources` / sourceId | ORDER BY count DESC, l.link_source ASC NULLS LAST -> link_source COLLATE "C". |
| 10/links | `listLinkSources` / sourceIds | ORDER BY count DESC, l.link_source ASC NULLS LAST -> link_source COLLATE "C". |
| 10/links | `replaceDerivedLinks` / default | Priming getConfigKeys ORDER BY key gains C; revision canonical snapshot gains C + explicit fingerprint whitespace. |
| 10/links | `replaceDerivedLinksBatch` / default | Priming getConfigKeys gains C; batch snapshot gains C aggregate order + explicit fingerprint whitespace. |
| 10/links | `traverseGraph` / default | BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. |
| 10/links | `traverseGraph` / excludePrivate | BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. |
| 10/links | `traverseGraph` / frontierCap | BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. |
| 10/links | `traverseGraph` / sourceId | BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. |
| 10/links | `traverseGraph` / sourceIds | BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. |
| 10/links | `traversePaths` / default | Delegates detailed traversal: BFS C order; outer SELECT * wrapper, l.id AS link_id projection, C order for from/to slugs/sources + link_type/link_id ties. |
| 10/links | `traversePathsDetailed` / both | BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. |
| 10/links | `traversePathsDetailed` / both+sourceIds+excludePrivate | BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. |
| 10/links | `traversePathsDetailed` / default | BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. |
| 10/links | `traversePathsDetailed` / in | BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. |
| 10/links | `traversePathsDetailed` / out+sourceId+linkType | BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. |
| 11/tags | `getTags` / default | SELECT DISTINCT tag -> tag COLLATE "C" AS tag; ORDER BY tag -> tag COLLATE "C". |
| 11/tags | `getTags` / excludePrivate+liveOnly | SELECT DISTINCT tag -> tag COLLATE "C" AS tag; ORDER BY tag -> tag COLLATE "C". |
| 11/tags | `getTags` / sourceIds | SELECT DISTINCT tag -> tag COLLATE "C" AS tag; ORDER BY tag -> tag COLLATE "C". |
| 12/timeline | `getLastSeen` / asof+sourceId | Implicit session-zone te.date::timestamptz -> te.date::timestamp AT TIME ZONE UTC; no-asof current_date -> (now() AT TIME ZONE UTC)::date. |
| 12/timeline | `getLastSeen` / default | Implicit session-zone te.date::timestamptz -> te.date::timestamp AT TIME ZONE UTC; no-asof current_date -> (now() AT TIME ZONE UTC)::date. |
| 12/timeline | `getOnThisDay` / date+sourceIds | effective_date::text -> finite UTC CASE/regexp text; default current_date -> UTC today in month/day/year comparisons. |
| 12/timeline | `getOnThisDay` / default | effective_date::text -> finite UTC CASE/regexp text; default current_date -> UTC today in month/day/year comparisons. |
| 12/timeline | `getSince` / default | effective_date projection becomes finite UTC CASE/regexp; implicit date midnight ordering becomes UTC midnight. |
| 12/timeline | `getSince` / kind+sourceId | effective_date projection becomes finite UTC CASE/regexp; implicit date midnight ordering becomes UTC midnight. |
| 12/timeline | `getTimelineForDate` / default | effective_date projection becomes finite UTC CASE/regexp; fallback ordering becomes UTC midnight. |
| 12/timeline | `getTimelineForDate` / excludePrivate | effective_date projection becomes finite UTC CASE/regexp; fallback ordering becomes UTC midnight. |
| 12/timeline | `getTimelineForDate` / sourceIds+excludePrivate | effective_date projection becomes finite UTC CASE/regexp; fallback ordering becomes UTC midnight. |
| 12/timeline | `getTimelineForDate` / week+sourceId | effective_date projection becomes finite UTC CASE/regexp; fallback ordering becomes UTC midnight. |
| 13/sources | `advanceSourceCommit` / clearNewest | Exact raw SQL for both branches; normalizer renumbers $3/$2 by occurrence, so golden displays newest_content_at=$2 WHERE id=$3; no SQL change; addition to coverage. |
| 13/sources | `advanceSourceCommit` / default | Exact raw SQL for both branches; normalizer renumbers $3/$2 by occurrence, so golden displays newest_content_at=$2 WHERE id=$3; no SQL change; addition to coverage. |
| 13/sources | `advanceSourceCommit` / newest | Exact raw SQL for both branches; normalizer renumbers $3/$2 by occurrence, so golden displays newest_content_at=$2 WHERE id=$3; no SQL change; addition to coverage. |
| 13/sources | `advanceSourcePurgeEpoch` / default | Exact master raw SQL; added fixture. |
| 13/sources | `advanceSyncCheckpoint` / default | Not byte-identical: raw repeated $1..$7 statement becomes composed fragment with 12 bound values, adds explicit ::text casts and spaces; default fake captures update plus pinned-mode read after zero changed rows. |
| 13/sources | `countRepoBoundSources` / default | Exact master raw SQL; added fixture. |
| 13/sources | `countSourcePages` / default | Exact master count SQL for live/all variants; added fixtures. |
| 13/sources | `countSourcePages` / includeDeleted | Exact master count SQL for live/all variants; added fixtures. |
| 13/sources | `deleteSourceRecord` / default | Not byte-identical: master reuses $1 through delete+scrub; fragment emits repeated values, twelve driver params; fake returns no deletion, so only first statement captured. Master guards/rehome retained, but no blanket exact-SQL authorization. |
| 13/sources | `deleteSourceRecord` / expiredArchiveOnly | Not byte-identical: master reuses $1 through delete+scrub; fragment emits repeated values, twelve driver params; fake returns no deletion, so only first statement captured. Master guards/rehome retained, but no blanket exact-SQL authorization. |
| 13/sources | `holdPageEmbedding` / default | Exact master SQL text; exec.run instead of executeRaw changes explicit protocol option/gauge route. |
| 13/sources | `insertSource` / default | Not byte-identical: master VALUES($1,$2,$3,$4::text::jsonb) with JSON.stringify -> jsonbParam, VALUES($1,$2,$3,$4), exec.run. Requires JSON/driver review, not generic stale pin. |
| 13/sources | `isSourceClaimed` / default | Exact master raw SQL from fallback resolveSyncPersistenceMode; source module comment naming sync-authority.ts without persistence prefix is not used as path evidence. |
| 13/sources | `listAllSources` / default | Existing golden changes ORDER BY id -> id COLLATE "C"; differs master. |
| 13/sources | `listQuarantinedSlugs` / default | Exact master raw query with NOT NOT marker test; added fixture. |
| 13/sources | `listSourceIds` / default | Not byte-identical: adds COLLATE "C". |
| 13/sources | `listSourcePathPages` / default | Exact master raw SQL; added fixture. |
| 13/sources | `listSourcePathRows` / default | Exact master raw SQL; added fixture. |
| 13/sources | `listSourceRoutingRows` / default | Existing golden changes ORDER BY id -> id COLLATE "C"; differs master. |
| 13/sources | `listStaleSyncSourceIds` / default | Not byte-identical: adds COLLATE "C" to ORDER BY id; whitespace also compacted. |
| 13/sources | `lockAllSourceRows` / share | Exact master update lock SQL; share equivalent at persistence/skill-activation.ts:56; added fixtures. |
| 13/sources | `lockAllSourceRows` / update | Exact master update lock SQL; share equivalent at persistence/skill-activation.ts:56; added fixtures. |
| 13/sources | `lockSourceForUpdate` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readFirstSourceId` / default | Not byte-identical: adds id COLLATE "C" before LIMIT 1. |
| 13/sources | `readLiveIdentityHolders` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readPageIdentity` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readPageSizeRows` / default | Not byte-identical: ORDER BY p.slug -> p.slug COLLATE "C" for both all/slugs variants. |
| 13/sources | `readPageSizeRows` / slugs | Not byte-identical: ORDER BY p.slug -> p.slug COLLATE "C" for both all/slugs variants. |
| 13/sources | `readReasonPurgeTombstones` / default | Default exactly matches ordered repair read; pair projects commit_sha,path whereas master page-state/versions.ts:29 projects SELECT 1, so pair not byte-identical. |
| 13/sources | `readReasonPurgeTombstones` / pair | Default exactly matches ordered repair read; pair projects commit_sha,path whereas master page-state/versions.ts:29 projects SELECT 1, so pair not byte-identical. |
| 13/sources | `readRenameIdentityRows` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readSoleSourceId` / default | Exact master raw SQL, no collation (single-result decision); added fixture. |
| 13/sources | `readSourceChunkerVersion` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readSourceDeleteImpact` / default | Captured default only source lookup because fake supplies zero rows, exactly old lookup text. Do not infer full-method equivalence: typed combines counts/probes into SELECT subqueries+to_regclass, while master separate counts+information_schema probe; exec.run changes route. |
| 13/sources | `readSourceLastCommit` / default | Exact master raw SQL; added fixture. |
| 13/sources | `readSourcesNotReadable` / default | Not byte-identical: master reuses $1 for ids in all clauses; fragment repeats same data as $1/$2(default) or $1/$2/$3(factsFloor). Semantics may agree, but literal identity fails. |
| 13/sources | `readSourcesNotReadable` / factsFloor | Not byte-identical: master reuses $1 for ids in all clauses; fragment repeats same data as $1/$2(default) or $1/$2/$3(factsFloor). Semantics may agree, but literal identity fails. |
| 13/sources | `renameSource` / default | Exact master SQL text; route exec.run instead of executeRaw and return affectedRows vs caller ignored result. |
| 13/sources | `setSourceChunkerVersion` / default | Exact master raw SQL; added fixture (other managed callers use differing placeholder order). |
| 13/sources | `writeReasonPurgeTombstones` / default | Exact master raw SQL; added fixture. |
| 13/sources | `writeSourceSyncHeartbeat` / default | Exact master raw SQL; added fixture. |
| 13/sources | `writeSourceUpstreamObservation` / default | Same original raw SQL placeholders/data, golden canonicalizes repeated references by occurrence. New helper indentation changes raw textSha256 vs original caller; no previous fixture. |
| 14/chunks | `getChunkPage` / default | Delegates getChunks; ORDER BY document order appends p.source_id COLLATE "C" tie-break. |
| 14/chunks | `getChunkPage` / sourceIds+excludePrivate | Delegates getChunks; ORDER BY document order appends p.source_id COLLATE "C" tie-break. |
| 14/chunks | `getChunks` / default | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `getChunks` / excludePrivate | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `getChunks` / includeEmbedding | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `getChunks` / includeUnsealed | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `getChunks` / requireSafeChunks | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `getChunks` / sourceIds | ORDER BY document order appends p.source_id COLLATE "C". |
| 14/chunks | `listEmbeddingStateRows` / default | ORDER BY r.state,r.source_id,r.slug gains C on all three. |
| 14/chunks | `listEmbeddingStateRows` / sourceIds | ORDER BY r.state,r.source_id,r.slug gains C on all three. |
| 14/chunks | `sealChunks` / default | Canonical revision snapshot gains C aggregate/source ordering and explicit FACT_SPACE_CLASS. |
| 14/chunks | `sealChunks` / expectedRevision | Canonical revision snapshot gains C aggregate/source ordering and explicit FACT_SPACE_CLASS. |
| 14/chunks | `upsertChunks` / expectedRevision | expectedRevision canonical snapshot gains C aggregate/source order and explicit FACT_SPACE_CLASS. |
| 15/facts | `discoverOntologyDimensions` / default | PostgresEngine ORDER BY entities DESC, dimension -> dimension COLLATE "C". |
| 15/facts | `discoverOntologyDimensions` / sourceIds | PostgresEngine ORDER BY entities DESC, dimension -> dimension COLLATE "C". |
| 15/facts | `findCandidateDuplicates` / embedding | Embedding arm becomes inner HNSW distance-only ORDER/LIMIT + outer ORDER BY q.embedding <=> same vector,q.id; SQL/returned tie order changed. |
| 15/facts | `findOntologyConflicts` / default | PostgresEngine ORDER BY entity_slug, dimension gains C on both. |
| 15/facts | `findOntologyConflicts` / sourceIds+excludePrivate | PostgresEngine ORDER BY entity_slug, dimension gains C on both. |
| 15/facts | `getFactsHealth` / default | Top entity frequency query count DESC/entity_slug ASC gains C. |
| 15/facts | `getOntology` / default | DISTINCT ON (dimension) and ORDER BY dimension both gain COLLATE "C". |
| 15/facts | `getOntology` / sourceIds+excludePrivate | DISTINCT ON (dimension) and ORDER BY dimension both gain COLLATE "C". |
| 16/salience | `findAnomalies` / default | Tag/type today cohort array_agg(DISTINCT p.slug) -> array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C"). |
| 16/salience | `findAnomalies` / sourceId | Tag/type today cohort array_agg(DISTINCT p.slug) -> array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C"). |
| 16/salience | `findAnomalies` / sourceIds | Tag/type today cohort array_agg(DISTINCT p.slug) -> array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C"). |
| 16/salience | `getRecentSalience` / default | ORDER BY score DESC,p.source_id ASC,p.slug ASC gains C on source+slug. |
| 16/salience | `getRecentSalience` / slugPrefix+sourceId+recency | ORDER BY score DESC,p.source_id ASC,p.slug ASC gains C on source+slug. |
| 16/salience | `getRecentSalience` / sourceIds | ORDER BY score DESC,p.source_id ASC,p.slug ASC gains C on source+slug. |
| 16/salience | `listEnrichCandidates` / default | ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. |
| 16/salience | `listEnrichCandidates` / owner-contact | ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. |
| 16/salience | `listEnrichCandidates` / owner-contact-no-owner | ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. |
| 16/salience | `listEnrichCandidates` / sourceId | ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. |
| 16/salience | `listEnrichCandidates` / sourceIds+reenrich | ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. |
| 17/code-edges | `clearCodeEdgesLeavingChunks` / default | New fixture, previously absent. Three SQL strings exactly match original master code-chunks.ts:29-31; helper uses exec.run instead of master executeRaw (separate driver route decision). |
| 18/_driver | `clearCodeEdgesLeavingChunks` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `advanceSourceCommit` / clearNewest | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `advanceSourceCommit` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `advanceSourceCommit` / newest | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `advanceSourcePurgeEpoch` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `advanceSyncCheckpoint` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `countRepoBoundSources` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `countSourcePages` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `countSourcePages` / includeDeleted | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `deleteSourceRecord` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `deleteSourceRecord` / expiredArchiveOnly | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `holdPageEmbedding` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `insertSource` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `isSourceClaimed` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `listQuarantinedSlugs` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `listSourceIds` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `listSourcePathPages` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `listSourcePathRows` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `listStaleSyncSourceIds` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `lockAllSourceRows` / share | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `lockAllSourceRows` / update | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `lockSourceForUpdate` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readFirstSourceId` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readLiveIdentityHolders` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readPageIdentity` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readPageSizeRows` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readPageSizeRows` / slugs | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readReasonPurgeTombstones` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readReasonPurgeTombstones` / pair | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readRenameIdentityRows` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSoleSourceId` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSourceChunkerVersion` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSourceDeleteImpact` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSourceLastCommit` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSourcesNotReadable` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `readSourcesNotReadable` / factsFloor | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `renameSource` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `setSourceChunkerVersion` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `writeReasonPurgeTombstones` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `writeSourceSyncHeartbeat` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |
| 18/_driver | `writeSourceUpstreamObservation` / default | Fixture/driver coverage addition, NOT an existing captured route changed. Compare original raw caller route separately. |

## Actionable decisions for all40 remaining CUT-ONLY cases

These are findings/recommendations for the parent owner, not permission to edit prerequisite pins. Each decision names causal commits, why automatic refresh is blocked, concrete alternatives and a recommendation. Taking any code fix still requires the standing approval workflow; this diagnostic changes no code.

### A — cases 1

**Cause:** [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [3752997f](https://github.com/garrytan/gbrain/commit/3752997fb98acc4b6131d230d0af5d1d87cdae6d), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Required master attendance metadata is retained, but typed correlated/C-ordered aggregation differs from master LATERAL SQL; the pin is prerequisite-owned.

**Question:** Preserve exact master SQL or approve the additional aggregation/order rewrite?
1. Port the exact master scoped query, retaining all eight new fields, then separately authorize the prerequisite pin.
2. Approve the correlated aggregation and C ordering explicitly, with alias/non-ASCII parity evidence, then separately authorize the prerequisite pin.

**Recommendation:** Option 1 under the byte-preservation contract. Never remove required metadata or silently refresh the prerequisite pin.

### B — cases 2, 3, 4

**Cause:** [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** The three master safety guards are retained but follow rather than precede type/scope/cursor predicates; SQL bytes differ and expected text is prerequisite-owned.

**Question:** Align exact master predicate layout or grant a text-equivalence exception?
1. Align exact master order/layout, retaining rederive/quarantine/archive guards and parameter slots; separately authorize prerequisite pins.
2. Explicitly approve the reordered equivalent SQL and prerequisite baseline changes.

**Recommendation:** Option 1. Do not revert the master guards to satisfy older pins.

### C — cases 5

**Cause:** [feb2bfec](https://github.com/garrytan/gbrain/commit/feb2bfec06b097712fa851d8f3efeff61b818eb7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Master intentionally removes an unbounded JIT probe when timeoutMs is present. SQL and bounded envelope match master, but the stale expected trace is prerequisite-owned.

**Question:** Authorize the prerequisite trace correction or hold it for its owner?
1. Delete only leading SELECT current_setting('jit') AS jit from the prerequisite expected trace, preserving BEGIN/SET LOCAL/query/COMMIT.
2. Hold this prerequisite baseline until its owner makes the same correction.

**Recommendation:** Option 1. Never reintroduce the unbounded probe.

### D — cases 35

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [4e0f4976](https://github.com/garrytan/gbrain/commit/4e0f4976c4127a1fff7fca97ba8735363427c22e).

**Why blocked:** e3ece1a2 carries the earlier 4e0f4976 connect-gate migration removing lacksRawSql early return and substituting typed hasPersistenceTable/listRetiredDeactivations. The fixture remains a PGLite-kind proxy dropping raw_sql, but typed methods are bound to target PGLite, so hasPersistenceTable succeeds and readPersistenceBrain(proxy) calls refused executeRaw. Native Rust instead uses readWriterAdminState; no native Rust failure is proven by this proxy.

**Question:** Migrate the obsolete raw-SQL proxy contract or explicitly retain a narrowly scoped compatibility contract?
1. Fake typed table/deactivation/state members and assert actual Rust startup behavior; preserve served typed reads.
2. Explicitly require capability-stripped non-Rust proxies to no-op, with a narrowly justified guard and dedicated tests.

**Recommendation:** Option 1. The stand-in prerequisite lost the original test migration; neither result proves a native Rust startup regression.

### E — cases 36

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [4e0f4976](https://github.com/garrytan/gbrain/commit/4e0f4976c4127a1fff7fca97ba8735363427c22e).

**Why blocked:** The same prerequisite typed-table and retired-read migration bypasses the fixture's executeRaw spy because proxy non-raw functions bind to target. Only direct readPersistenceBrain remains visible, so count drops to 1 rather than >=2. This is not evidence that SQL database reads were omitted.

**Question:** Migrate the obsolete raw-SQL proxy contract or explicitly retain a narrowly scoped compatibility contract?
1. Assert typed member delegation and dedicated SQL contracts instead of raw-entry count.
2. Retain raw-entry counting only with instrumentation of target-bound typed SQL too; do not merely lower >=2 to 1.

**Recommendation:** Option 1. The stand-in prerequisite lost the original test migration; neither result proves a native Rust startup regression.

### F — cases 22, 23

**Cause:** [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [80f189d6](https://github.com/garrytan/gbrain/commit/80f189d60b243efc5e4643a27d82563069c7c28a), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef).

**Why blocked:** NOT BYTE-IDENTICAL: master readSlotRows has MATERIALIZED cand prefilter, allowedSources/scopedSlots filtering and three extra uniqSources/uniqSlugs/uniqDims binds; typed prerequisite SQL is older direct scan. Master COLS places value before value_hash; own fix appends value after value_hash.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Port master MATERIALIZED candidate/source filtering and value projection/order before own-case repin.
2. Explicitly accept older query plan and column order with a performance/parity waiver.

**Recommendation:** A1 recommended: port master f7922a38a14b4dffc3c6700f0daf8b724eca1fef candidate-bounded SQL/source filtering into typed member, retaining value from f3589f3ee20b279b0f3d0f175e2f172bda999e99/80f189d60b243efc5e4643a27d82563069c7c28a, then repin own case only after source equality. A2: explicitly accept older query plan and column order (performance/parity waiver), not an automatic stale-pin refresh.

### G — cases 26, 27

**Cause:** [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99), [f7922a38](https://github.com/garrytan/gbrain/commit/f7922a38a14b4dffc3c6700f0daf8b724eca1fef).

**Why blocked:** NOT BYTE-IDENTICAL: master laterRetractions uses MATERIALIZED cand, source-scope filtering, uniq source/slug arrays and extra binds; master projection includes f.value, typed FACT_POOL_COLUMNS omits it.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Port master candidate-bounded cue SQL, source scope and value projection through SQL/native before own-case repin.
2. Explicitly accept older performance/projection behavior with parity evidence.

**Recommendation:** B1 recommended: port master f7922a38a14b4dffc3c6700f0daf8b724eca1fef candidate-bounded cue SQL/source filtering plus f3589f3ee20b279b0f3d0f175e2f172bda999e99 value projection into typed chain before own pins. B2: explicitly accept old performance/projection contract; cannot call that stale baseline.

### H — cases 30, 31, 32, 33, 34

**Cause:** [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [f3589f3e](https://github.com/garrytan/gbrain/commit/f3589f3ee20b279b0f3d0f175e2f172bda999e99).

**Why blocked:** NOT BYTE-IDENTICAL: master nearest is single SELECT ordered by distance, with COLS including f.value and reused vector/model/dimension placeholders; prerequisite e3ece1 uses inner ANN limit + outer distance,id tie-break, duplicates/renumbers binds and omits value.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Preserve master value projection and reconcile ANN wrapper, ordering and placeholders before own-case repin.
2. Explicitly approve prerequisite inner-ANN/outer-id ordering and duplicate/renumbered binds, backed by parity/performance evidence.

**Recommendation:** C1 recommended: preserve master f3589f3ee20b279b0f3d0f175e2f172bda999e99 projection through SQL/native first and explicitly reconcile prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e ANN wrapper/placeholders against master before own pin refresh. C2: retain prerequisite wrapper with documented tie/order change and parity/performance evidence; requires authorization, not automatic refresh.

### I — cases 24, 25, 28, 29

**Cause:** [427f5b25](https://github.com/garrytan/gbrain/commit/427f5b2504e7c12a0ff6f9db759f4d315a5ad960), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** NOT BYTE-IDENTICAL: both distinct projection fields and both ORDER BY fields use COLLATE "C" in prerequisite typed SQL; original master poolUnbackedKeys/poolEntityPairs use database default collation. LIMIT can therefore select different non-ASCII keys.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Restore master default collation before own-case repin.
2. Explicitly approve prerequisite C collation with non-ASCII/locale and LIMIT-result evidence.

**Recommendation:** D1 recommended: restore original master caller collation in typed SQL, then refresh own pin after equality. D2: retain e3ece1a2b6786ab0180f454774b648b094ee613e byte-order choice explicitly, with non-ASCII/locale outcome decision and parity evidence. Do not disguise as privacy-only pin refresh.

### J — cases 42

**Cause:** [d73fd8f7](https://github.com/garrytan/gbrain/commit/d73fd8f7d8571f602413ed9e76783c0d94a19833), [36fdbb02](https://github.com/garrytan/gbrain/commit/36fdbb028fb6772a4dec8ebb2224c136007f6cd6), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** NOT BYTE-IDENTICAL for failing fixture: master always requires nonempty candidate facts and binds ANY($3::text[]), so its no-query whole-page read does not exist. Actual nonempty-candidate typed template does match master including all/none/windows active scope.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Keep master safety port and replace own obsolete no-query fixture with real nonempty candidates and all/none/windows coverage; leave prerequisite BASE_SQL unchanged.
2. Explicitly retain legacy no-query fixture and authorize its neutral TRUE/FALSE SQL baseline.

**Recommendation:** E1 recommended: keep d73fd8f7d8571f602413ed9e76783c0d94a19833 safety port from master36fdbb; replace own case with real nonempty facts query and exact master template, adding all/none/windows with replace/live empty/null coverage. Leave prerequisite BASE_SQL.listClearedRelinkedFacts unchanged unless separately authorized. E2: explicitly retain legacy no-query compatibility fixture and authorize its changed SQL (constant TRUE/FALSE are semantically neutral but not master-byte-identical).

### K — cases 44

**Cause:** [fc68ddd0](https://github.com/garrytan/gbrain/commit/fc68ddd0d298b1bdd3de145e49ca3d38232d0f25), [f5f1c108](https://github.com/garrytan/gbrain/commit/f5f1c10885d3745e68b51d19cac193b0f3ea43c1), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** BYTE-IDENTICAL master plannedAdmissions template after fixed CONVERSATION_FACTS_SOURCE_PREFIX substitution; full noise-scrubber-config.ts blob identical master/cut5. Binding default exclusion false and empty allowlist matches master caller.

**Question:** Choose the master-preserving fix or explicitly authorize the differing baseline/behavior.
1. Give own case explicit exact-master SQL and appended [false, []] binds, leaving prerequisite helper untouched.
2. Separately authorize prerequisite BASE_SQL.countConversationPagesToExtract refresh.

**Recommendation:** F1 recommended: update only own-part7 case to an explicit exact-master SQL expectation plus [false,[]], leaving prerequisite helper untouched; or F2: explicitly authorize prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e BASE_SQL.countConversationPagesToExtract baseline refresh. Do not remove master cron filter to appease old baseline.

### L — cases 37, 38

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** The pre-part7 prerequisite adds v2 fingerprint compatibility, while the existing master pin and original master typed member only try current/v1. This changes matching behavior, not only formatting.

**Question:** Keep the prerequisite v2 compatibility behavior or preserve exact master behavior?
1. Explicitly approve prerequisite v2 compatibility, prove old/current/v2 hash matching and precedence behavior, and authorize the existing-pin changes.
2. Restore the original master two-fingerprint SQL byte for byte; no existing pin changes.

**Recommendation:** 1 if compatibility with retained v2 hashes is intended; this requires explicit behavior/pin authorization and is not a safe-refresh instruction.

### M — cases 39, 40

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** The prerequisite replaces database collation with C ordering in a split-fence cursor and slug sample. Original master caller SQL does not do this.

**Question:** Keep deterministic byte ordering or preserve master collation?
1. Explicitly approve C ordering for both cursor comparison and ORDER BY, prove cross-engine/non-ASCII boundary behavior, and authorize prerequisite-owned pin changes.
2. Restore exact master locale-dependent SQL and preserve its pins.

**Recommendation:** 1 for a deterministic cross-engine cursor/sample contract, only with explicit behavior approval; linguistic-locale results can differ.

### N — cases 6, 7

**Cause:** [a23587ce](https://github.com/garrytan/gbrain/commit/a23587ceb2515559a2753951519dcda529d56478), [5663bae4](https://github.com/garrytan/gbrain/commit/5663bae4c2a7d8108598e2aa244544f8f00288e7).

**Why blocked:** Canonical master includes published-works but the prerequisite pin hard-codes six kinds. The typed ANY-array protocol also differs from original master inline IN SQL.

**Question:** Authorize the prerequisite pin update while retaining ANY, or restore the original master IN protocol?
1. Explicitly authorize both prerequisite pin cases to append published-works, retaining canonical seven-kind membership and the typed ANY array protocol.
2. Restore original master inline IN rendering, including all seven canonical kinds, in typed members and pin the exact statements.

**Recommendation:** 1: preserve the valid published-works connector and current canonical-list binding. Do not remove a real connector merely to satisfy the old six-kind pin.

### O — cases 43

**Cause:** [ddf550db](https://github.com/garrytan/gbrain/commit/ddf550db0450081291da8449116d9c1554508e8d), [4ed12f9f](https://github.com/garrytan/gbrain/commit/4ed12f9f39e116b2d74f5f5b4e345f83c592d5b3), [73c7d901](https://github.com/garrytan/gbrain/commit/73c7d9012815ac9e38317418d658917f2fde89ca), [d029699d](https://github.com/garrytan/gbrain/commit/d029699d29b762b64fe0ce1ad4f8a083fc8855e3), [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** The aggregate pin was copied from a capture with a typed six-bind chunk read, while this cut retains the original master raw five-bind chunk read. Both digest variants are reproduced exactly. The complete typed plan still differs from original master SQL at other statements, so strict refresh authorization is not met.

**Question:** Restore the byte-preserving contract before rebaselining, or explicitly approve the current protocol/behavior deltas?
1. Restore original master planFactPurgeIds SQL/binds and planFactPurgeTakes whitespace, decide prerequisite v2/C behavior separately, and replace the opaque wrong-boundary capture with an audited per-statement baseline before refreshing the own-part7 aggregate hash.
2. Explicitly approve the current planner placeholder/cast/whitespace deltas plus prerequisite v2/C changes, retain the master raw chunk read, and authorize the own-part7 digest refresh to 04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38 after required parity proof.

**Recommendation:** 1 under the stated byte-preservation contract. Do not migrate the raw chunk caller to the six-bind member solely to recreate an obsolete hash, and do not blindly regenerate the digest.

### P1 — cases 8

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e), [a5556758](https://github.com/garrytan/gbrain/commit/a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. Inventory/driver additions require independent baseline review.

**Question:** How should the prerequisite _classification baseline and its behavior be owned?
1. Separately authorize the expanded inventory after reviewing new/reassigned ownership and per-cut additions.
2. Keep legacy inventory scope and cover the new surface in an independently approved inventory harness.

**Recommendation:** DECISION: approve baseline expansion of pre-existing classification pin for prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e (+1923 present additions/78 reassigned) and a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe (+48), then per-cut additions; or keep legacy scope and remove new entries from this legacy classification fixture. Recommend explicit independent inventory-baseline approval, not classify as SQL regression or auto-refresh own-part7 pins.

### P2 — cases 9

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite pages baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P3 — cases 10

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite links baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P4 — cases 11

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite tags baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P5 — cases 12

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite timeline baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit UTC timezone behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P6 — cases 13

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite sources baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit inventory expansion, C ordering, JSON binding and parameterization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P7 — cases 14

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite chunks baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P8 — cases 15

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite facts baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C collation and ANN tie ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P9 — cases 16

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. False

**Question:** How should the prerequisite salience baseline and its behavior be owned?
1. Explicitly approve prerequisite behavior after domain-specific semantic/backend parity checks, then authorize that prerequisite golden.
2. Segregate or restore prerequisite behavior changes to retain exact master SQL in this mechanical cut.

**Recommendation:** DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.

### P10 — cases 17

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. True

**Question:** How should the prerequisite code-edges baseline and its behavior be owned?
1. Preserve original raw route, then explicitly authorize only the three exact-master SQL additions in the prerequisite golden.
2. Explicitly approve changed exec.run routing/gauge/options and separately authorize SQL and driver baselines.

**Recommendation:** DECISION: SQL-only addition is proven exact original-master text (code-chunks.ts:29-31), but pin is a prerequisite-owned EO8 golden, not own-part7. Approve narrowly adding this fixture after separately deciding exec.run driver/gauge change, or route helper through executeRaw to retain original route. Recommend preserve raw route, then explicit prerequisite golden approval.

### P11 — cases 18

**Cause:** [e3ece1a2](https://github.com/garrytan/gbrain/commit/e3ece1a2b6786ab0180f454774b648b094ee613e).

**Why blocked:** Pre-existing prerequisite-owned EO8 baseline; not an own-part7 pin. Inventory/driver additions require independent baseline review.

**Question:** How should the prerequisite _driver baseline and its behavior be owned?
1. Audit exec.run versus executeRaw, gauge routing and explicit simple:false, then separately authorize added driver coverage.
2. Keep added source/code-edge driver cases in their own approved parity harness, preserving existing driver entries.

**Recommendation:** DECISION: review/approve additional source/code-edge driver baseline from e3ece1a2b6786ab0180f454774b648b094ee613e or keep additions in their own parity harness. Recommend audit exec.run vs original executeRaw (raw gauge route; explicit simple:false) before approving pre-existing _driver golden; no existing driver entry changed.

## Every evaluated hypothesis and outcome

No causal hypothesis remains unclassified. Similar hypotheses from distinct scopes are retained so rejection of a generic explanation cannot hide a scope-specific exception.

1. **[caller] All failures inherited from master — discarded.** master raw-sql-skip suite passes; caller suite ABSENT, which proves no inherited failure.
2. **[caller] First four caller pins are safe refreshes because new master enhancements were retained — discarded as blanket authorization.** Enhancement intent is verified, but exact master differs in alias aggregation/order and chronicle predicate order; pins are prerequisite-owned.
3. **[caller] Missing expiring-origin JIT probe is environment noise — discarded.** Precise deterministic branch change is master feb2bfec06, and master/cut executeRaw bodies match byte for byte.
4. **[caller] raw-sql-skip proves native Rust startup regression — discarded.** Fixture kind remains pglite; real Rust has typed state/table reads. The observed regression is an obsolete capability-only proxy assumption.
5. **[caller] raw-sql-skip divergence predates part7 but is CUT-ONLY against exact master — accepted.** e3ece1a2 removes guard before a5556758 and83e018; master passes same test blob.
6. **[fact] Inherited failing master tests — DISCARDED.** All three scoped suites ABSENT at exact pinned master; no executed master failure. Every scoped case is CUT-ONLY relative to census, never inherited.
7. **[fact] Sandbox database locale/addon/runtime explains failures — DISCARDED.** Tests use recording fake Postgres driver; no database connection, locale scan, migration or native addon occurs in assertion path. Exact changes are source text and expected binds. No sandbox-only claim.
8. **[fact] Fingerprint/withdrawal hash normalization drift causes the 16 rest failures — DISCARDED for these cases.** All16 first mismatches are quarantine eligibility text; failing pool queries do not call endedFactSql/fingerprint functions. The same suite passes withdrawal read cases in census. History does contain prerequisite v2 fingerprint changes, but those are not the mismatch here.
9. **[fact] New master eligibility SQL explains all16 immediate rest assertions — ACCEPTED.** 427f5b2504e7c12a0ff6f9db759f4d315a5ad960 changes facts quarantine renderer, applied by cut merge 5663bae4c2a7d8108598e2aa244544f8f00288e7. +13 characters per occurrence; +26 contested n/o; remote slot +22 adds own +9 value repair.
10. **[fact] All16 can therefore safely be repinned — DISCARDED.** Only3 contested exact master output matches. Other13 retain prerequisite C collation, older ANN shape, missing f.value or unported master MATERIALIZED candidate reads. A new digest would conceal master-port gaps.
11. **[fact] Relink active window safety regressed because the no-query case fails — DISCARDED as a production conclusion; stale legacy fixture ACCEPTED.** Master36fdbb added candidates and active all/none/windows; typed d73fd8 ports it. Query template matches when actual caller sends nonempty candidates, but failing no-query fixture has no exact master caller. It needs decision/test redesign, not rollback.
12. **[fact] Cron filter is an unauthorized new behavior in cut5 — DISCARDED.** It restores master plannedAdmissions SQL exactly. Separate ownership limitation accepted: expected shared helper belongs to prerequisite e3ece1, so no blanket authorization to edit it.
13. **[fact] Coverage mismatch comes from JSON quoting — DISCARDED.** Both log sides bind the same string ["coverage"]; only ORDER BY C vs ORDER BY1 differs. Own test introduced false collation expectation while production file is identical master.
14. **[golden] Inherited failures on exact master — DISCARDED.** Census exact master suite passes 15/15; all five cuts fail identical 11 case names.
15. **[golden] Sandbox locale/timezone/database causes fake harness failure — DISCARDED.** Suite uses fake Postgres SQL; SQL and driver captured output differences correspond to committed source changes. UTC/C code intends to remove real backend environmental variation, but current red is text drift, not a local database failure.
16. **[golden] Part7-1 b545 or preservation merge is origin of all changed SQL — DISCARDED.** git diff/show e3 introduces all domain SQL changes and fixture additions; a555 adds 48 classification members. Preservation merge changes no remaining domain SQL; facts pin update only getEntityHistory, not failing members.
17. **[golden] All 11 are safe own-part7 stale pins — DISCARDED.** These are pre-existing EO8 goldens. Eight SQL domains materially differ original master caller SQL; classification is expanded inventory; _driver is expanded coverage. Code-edge three SQL strings match but route changed and baseline is prerequisite-owned.
18. **[golden] Prerequisite behavior + coverage expansion left older EO8 pins — ACCEPTED.** Exact e3 source hunks add C collations, total tie orders, UTC serialization and FACT_SPACE_CLASS + added source/code-edge fixtures without updating corresponding goldens; a555 adds inventory entries. Every changed method+variant is recorded here.
19. **[golden] A normalizer change alone caused deltas — DISCARDED.** git diff master..first test/helpers/sql-text-normalizer.ts and engine-sql/{fragment,executor,dialect-postgres}.ts is empty; normalizer still canonicalizes placeholder occurrence, collapses display whitespace, and preserves SHA of pre-collapse canonical text.
20. **[discovery] Inherited exact-master failures — DISCARDED.** Withdrawal suite passes4/4 on exact master; dynamicB and purge suites are ABSENT, not failing master controls.
21. **[discovery] Sandbox/runtime flake — DISCARDED.** Census shows stable text/parameter deltas on every ref where present. Static source-only reconstruction reproduces both purge digests exactly without Bun, repository imports, DB or runtime timing.
22. **[discovery] Part7.1 SQL changes cause the withdrawal4 — DISCARDED.** Full e3ece1 prerequisite diff already introduces all4 v2/C deltas; master/cut caller and pin blobs are equal. Do not assign to83e018 merely because cut1 exposes them.
23. **[discovery] Withdrawal pin merely missed enhanced original-master SQL — DISCARDED.** Exact master typed member is the old expected SQL, without v2 or C. The original caller already invokes that member; no enhanced master caller text justifies refresh.
24. **[discovery] Prerequisite v2/C SQL changes cause withdrawal4 — ACCEPTED.** Full exact diff and expected/received logs isolate each named change; params unchanged.
25. **[discovery] DynamicB failure caused by changed lock order or SQL — DISCARDED.** Both logs have identical expected/received text. Only one added kind in each read/lock parameter array differs.
26. **[discovery] Published-works canonical-list growth causes dynamicB2 — ACCEPTED.** a23587ce grows the shared canonical list from6 to7; the prerequisite test still hard-codes6. Master raw caller already derives all7 through CONNECTOR_KINDS_SQL.
27. **[discovery] DynamicB is strict authorized own-part7 refresh — DISCARDED.** Pin originates e3ece1 prerequisite and ANY array rendering is not original master inline IN bytes, despite equivalent intended membership.
28. **[discovery] Purge digest introduced by later merged safety changes — DISCARDED.** Same current04090ae4 sequence reconstructs at pin introduction4ed12f9 and exact cut3; later changes do not explain this mismatch.
29. **[discovery] Purge learning_items count/order drift — DISCARDED.** 101 count passes. Reconstruction includes37 probes including learning_items, each with tx timeout/count, and matches current digest. Replacing only chunk statement preserves count/order/lanes and matches expected.
30. **[discovery] Purge probeItems SELECT item versus SELECT * causes digest — DISCARDED.** Fake counts0 in aggregate path, so no item read runs. The separate probe-items pin passes.
31. **[discovery] Purge JSON reason escaping causes production mismatch — DISCARDED.** Original master caller and typed helper both use JSON-escaped claim/reason. Correctly escaping reason in reconstruction reproduces current digest; the earlier plain-reason reconstruction was investigator error, not a production bug.
32. **[discovery] Purge planner raw-vs-typed/v2/C deltas explain expected digest alone — DISCARDED.** All independent combinations of four known deltas were checked statically; none produced expected digest. They are real original-master parity differences, but not the isolated old-pin/current-sequence difference.
33. **[discovery] Purge expected digest captures a different chunk rendering boundary — ACCEPTED.** Only index8 replaced with exact ddf550 listWithdrawalChunks SQL+params6 converts current101 digest04090ae4 to expectedcfd63224. Test blob identical atddf550,4ed12f9,cut3; current/master withdrawal caller blobf346 is unchanged and still raw.
34. **[discovery] Purge own-part7 pin can be blindly refreshed now — DISCARDED.** Pin is own-part7 and exact stale boundary is proved, but full sequence does not match original master SQL. Strict authorization requires both ownership and byte matching; second condition fails.

## Evidence, validation and limits

- Census: `/code/.generated_artifacts/part7-sqlpin-census.json`; SHA-256 `d99afbce479b45e63b17c44b7bdfc571a782e0faa4039b73493ec1d29968f93d`. Selected first-failure/master logs are preserved verbatim inside the combined JSON, including cut5 cron evidence.
- Combined JSON has exactly44 unique census identities in census order;42 SQL/golden/inventory +2 startup,44 CUT-ONLY,4 narrow refresh suggestions,40 DECISION. All40 map to concrete two-option decisions. All34 evaluated hypotheses retained. Master17PASS/27ABSENT; no absent suite classified inherited.
- Supporting `sqlpin-{caller,fact,golden,discovery}-causes.{md,json}` remain in this evidence directory; their source evidence is also embedded in the combined JSON rather than depending on those files alone.
- Exact contested renderer: `sqlpin-render-diagnostic.ts`; result `sqlpin-safe-refresh-proof.json`. Purge static proof: `sqlpin-static-sequence.py` / `.json`. The only added scratch script and node_modules symlink were removed before the owned worktree was removed. No unrelated worktree was touched.
- Full engine gates (Postgres/PGLite/Rust parity, addon build/managed Rust arm, DATABASE_URL lanes) are not established by fake SQL capture or source equivalence.
- EO8 display collapses whitespace; textSha256 hashes canonical pre-collapse SQL. Bun-elided displays are marked, never asserted byte-equal from truncated output.
- Original executeRaw runUnsafe already defaults prepare=true. The driver concern is route/raw gauge and explicit simple:false, not a claimed unprepared original path.
- Gstack investigate install check failed: no checkout at /home/ubuntu/.local/share/gstack. Infrastructure report8740; no gstack workflow claimed.
- Part6/matcher11227 hold and held fence test remain untouched. No PR, CI, bot or external contact.
- No cloud resources created;0 VMs left.

## Conclusion

Refresh only the three own contested pins and one own covered-sources expectation under the narrow existing authorization. For every other case, use the named decision rather than a blanket baseline reset. Preserve master safety enhancements and valid published-works membership; resolve missing master query/projection ports and prerequisite ownership explicitly. Classification is complete, while runtime/backend parity and implementation decisions remain separate gates.

/code/.plans/part7-preserved-evidence/sqlpin-causes.json
