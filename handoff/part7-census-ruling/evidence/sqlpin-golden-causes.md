# EO8 SQL-text golden causal classification

Exact master: `72d115ef232ad86ee825659ed41d651aaa8a0645` (census 15 passed, 0 failed). First cut: `b545282377dbd48bb3f55aa33d365bc1ea3e485e` (4 passed, 11 failed). All eleven are **CUT-ONLY**, first appearing on that first cut; none is inherited or sandbox-only.

Primary checked-in cause: prerequisite `e3ece1a2b6786ab0180f454774b648b094ee613e` (Stand-in base/tool cut 6.7), not the part7-1 tip itself. `a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe` adds 48 more classification entries. The preservation merge `5663bae4c2a7d8108598e2aa244544f8f00288e7` updates only getEntityHistory facts baseline entries, not the remaining failing fact members.

No production, pin, or test edits; no branch/worktree changes, builds, test runs, CI, PR, or bot contacts. This report and companion JSON are the only deliverables.

## Decision summary

**No blanket stale-pin refresh authorized.** Eight SQL domains differ original master caller SQL; classification and driver failures include prior-scope inventory expansion. Code-edge SQL is exact original-master text, but its prior-owned EO8 pin and altered execution route still need explicit approval.

Recommendation: obtain a separate decision accepting prerequisite byte-order/UTC/fingerprint/ANN behavior and old EO8 inventory expansion, with targeted semantic parity validation, then refresh only those approved baselines. Alternative: remove/segregate prerequisite behavior changes to restore mechanical master SQL identity. These are not ordinary own-part7 stale pins.

## Exact per-case classification

- `public-surface classification is pinned` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e, a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe`. DECISION: approve baseline expansion of pre-existing classification pin for prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e (+1923 present additions/78 reassigned) and a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe (+48), then per-cut additions; or keep legacy scope and remove new entries from this legacy classification fixture. Recommend explicit independent inventory-baseline approval, not classify as SQL regression or auto-refresh own-part7 pins.
- `pages: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `links: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `tags: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `timeline: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit UTC timezone behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `sources: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit inventory expansion, C ordering, JSON binding and parameterization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `chunks: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering / fingerprint normalization behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `facts: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C collation and ANN tie ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `salience: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e changed production SQL rather than simply moving original master text. Option A approve its explicit C ordering behavior and regenerate this pre-existing domain golden under separate baseline authorization; option B revert/segregate these prerequisite behavior changes from the mechanical landing to restore original master SQL. Recommend A only after targeted semantic/parity checks; never auto-refresh as own-part7 stale pin.
- `code-edges: every method completes and its SQL text matches master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: SQL-only addition is proven exact original-master text (code-chunks.ts:29-31), but pin is a prerequisite-owned EO8 golden, not own-part7. Approve narrowly adding this fixture after separately deciding exec.run driver/gauge change, or route helper through executeRaw to retain original route. Recommend preserve raw route, then explicit prerequisite golden approval.
- `driver facts (tagged vs unsafe, param count, unsafe options) match master` — **CUT-ONLY**, first `b545282377dbd48bb3f55aa33d365bc1ea3e485e`; causal `e3ece1a2b6786ab0180f454774b648b094ee613e`. DECISION: review/approve additional source/code-edge driver baseline from e3ece1a2b6786ab0180f454774b648b094ee613e or keep additions in their own parity harness. Recommend audit exec.run vs original executeRaw (raw gauge route; explicit simple:false) before approving pre-existing _driver golden; no existing driver entry changed.

## Scope and evidence controls

- The fake Postgres suite compares SQL text/placeholder-shape/hash, not database answers. The normalizer is unchanged: display SQL collapses whitespace while textSha256 hashes canonical text before whitespace collapse. Thus whitespace-only edits can still matter; semantic similarity is not byte identity.
- Captures were reconstructed from each exact-cut existing log using that same exact-cut pinned fixture. Every removed/context JSON line was checked against the pinned fixture (Bun long-line truncation explicitly exempted). All ten SQL/driver capture objects are identical across five cuts. Only classification inventory grows: 2602 / 2625 / 2625 / 2626 / 2630 members.
- Master classification is 631. First cut adds 1971 and reassigns 78 (no removals): 1923 additions present from e3, 48 from a555. JSON contains every added/reassigned member and source commit. Later per-cut additions and source history are also in JSON.
- Nine SQL domains change 74 method keys and 146 variants overall (the inventory below is generated from exact log JSON, not inferred from source search). `_driver` gains corresponding source/code-edge cases, no existing driver entry changes.
- Some census SQL lines are Bun-elided; each such member is marked below/in JSON. Full original/cut implementation diffs are appended untruncated. Do not treat elided display SQL as a byte-identity proof.

## Every changed golden member and variant

### pages — 14 changed/added members, 38 variants

Fixture `test/fixtures/goldens/sql-text/pages.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 2920.

- **countStaleFrontmatterKeyPages** — variants `default`. GROUP BY source_id ORDER BY source_id gains COLLATE "C".
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:1006`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:1019`.
- **createVersion** — variants `default`. Canonical readPageSnapshot changes: source tie-break, tags and ledger aggregates gain C collation; fingerprint [[:space:]]+ becomes FACT_SPACE_CLASS+.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`.
- **findByTitleFuzzy** — variants `default, lowSimilarity, sourceId`. ORDER BY sim DESC, slug ASC -> slug COLLATE "C" ASC, affects locale tie winner.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:1035`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:1049`.
- **getPage** — variants `default, includeDeleted, sourceId, sourceIds`. readPageSnapshot SQL: source ordering, tags/withdrawal/purge aggregates gain C; locale whitespace fold replaced by explicit FACT_SPACE_CLASS.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`.
- **listAllPageRefs** — variants `default`. ORDER BY source_id, slug gains C collation on both.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:623`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:634`.
- **listPages** — variants `default, effective_after, effective_before, excludePrivate, includeDeleted, slugPrefix, sort, sourceId, sourceIds, tag, type, updatedAfterKeyset, updated_after`. PAGE_SORT_SQL updated_desc/updated_asc/slug gain C collation; updatedAfterKeyset comparison p.slug > cursor gains C. Existing tested sort variant is slug. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:510`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:521`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/types.ts:447`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/types.ts:447`.
- **listPrefixSampledPages** — variants `default, sourceIds`. row_number tie order pp.slug ASC -> pp.slug COLLATE "C" ASC, pp.source_id COLLATE "C" ASC; final prefix gains C.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:668`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:679`.
- **purgeDeletedPages** — variants `dryRun`. dryRun final ORDER BY deleted_at ASC, slug ASC -> slug COLLATE "C" ASC; embedded hold SQL source compared, hold predicate functions unchanged. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:345`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:356`.
- **putPage** — variants `expectedRevision`. expectedRevision canonical snapshot changes (C aggregate/source order + explicit fingerprint whitespace).
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:107`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:109`.
- **readPageSnapshot** — variants `default, sourceId`. Canonical snapshot source/tag/ledger C order + explicit whitespace fingerprint class.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:1215`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:1239`.
- **readPageSnapshotsBatch** — variants `default`. Batch snapshot tags, source-wide and page ledger aggregate ordering gains C; both fingerprint regexp classes become explicit FACT_SPACE_CLASS.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`.
- **resolveSlugs** — variants `excludePrivate, fuzzy, sourceId, sourceIds`. Fuzzy fallback ORDER BY sim DESC -> sim DESC, slug COLLATE "C", source_id COLLATE "C". Exact probe unchanged. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:803`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:815`.
- **restorePage** — variants `default, sourceId`. assertRevivalUnclaimed raw query -> listRevivalPages with ORDER BY source_id COLLATE "C".
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:328`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:339`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/origin-guard.ts:161`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/write-guards.ts:38`.
- **updateSlug** — variants `moved, noop`. Initial canonical snapshot gains C aggregate/source order + explicit fingerprint class.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/pages.ts:1213`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/pages.ts:1237`.
### links — 7 changed/added members, 20 variants

Fixture `test/fixtures/goldens/sql-text/links.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 3495.

- **findOrphanPages** — variants `default, inbound, sourceId, sourceIds+excludePrivate`. ORDER BY p.slug -> p.slug COLLATE "C"; existing full source filters preserved. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/links.ts:533`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/links.ts:536`.
- **listLinkSources** — variants `default, sourceId, sourceIds`. ORDER BY count DESC, l.link_source ASC NULLS LAST -> link_source COLLATE "C".
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/links.ts:506`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/links.ts:509`.
- **replaceDerivedLinks** — variants `default`. Priming getConfigKeys ORDER BY key gains C; revision canonical snapshot gains C + explicit fingerprint whitespace.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:3366`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:5347`.
- **replaceDerivedLinksBatch** — variants `default`. Priming getConfigKeys gains C; batch snapshot gains C aggregate order + explicit fingerprint whitespace.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:3366`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:5347`.
- **traverseGraph** — variants `default, excludePrivate, frontierCap, sourceId, sourceIds`. BFS seed/frontier/neighbor slug orders and DISTINCT expression gain C; graph final slug/source order gains C; links presentation replaces jsonb_agg(DISTINCT object) with SELECT DISTINCT pair then jsonb_agg ORDER BY slug/type C. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/links.ts:667`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/links.ts:670`.
- **traversePaths** — variants `default`. Delegates detailed traversal: BFS C order; outer SELECT * wrapper, l.id AS link_id projection, C order for from/to slugs/sources + link_type/link_id ties.
  Sources: .
- **traversePathsDetailed** — variants `both, both+sourceIds+excludePrivate, default, in, out+sourceId+linkType`. BFS seed/frontier/neighbor C; add l.id AS link_id in out/in/both branches; wrapper SELECT * FROM (SELECT ...) e; C slug/source/type order and link_id final tie. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/links.ts:719`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/links.ts:724`.
### tags — 1 changed/added members, 3 variants

Fixture `test/fixtures/goldens/sql-text/tags.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 3832.

- **getTags** — variants `default, excludePrivate+liveOnly, sourceIds`. SELECT DISTINCT tag -> tag COLLATE "C" AS tag; ORDER BY tag -> tag COLLATE "C". Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/tags.ts:14`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/tags.ts:14`.
### timeline — 4 changed/added members, 10 variants

Fixture `test/fixtures/goldens/sql-text/timeline.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 3893.

- **getLastSeen** — variants `asof+sourceId, default`. Implicit session-zone te.date::timestamptz -> te.date::timestamp AT TIME ZONE UTC; no-asof current_date -> (now() AT TIME ZONE UTC)::date.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/timeline.ts:218`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/timeline.ts:229`.
- **getOnThisDay** — variants `date+sourceIds, default`. effective_date::text -> finite UTC CASE/regexp text; default current_date -> UTC today in month/day/year comparisons.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/timeline.ts:194`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/timeline.ts:205`.
- **getSince** — variants `default, kind+sourceId`. effective_date projection becomes finite UTC CASE/regexp; implicit date midnight ordering becomes UTC midnight.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/timeline.ts:171`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/timeline.ts:182`.
- **getTimelineForDate** — variants `default, excludePrivate, sourceIds+excludePrivate, week+sourceId`. effective_date projection becomes finite UTC CASE/regexp; fallback ordering becomes UTC midnight. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/timeline.ts:147`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/timeline.ts:158`.
### sources — 34 changed/added members, 42 variants

Fixture `test/fixtures/goldens/sql-text/sources.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 4059.

- **advanceSourceCommit** — variants `clearNewest, default, newest`. Exact raw SQL for both branches; normalizer renumbers $3/$2 by occurrence, so golden displays newest_content_at=$2 WHERE id=$3; no SQL change; addition to coverage.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:283`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:203`.
- **advanceSourcePurgeEpoch** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/belief/purge.ts:51`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:618`.
- **advanceSyncCheckpoint** — variants `default`. Not byte-identical: raw repeated $1..$7 statement becomes composed fragment with 12 bound values, adds explicit ::text casts and spaces; default fake captures update plus pinned-mode read after zero changed rows.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/sync-prepare.ts:572`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:301`.
- **countRepoBoundSources** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/readiness.ts:691`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:362`.
- **countSourcePages** — variants `default, includeDeleted`. Exact master count SQL for live/all variants; added fixtures.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:330`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:557`.
- **deleteSourceRecord** — variants `default, expiredArchiveOnly`. Not byte-identical: master reuses $1 through delete+scrub; fragment emits repeated values, twelve driver params; fake returns no deletion, so only first statement captured. Master guards/rehome retained, but no blanket exact-SQL authorization. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/source-delete.ts:59`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:800`.
- **holdPageEmbedding** — variants `default`. Exact master SQL text; exec.run instead of executeRaw changes explicit protocol option/gauge route.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-embedding-budget.ts:143`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:624`.
- **insertSource** — variants `default`. Not byte-identical: master VALUES($1,$2,$3,$4::text::jsonb) with JSON.stringify -> jsonbParam, VALUES($1,$2,$3,$4), exec.run. Requires JSON/driver review, not generic stale pin.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:456`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:710`.
- **isSourceClaimed** — variants `default`. Exact master raw SQL from fallback resolveSyncPersistenceMode; source module comment naming sync-authority.ts without persistence prefix is not used as path evidence.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/sync-authority.ts:51`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:150`.
- **listAllSources** — variants `default`. Existing golden changes ORDER BY id -> id COLLATE "C"; differs master.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/sources.ts:29`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:30`.
- **listQuarantinedSlugs** — variants `default`. Exact master raw query with NOT NOT marker test; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/quarantine.ts:117`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:641`.
- **listSourceIds** — variants `default`. Not byte-identical: adds COLLATE "C".
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/ops/backlinks-paged.ts:46`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:222`.
- **listSourcePathPages** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sync/full.ts:467`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:633`.
- **listSourcePathRows** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:473`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:472`.
- **listSourceRoutingRows** — variants `default`. Existing golden changes ORDER BY id -> id COLLATE "C"; differs master.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/sources.ts:173`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:514`.
- **listStaleSyncSourceIds** — variants `default`. Not byte-identical: adds COLLATE "C" to ORDER BY id; whitespace also compacted.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/advisor/collect-stalled-jobs.ts:44`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:331`.
- **lockAllSourceRows** — variants `share, update`. Exact master update lock SQL; share equivalent at persistence/skill-activation.ts:56; added fixtures.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/deactivation.ts:299`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:244`.
- **lockSourceForUpdate** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/coordinator.ts:652`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:137`.
- **readFirstSourceId** — variants `default`. Not byte-identical: adds id COLLATE "C" before LIMIT 1.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/doctor/checks/origin-twins.ts:35`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:235`.
- **readLiveIdentityHolders** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:331`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:669`.
- **readPageIdentity** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:368`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:551`.
- **readPageSizeRows** — variants `default, slugs`. Not byte-identical: ORDER BY p.slug -> p.slug COLLATE "C" for both all/slugs variants.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-embedding-budget.ts:376`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:582`.
- **readReasonPurgeTombstones** — variants `default, pair`. Default exactly matches ordered repair read; pair projects commit_sha,path whereas master page-state/versions.ts:29 projects SELECT 1, so pair not byte-identical.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/repair/purged-change-reasons.ts:66`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:596`.
- **readRenameIdentityRows** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:319`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:655`.
- **readSoleSourceId** — variants `default`. Exact master raw SQL, no collation (single-result decision); added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/context/corpus-source.ts:250`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:228`.
- **readSourceChunkerVersion** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:358`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:156`.
- **readSourceDeleteImpact** — variants `default`. Captured default only source lookup because fake supplies zero rows, exactly old lookup text. Do not infer full-method equivalence: typed combines counts/probes into SELECT subqueries+to_regclass, while master separate counts+information_schema probe; exec.run changes route.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/destructive-guard.ts:184`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:828`.
- **readSourceLastCommit** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/drift-classify.ts:514`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:194`.
- **readSourcesNotReadable** — variants `default, factsFloor`. Not byte-identical: master reuses $1 for ids in all clauses; fragment repeats same data as $1/$2(default) or $1/$2/$3(factsFloor). Semantics may agree, but literal identity fails. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-not-readable.ts:53`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:686`.
- **renameSource** — variants `default`. Exact master SQL text; route exec.run instead of executeRaw and return affectedRows vs caller ignored result.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sources.ts:1116`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:101`.
- **setSourceChunkerVersion** — variants `default`. Exact master raw SQL; added fixture (other managed callers use differing placeholder order).
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:372`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:162`.
- **writeReasonPurgeTombstones** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/purge-reasons.ts:63`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:606`.
- **writeSourceSyncHeartbeat** — variants `default`. Exact master raw SQL; added fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sync/preflight.ts:196`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:173`.
- **writeSourceUpstreamObservation** — variants `default`. Same original raw SQL placeholders/data, golden canonicalizes repeated references by occurrence. New helper indentation changes raw textSha256 vs original caller; no previous fixture.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-upstream.ts:82`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:189`.
### chunks — 5 changed/added members, 13 variants

Fixture `test/fixtures/goldens/sql-text/chunks.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 4722.

- **getChunkPage** — variants `default, sourceIds+excludePrivate`. Delegates getChunks; ORDER BY document order appends p.source_id COLLATE "C" tie-break. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/chunks.ts:479`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/chunks.ts:481`.
- **getChunks** — variants `default, excludePrivate, includeEmbedding, includeUnsealed, requireSafeChunks, sourceIds`. ORDER BY document order appends p.source_id COLLATE "C". Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/chunks.ts:415`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/chunks.ts:415`.
- **listEmbeddingStateRows** — variants `default, sourceIds`. ORDER BY r.state,r.source_id,r.slug gains C on all three. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/chunks.ts:1026`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/chunks.ts:1004`.
- **sealChunks** — variants `default, expectedRevision`. Canonical revision snapshot gains C aggregate/source ordering and explicit FACT_SPACE_CLASS.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/chunks.ts:1067`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/chunks.ts:1045`.
- **upsertChunks** — variants `expectedRevision`. expectedRevision canonical snapshot gains C aggregate/source order and explicit FACT_SPACE_CLASS.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:148`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:86`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:87`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/chunks.ts:1057`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/chunks.ts:1035`.
### facts — 5 changed/added members, 8 variants

Fixture `test/fixtures/goldens/sql-text/facts.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 4937.

- **discoverOntologyDimensions** — variants `default, sourceIds`. PostgresEngine ORDER BY entities DESC, dimension -> dimension COLLATE "C".
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:2544`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:4346`.
- **findCandidateDuplicates** — variants `embedding`. Embedding arm becomes inner HNSW distance-only ORDER/LIMIT + outer ORDER BY q.embedding <=> same vector,q.id; SQL/returned tie order changed.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/facts.ts:603`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/facts.ts:605`.
- **findOntologyConflicts** — variants `default, sourceIds+excludePrivate`. PostgresEngine ORDER BY entity_slug, dimension gains C on both. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:2557`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:4366`.
- **getFactsHealth** — variants `default`. Top entity frequency query count DESC/entity_slug ASC gains C.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/facts.ts:767`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/facts.ts:776`.
- **getOntology** — variants `default, sourceIds+excludePrivate`. DISTINCT ON (dimension) and ORDER BY dimension both gain COLLATE "C". Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:2517`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:4319`.
### salience — 3 changed/added members, 11 variants

Fixture `test/fixtures/goldens/sql-text/salience.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 5073.

- **findAnomalies** — variants `default, sourceId, sourceIds`. Tag/type today cohort array_agg(DISTINCT p.slug) -> array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C"). Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/salience.ts:362`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/salience.ts:362`.
- **getRecentSalience** — variants `default, slugPrefix+sourceId+recency, sourceIds`. ORDER BY score DESC,p.source_id ASC,p.slug ASC gains C on source+slug. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/salience.ts:106`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/salience.ts:106`.
- **listEnrichCandidates** — variants `default, owner-contact, owner-contact-no-owner, sourceId, sourceIds+reenrich`. ENRICH_ORDER_SQL ties for inbound-links/owner-contact and other branches gain source+slug C collation. Long SQL display elided in census; use full source diff.
  Sources: `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/salience.ts:126`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/salience.ts:126`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/types.ts:632`; `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/types.ts:632`.
### code-edges — 1 changed/added members, 1 variants

Fixture `test/fixtures/goldens/sql-text/code-edges.json`; first-cut log `/var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_engine-sql-sql-text.test.ts.log` starting line 5292.

- **clearCodeEdgesLeavingChunks** — variants `default`. New fixture, previously absent. Three SQL strings exactly match original master code-chunks.ts:29-31; helper uses exec.run instead of master executeRaw (separate driver route decision).
  Sources: `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/code-edges.ts:74`; `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/code-chunks.ts:29`.

## Classification and driver detail

Classification generator: `72d115ef232ad86ee825659ed41d651aaa8a0645:test/helpers/postgres-engine-sql-cases.ts:112-601` versus `b545282377dbd48bb3f55aa33d365bc1ea3e485e:test/helpers/postgres-engine-sql-cases.ts:209-2103`; source additions verified in full e3/a555 diffs. This golden stores labels and property names, not SQL. A SQL byte-match rule cannot authorize its wholesale inventory refresh.

Driver generator: unchanged `test/helpers/sql-text-normalizer.ts:driverFacts`; first-cut additions to `SQL_CASES` at `b545282377dbd48bb3f55aa33d365bc1ea3e485e:test/helpers/postgres-engine-sql-cases.ts:2479-2528` (source helpers) and clearCodeEdgesLeavingChunks. Every `_driver` delta is a newly covered case (old value absent), not a previously pinned case whose route changed.

Original master `PostgresEngine.runUnsafe` at `72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:3519-3524` already defaults prepare true. Do not falsely claim executeRaw is unprepared. Its default has no explicit simple option; dialect query/run passes simple:false and engine executor.executeRaw wraps raw gauge (`b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/dialect-postgres.ts:69-85`). Code-edge/rename/embedding-hold/insert-source/read-impact `exec.run` bypasses that raw-gauge route.

### Exact code-edge SQL-only match

`72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/code-chunks.ts:29-31` and `b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/code-edges.ts:77-79`:
```sql
DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY($1::int[])
DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY($1::int[])
UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY($1::int[])
```
These statements have no indentation/placeholder-shape discrepancy. The golden addition is valid SQL-only evidence; approving the prerequisite-owned fixture/driver change is a separate decision.

## Hypotheses evaluated

- **DISCARDED: Inherited failures on exact master.** Census exact master suite passes 15/15; all five cuts fail identical 11 case names.
- **DISCARDED: Sandbox locale/timezone/database causes fake harness failure.** Suite uses fake Postgres SQL; SQL and driver captured output differences correspond to committed source changes. UTC/C code intends to remove real backend environmental variation, but current red is text drift, not a local database failure.
- **DISCARDED: Part7-1 b545 or preservation merge is origin of all changed SQL.** git diff/show e3 introduces all domain SQL changes and fixture additions; a555 adds 48 classification members. Preservation merge changes no remaining domain SQL; facts pin update only getEntityHistory, not failing members.
- **DISCARDED: All 11 are safe own-part7 stale pins.** These are pre-existing EO8 goldens. Eight SQL domains materially differ original master caller SQL; classification is expanded inventory; _driver is expanded coverage. Code-edge three SQL strings match but route changed and baseline is prerequisite-owned.
- **ACCEPTED: Prerequisite behavior + coverage expansion left older EO8 pins.** Exact e3 source hunks add C collations, total tie orders, UTC serialization and FACT_SPACE_CLASS + added source/code-edge fixtures without updating corresponding goldens; a555 adds inventory entries. Every changed method+variant is recorded here.
- **DISCARDED: A normalizer change alone caused deltas.** git diff master..first test/helpers/sql-text-normalizer.ts and engine-sql/{fragment,executor,dialect-postgres}.ts is empty; normalizer still canonicalizes placeholder occurrence, collapses display whitespace, and preserves SHA of pre-collapse canonical text.

## Untruncated original-master/cut implementation comparisons

All coordinates refer to the supplied immutable commit, never the moving shared checkout. Full excerpts cover delegated canonical SQL, original raw source caller statements and changed helpers.

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/snapshot.ts:104-125
```typescript
  const rows = await query<Record<string, unknown>>(`WITH chosen AS (
    SELECT p.*${opts?.requireUnambiguous ? ', count(*) OVER () AS snapshot_matches' : ''} FROM ${candidates}
    ORDER BY (p.slug=$1) DESC, (p.source_id=$${params.length}) DESC, p.source_id ASC LIMIT 1
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, wd.snapshot_global_purges,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',w.withdrawn_at)
      ORDER BY w.visibility,w.fact_hash) FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN (${opts?.excludePrivate ? "'world'" : "'private','world'"}) AND subject IN ('*',p.slug)
        GROUP BY visibility,fact_hash) w), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
        ORDER BY x.visibility,x.fact_hash) FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          ${opts?.excludePrivate ? "AND visibility='world'" : ''} GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g WHERE g.source_id=p.source_id AND g.subject='*'
        ${opts?.excludePrivate ? "AND g.visibility='world'" : ''}) AS snapshot_global_purges) wd`, params);
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-state/snapshot.ts:146-167
```typescript
  const rows = await query<Record<string, unknown>>(`WITH chosen AS (
    SELECT p.*${opts?.requireUnambiguous ? ', count(*) OVER () AS snapshot_matches' : ''} FROM ${candidates}
    ORDER BY (p.slug=$1) DESC, (p.source_id=$${params.length}) DESC, p.source_id COLLATE "C" ASC LIMIT 1
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag COLLATE "C") FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, wd.snapshot_global_purges,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',w.withdrawn_at)
      ORDER BY w.visibility COLLATE "C",w.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN (${opts?.excludePrivate ? "'world'" : "'private','world'"}) AND subject IN ('*',p.slug)
        GROUP BY visibility,fact_hash) w), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
        ORDER BY x.visibility COLLATE "C",x.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          ${opts?.excludePrivate ? "AND visibility='world'" : ''} GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g WHERE g.source_id=p.source_id AND g.subject='*'
        ${opts?.excludePrivate ? "AND g.visibility='world'" : ''}) AS snapshot_global_purges) wd`, params);
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-snapshot-batch.ts:77-106
```typescript
    LEFT JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND ($4::boolean OR p.deleted_at IS NULL)
  ), chosen AS (
    SELECT w.batch_n, w.batch_slug, w.batch_source_id, p.* FROM wanted w LEFT JOIN pages p ON p.id = w.batch_page_id
    WHERE w.batch_n = 1 OR w.batch_prior_bytes < $3
  ), source_wide AS MATERIALIZED (
    SELECT source_id, visibility, fact_hash, min(withdrawn_at) AS withdrawn_at FROM fact_withdrawals
    WHERE subject='*' AND source_id IN (SELECT source_id FROM chosen WHERE id IS NOT NULL) GROUP BY source_id, visibility, fact_hash
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, wd.snapshot_global_purges,
    CASE WHEN p.batch_n=(SELECT min(c.batch_n) FROM chosen c WHERE c.source_id=p.source_id) THEN (SELECT jsonb_agg(jsonb_build_object(
      'visibility',g.visibility,'fact_hash',g.fact_hash,'withdrawn_at',g.withdrawn_at) ORDER BY g.visibility,g.fact_hash) FROM source_wide g
      WHERE g.source_id=p.source_id) END AS snapshot_source_withdrawals,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM source_wide g WHERE g.source_id=p.source_id) AS source_wide,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',LEAST(w.withdrawn_at,g.withdrawn_at))
      ORDER BY w.visibility,w.fact_hash) FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN ('private','world') AND subject=p.slug
        GROUP BY visibility,fact_hash) w LEFT JOIN source_wide g ON g.source_id=p.source_id AND g.visibility=w.visibility AND g.fact_hash=w.fact_hash), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
        ORDER BY x.visibility,x.fact_hash) FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g
        WHERE g.source_id=p.source_id AND g.subject='*') AS snapshot_global_purges) wd
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/page-snapshot-batch.ts:78-107
```typescript
    LEFT JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND ($4::boolean OR p.deleted_at IS NULL)
  ), chosen AS (
    SELECT w.batch_n, w.batch_slug, w.batch_source_id, p.* FROM wanted w LEFT JOIN pages p ON p.id = w.batch_page_id
    WHERE w.batch_n = 1 OR w.batch_prior_bytes < $3
  ), source_wide AS MATERIALIZED (
    SELECT source_id, visibility, fact_hash, min(withdrawn_at) AS withdrawn_at FROM fact_withdrawals
    WHERE subject='*' AND source_id IN (SELECT source_id FROM chosen WHERE id IS NOT NULL) GROUP BY source_id, visibility, fact_hash
  ) SELECT p.*,
    (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag COLLATE "C") FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
    wd.snapshot_withdrawals, wd.snapshot_global_purges,
    CASE WHEN p.batch_n=(SELECT min(c.batch_n) FROM chosen c WHERE c.source_id=p.source_id) THEN (SELECT jsonb_agg(jsonb_build_object(
      'visibility',g.visibility,'fact_hash',g.fact_hash,'withdrawn_at',g.withdrawn_at) ORDER BY g.visibility COLLATE "C",g.fact_hash COLLATE "C") FROM source_wide g
      WHERE g.source_id=p.source_id) END AS snapshot_source_withdrawals,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
      FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
    FROM chosen p
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM source_wide g WHERE g.source_id=p.source_id) AS source_wide,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',LEAST(w.withdrawn_at,g.withdrawn_at))
      ORDER BY w.visibility COLLATE "C",w.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
        FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN ('private','world') AND subject=p.slug
        GROUP BY visibility,fact_hash) w LEFT JOIN source_wide g ON g.source_id=p.source_id AND g.visibility=w.visibility AND g.fact_hash=w.fact_hash), '[]'::jsonb)
      || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
        ORDER BY x.visibility COLLATE "C",x.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
          FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
          GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
      (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g
        WHERE g.source_id=p.source_id AND g.subject='*') AS snapshot_global_purges) wd
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:2517-2581
```typescript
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
      SELECT DISTINCT ON (dimension)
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
      ORDER BY dimension, valid_from DESC NULLS LAST, confidence DESC, id DESC`;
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
      GROUP BY dimension ORDER BY entities DESC, dimension`;
    return rows.map((r) => ({ dimension: r.dimension, entities: Number(r.entities), observations: Number(r.observations) }));
  }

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
      ORDER BY entity_slug, dimension`;
    return rows.map((r) => ({ entity_slug: r.entity_slug, dimension: r.dimension, values: r.values }));
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/postgres-engine.ts:4319-4390
```typescript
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
  }

  // The ontology re-key and repair statements (engine-sql/ontology-repair.ts).
  listRekeyLosers(sourceId: string, move: ontologyRepairImpl.RekeyMove) { return ontologyRepairImpl.listRekeyLosers(this.executeRaw.bind(this), sourceId, move); }
  repointSupersededToKept(ids: number[], keeps: number[]) { return ontologyRepairImpl.repointSupersededToKept(this.executeRaw.bind(this), ids, keeps); }
  clearOntologySlots(ids: number[]) { return ontologyRepairImpl.clearOntologySlots(this.executeRaw.bind(this), ids); }
  deleteRekeyLosers(ids: number[]) { return ontologyRepairImpl.deleteRekeyLosers(this.executeRaw.bind(this), ids); }
  restoreOntologyFact(row: ontologyRepairImpl.OntologyFactRestore) { return ontologyRepairImpl.restoreOntologyFact(this.executeRaw.bind(this), row); }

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

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/code-chunks.ts:24-35
```typescript
export async function installCodeChunkEdges(engine: BrainEngine, slug: string, sourceId: string,
  prepared: Awaited<ReturnType<typeof prepareCodeChunks>>): Promise<void> {
  const stored = await engine.getChunks(slug, { sourceId, includeUnsealed: true });
  if (!stored.length) return;
  const ids = stored.map(c => c.id);
  await engine.executeRaw('DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY($1::int[])', [ids]);
  await engine.executeRaw('DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY($1::int[])', [ids]);
  await engine.executeRaw('UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY($1::int[])', [ids]);
  const ranges = stored.map(c => ({ id: c.id, startLine: c.start_line ?? 1,
    endLine: c.end_line ?? 1, symbol_name_qualified: c.symbol_name_qualified }));
  const edges = mapCodeEdges(prepared.edges, prepared.content, ranges, sourceId);
  if (edges.length) await engine.addCodeEdges(edges);
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/code-edges.ts:69-80
```typescript
 * Drops the edges that LEAVE these chunks (both tables) and clears their `edges_backfilled_at`, so a page's chunks can take
 * freshly extracted edges (`installCodeChunkEdges`, code-chunks.ts). Unlike `deleteCodeEdgesForChunks` it keeps the
 * edges other pages' chunks hold that point AT these chunks. The three statements are the ones `installCodeChunkEdges` ran
 * through `executeRaw`, unchanged (`test/embed-stale-sql-pin.test.ts`).
 */
export async function clearCodeEdgesLeavingChunks(exec: SqlExecutor, chunkIds: number[]): Promise<void> {
    if (chunkIds.length === 0) return;
    (await exec.run(sqlFragment`DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
    (await exec.run(sqlFragment`UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY(${chunkIds}::int[])`)).rows;
  }

```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/origin-guard.ts:160-165
```typescript
/** Every soft-deleted page `restorePage(slug, opts)` would revive, guarded (a restore without a source revives the slug in every source). */
export async function assertRevivalUnclaimed(tx: BrainEngine, slug: string, sourceId?: string): Promise<void> {
  const rows = await tx.executeRaw<{ id: number; source_id: string }>(
    'SELECT id, source_id FROM pages WHERE slug=$1 AND deleted_at IS NOT NULL AND ($2::text IS NULL OR source_id=$2) ORDER BY source_id', [slug, sourceId ?? null]);
  for (const row of rows) await assertOriginUnclaimed(tx, { sourceId: row.source_id, pageId: Number(row.id), revive: true });
}
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/write-guards.ts:34-42
```typescript
/** A soft-deleted page a restore of its slug would revive. */
export interface RevivalPageRow { id: number; source_id: string }

// moved from persistence/origin-guard.ts assertRevivalUnclaimed unchanged
const REVIVAL_PAGES_SQL = 'SELECT id, source_id FROM pages WHERE slug=$1 AND deleted_at IS NOT NULL AND ($2::text IS NULL OR source_id=$2) ORDER BY source_id COLLATE "C"';

/** The soft-deleted pages with `slug` (of `sourceId` only, when given), by source id in byte order. */
export async function listRevivalPages(exec: LegacyUnscopedRead, slug: string, sourceId: string | null): Promise<RevivalPageRow[]> {
  return exec.executeRaw<RevivalPageRow>(REVIVAL_PAGES_SQL, [slug, sourceId]);
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/source-delete.ts:50-98
```typescript
export async function deleteSourceRow(
  engine: Pick<BrainEngine, 'executeRaw'>,
  id: string,
  opts: { expiredArchiveOnly?: boolean } = {},
): Promise<boolean> {
  const expired = opts.expiredArchiveOnly
    ? `AND ${EXPIRED_ARCHIVE_SQL}`
    : '';
  const rows = await engine.executeRaw<{ id: string | null; stranded: number }>(
    `WITH rehomed AS (${rehomeNeedsRederiveSql('$1')}),
       stranded AS (SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND NOT ${PAGES_CASCADE_SQL}),
       gone AS (DELETE FROM sources WHERE id = $1 ${expired} AND (SELECT n FROM stranded) = 0 RETURNING id, incarnation),
       unbound AS (DELETE FROM persistence_source_bindings b USING gone
                    WHERE b.source_id = gone.id AND b.source_incarnation = gone.incarnation),
       cursors AS (DELETE FROM op_checkpoints c USING gone
                    WHERE c.op = 'managed-sync' AND c.completed_keys->0->>'sourceId' = gone.id),
       ${removedSourceScrubCtes('EXISTS (SELECT 1 FROM gone)')}
     SELECT id, 0 AS stranded FROM gone
     UNION ALL SELECT NULL, n FROM stranded WHERE n > 0 AND EXISTS (SELECT 1 FROM sources WHERE id = $1 ${expired})`,
    [id],
  );
  const stranded = rows.find(row => row.id === null);
  if (stranded) throw sourcePagesRemain(id, Number(stranded.stranded));
  if (!rows.length) return false;
  await scrubCapturedSource(engine, id); // the cascade's capture images hold the pages' bodies (shadow write capture)
  await engine.executeRaw(`WITH ${removedSourceScrubCtes('NOT EXISTS (SELECT 1 FROM sources WHERE id = $1)')} SELECT 1`, [id]);
  return true;
}

/**
 * #9068: CTEs that remove what names a removed source's pages outside a foreign key, for source `$1`, each only
 * when `gate` holds: the source's retrieval_event_pages, retrieval_event_links, retrieval_feedback and
 * context_volunteer_events rows, and each eval candidate's captured slugs that no other source the candidate covers
 * still has a page for (retrieval_weights and mention_gazetteer_entries cascade from sources). #9146: also the
 * source's core_edit_notices and write_gate_holds with the holds' receipts (take_proposals, open_loops, page_aliases,
 * slug_aliases and slug_rename_history cascade from sources). Every removal runs
 * them in the statement that deletes the sources row (gated on that delete), so the source and those rows go
 * together, then again in a later statement: that statement reads past a feedback write or eval capture that held one
 * of the source's page rows while the delete waited for it (a later one finds no page).
 */
export function removedSourceScrubCtes(gate: string): string {
  const deletes = ['retrieval_event_pages', 'retrieval_event_links', 'retrieval_feedback', 'context_volunteer_events', 'core_edit_notices']
    .map(table => `scrub_${table} AS (DELETE FROM ${table} WHERE source_id = $1 AND ${gate})`);
  const holds = [`scrub_write_gate_holds AS (DELETE FROM write_gate_holds WHERE source_id = $1 AND ${gate} RETURNING id::text AS id)`,
    `scrub_write_gate_receipts AS (DELETE FROM write_gate_receipts r USING scrub_write_gate_holds h WHERE r.target_table = 'write_gate_holds' AND r.target_id = h.id)`];
  const elsewhere = (slug: string) => `EXISTS (SELECT 1 FROM pages pg WHERE pg.slug = ${slug} AND pg.source_id = ANY(c.source_ids) AND pg.source_id <> $1)`;
  return [...deletes, ...holds, `scrub_eval_candidates AS (UPDATE eval_candidates c
      SET retrieved_slugs = ARRAY(SELECT u.s FROM unnest(c.retrieved_slugs) WITH ORDINALITY AS u(s, n) WHERE ${elsewhere('u.s')} ORDER BY u.n)
      WHERE $1 = ANY(c.source_ids) AND EXISTS (SELECT 1 FROM unnest(c.retrieved_slugs) AS r(s) WHERE NOT ${elsewhere('r.s')}) AND ${gate})`].join(',\n       ');
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/destructive-guard.ts:178-246
```typescript
export async function assessDestructiveImpact(
  engine: BrainEngine,
  sourceId: string,
): Promise<DestructiveImpact | null> {
  // Fetch source metadata
  const sources = await engine.executeRaw<{ id: string; name: string }>(
    `SELECT id, name FROM sources WHERE id = $1`,
    [sourceId],
  );
  if (sources.length === 0) return null;

  const src = sources[0];

  // Count pages
  const pageRows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1`,
    [sourceId],
  );
  const pageCount = pageRows[0]?.n ?? 0;

  // Count chunks
  const chunkRows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1`,
    [sourceId],
  );
  const chunkCount = chunkRows[0]?.n ?? 0;

  // Count embeddings (chunks with non-null embedding vectors)
  const embedRows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1 AND cc.embedding IS NOT NULL`,
    [sourceId],
  );
  const embeddingCount = embedRows[0]?.n ?? 0;

  // Count files in storage (if any). PGLite has no `files` table — that
  // surface is Postgres-only (CLAUDE.md: "No files table" for PGLite). Probe
  // the table existence via information_schema so this works on both engines.
  let fileCount = 0;
  const filesTableRows = await engine.executeRaw<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'files'
     ) AS exists`,
  );
  if (filesTableRows[0]?.exists) {
    const fileRows = await engine.executeRaw<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM files WHERE source_id = $1`,
      [sourceId],
    );
    fileCount = fileRows[0]?.n ?? 0;
  }

  // cathedral-6: count hot-memory facts. A revoked agent's workspace can
  // hold facts with zero pages — those are data at risk, not "no data".
  // Tolerant of a pre-v0.31 brain without the facts table (same degrade
  // posture as clientsReferencingSource).
  let factCount = 0;
  try {
    const factRows = await engine.executeRaw<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM facts WHERE source_id = $1`,
      [sourceId],
    );
    factCount = factRows[0]?.n ?? 0;
  } catch (e) {
    if (!isMissingSchemaObject(e, 'table', 'facts')) throw e;
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:800-848
```typescript
export async function deleteSourceRecord(exec: SqlExecutor, id: string, opts: { expiredArchiveOnly?: boolean } = {}): Promise<SourceDeleteResult> {
  const expired = opts.expiredArchiveOnly ? sqlFragment`AND ${trustedSql(EXPIRED_ARCHIVE_SQL)}` : sqlFragment``;
  const { rows } = await exec.run<{ id: string | null; stranded: number }>(sqlFragment`
    WITH rehomed AS (${trustedSql(rehomeNeedsRederiveSql('$1'))}),
       stranded AS (SELECT count(*)::int AS n FROM pages WHERE source_id = ${id} AND NOT ${trustedSql(PAGES_CASCADE_SQL)}),
       gone AS (DELETE FROM sources WHERE id = ${id} ${expired} AND (SELECT n FROM stranded) = 0 RETURNING id, incarnation),
       unbound AS (DELETE FROM persistence_source_bindings b USING gone
                    WHERE b.source_id = gone.id AND b.source_incarnation = gone.incarnation),
       cursors AS (DELETE FROM op_checkpoints c USING gone
                    WHERE c.op = 'managed-sync' AND c.completed_keys->0->>'sourceId' = gone.id),
       ${removedSourceScrubCtes(id, sqlFragment`EXISTS (SELECT 1 FROM gone)`)}
     SELECT id, 0 AS stranded FROM gone
     UNION ALL SELECT NULL, n FROM stranded WHERE n > 0 AND EXISTS (SELECT 1 FROM sources WHERE id = ${id} ${expired})`);
  const stranded = rows.find(row => row.id === null);
  if (stranded) return { deleted: false, stranded: Number(stranded.stranded) };
  if (!rows.length) return { deleted: false, stranded: 0 };
  await exec.run(sqlFragment`WITH ${removedSourceScrubCtes(id, sqlFragment`NOT EXISTS (SELECT 1 FROM sources WHERE id = ${id})`)} SELECT 1`);
  return { deleted: true, stranded: 0 };
}

/** The counts a source delete would remove (`sources remove` preview); null for an unknown source. */
export interface SourceDeleteImpact { id: string; name: string; pages: number; chunks: number; embeddings: number; files: number; facts: number }

/**
 * One source's id and name with the rows a delete would remove: pages (soft-deleted ones too), their chunks, the
 * chunks with an embedding, its files (0 on a brain without the `files` table) and its facts (0 on a brain from
 * before the `facts` table). Null for an unknown source.
 */
export async function readSourceDeleteImpact(exec: LegacyUnscopedRead, sourceId: string): Promise<SourceDeleteImpact | null> {
  const [src] = (await exec.run<{ id: string; name: string }>(sqlFragment`SELECT id, name FROM sources WHERE id = ${sourceId}`)).rows;
  if (!src) return null;
  const [counts] = (await exec.run<{ pages: number; chunks: number; embeddings: number }>(
    // chunk-visibility-ok: a source delete removes every chunk row of its pages, staged and retired ones too
    sqlFragment`SELECT (SELECT COUNT(*)::int FROM pages WHERE source_id = ${sourceId}) AS pages,
            (SELECT COUNT(*)::int FROM content_chunks cc JOIN pages p ON cc.page_id = p.id WHERE p.source_id = ${sourceId}) AS chunks,
            (SELECT COUNT(*)::int FROM content_chunks cc JOIN pages p ON cc.page_id = p.id
              WHERE p.source_id = ${sourceId} AND cc.embedding IS NOT NULL) AS embeddings`,
  )).rows;
  const [probe] = (await exec.run<{ files: boolean; facts: boolean }>(
    sqlFragment`SELECT to_regclass('public.files') IS NOT NULL AS files, to_regclass('public.facts') IS NOT NULL AS facts`,
  )).rows;
  const count = async (fragment: SqlFragment) => Number((await exec.run<{ n: number }>(fragment)).rows[0]?.n ?? 0);
  return {
    id: src.id, name: src.name,
    pages: Number(counts?.pages ?? 0), chunks: Number(counts?.chunks ?? 0), embeddings: Number(counts?.embeddings ?? 0),
    files: probe?.files ? await count(sqlFragment`SELECT COUNT(*)::int AS n FROM files WHERE source_id = ${sourceId}`) : 0,
    facts: probe?.facts ? await count(sqlFragment`SELECT COUNT(*)::int AS n FROM facts WHERE source_id = ${sourceId}`) : 0,
  };
}
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/sync-prepare.ts:687-697
```typescript
  // #5522: an overtaken run accepts a source another cursor already checkpointed at this exact target.
  // #6694: at the repository root both slug modes give the same slugs, so the checkpoint keeps whichever mode the source pins.
  const emptyScope = emptySyncScope(root, syncGitTopLevel(root, p.runId));
  const changed = await tx.executeRaw(`UPDATE sources SET last_commit=$3,last_sync_at=now(),
    config=jsonb_set(${SOURCE_CONFIG_OBJECT_SQL},'{slug_root_mode}',to_jsonb(CASE WHEN $7::boolean THEN COALESCE(config->>'slug_root_mode',$5::text) ELSE $5::text END)),
    newest_content_at=(SELECT MAX(updated_at) FROM pages WHERE source_id=$1 AND deleted_at IS NULL)
    WHERE id=$1 AND incarnation=$2::uuid AND (last_commit IS NOT DISTINCT FROM $4 OR ($6::boolean AND last_commit=$3))
    AND ($7::boolean OR config->>'slug_root_mode' IS NULL OR config->>'slug_root_mode'=$5) RETURNING id`,
  [row.source_id, row.source_incarnation, settled ? p.target : p.from, p.from, p.slugMode, p.overtaken === true, emptyScope]);
  const pinned = !changed.length && !emptyScope ? await pinnedSlugModeMismatch(tx, row.source_id, row.source_incarnation, p.slugMode) : null;
  if (pinned) throw syncPublicationRefusal('slug_root_mode_mismatch', `The source pins slug_root_mode=${pinned}, but this sync ran under ${p.slugMode}.`, row, p, slugModeMismatchCause(row.source_id, pinned, p.slugMode));
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:301-319
```typescript
export async function advanceSyncCheckpoint(exec: SqlExecutor, input: SyncCheckpointAdvance): Promise<{ advanced: boolean; pinnedSlugMode: string | null }> {
  const { rows: changed } = await exec.run<{ id: string }>(advanceSyncCheckpointFragment(input));
  if (changed.length > 0) return { advanced: true, pinnedSlugMode: null };
  if (input.keepPinnedSlugMode) return { advanced: false, pinnedSlugMode: null };
  const [row] = await exec.executeRaw<{ mode: string | null }>(PINNED_SLUG_MODE_SQL, [input.sourceId, input.incarnation]);
  return { advanced: false, pinnedSlugMode: row?.mode != null && row.mode !== input.slugMode ? row.mode : null };
}

const PINNED_SLUG_MODE_SQL = "SELECT config->>'slug_root_mode' AS mode FROM sources WHERE id = $1 AND incarnation = $2::uuid";
function advanceSyncCheckpointFragment(input: SyncCheckpointAdvance): SqlFragment {
  return sqlFragment`
    UPDATE sources SET last_commit = ${input.commit}, last_sync_at = now(),
      config = jsonb_set(${trustedSql(SOURCE_CONFIG_OBJECT_SQL)}, '{slug_root_mode}',
        to_jsonb(CASE WHEN ${input.keepPinnedSlugMode}::boolean THEN COALESCE(config->>'slug_root_mode', ${input.slugMode}::text) ELSE ${input.slugMode}::text END)),
      newest_content_at = (SELECT MAX(updated_at) FROM pages WHERE source_id = ${input.sourceId} AND deleted_at IS NULL)
    WHERE id = ${input.sourceId} AND incarnation = ${input.incarnation}::uuid
      AND (last_commit IS NOT DISTINCT FROM ${input.from}::text OR (${input.acceptAtCommit}::boolean AND last_commit = ${input.commit}))
      AND (${input.keepPinnedSlugMode}::boolean OR config->>'slug_root_mode' IS NULL OR config->>'slug_root_mode' = ${input.slugMode})
    RETURNING id`;
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:479-487
```typescript
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config)
         VALUES ($1, $2, $3, $4::text::jsonb)`,
    [opts.id, opts.name ?? opts.id, choice.dir, JSON.stringify(kind === 'published-works'
      ? (await import('./published-works/source-add.ts')).publishedWorksSourceConfig(pwOpts!, choice, opts.federated, false)
      : kind === 'apple-contacts'
      ? (await import('./apple-contacts/source-add.ts')).appleContactsSourceConfig(opts.appleContacts!, choice, opts.federated)
      : kind === 'slack' ? slackSourceConfig(opts.slack!, choice, opts.federated, false)
      : meetingsSourceConfig(opts.meetings!, choice, opts.federated, false))],
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/sources.ts:707-715
```typescript
 * Inserts one source row. A taken id or name throws the table's unique-key error and writes nothing. The config binds
 * through jsonbParam, never a JSON.stringify'd string into `::jsonb` (postgres.js would double-encode it).
 */
export async function insertSource(exec: SqlExecutor, row: SourceInsert): Promise<void> {
  await exec.run(sqlFragment`
    INSERT INTO sources (id, name, local_path, config)
         VALUES (${row.id}, ${row.name}, ${row.local_path}, ${jsonbParam(row.config)})
  `);
}
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/postgres-engine.ts:3519-3524
```typescript
        // #5984: parameterized statements default to named prepared statements, as tagged templates do.
        // postgres.js ANDs this with the connection option, so a PgBouncer transaction pooler
        // (`prepare: false`) stays unprepared; elsewhere a repeat costs one round trip instead of a
        // describe round trip plus an execute round trip.
        const driverOpts = { cancelFence: !!signal, prepare: opts?.prepare ?? true, ...(opts?.simple === undefined ? {} : { simple: opts.simple }) };
        pending = conn.unsafe(sql, params as Parameters<typeof conn.unsafe>[1], driverOpts);
```

### b545282377dbd48bb3f55aa33d365bc1ea3e485e:src/core/engine-sql/dialect-postgres.ts:69-85
```typescript
export function postgresExecutor(conn: PgConn, deps: PostgresExecutorDeps): SqlExecutor {
  const query = async <R = Row>(sql: string, params?: readonly unknown[], opts?: QueryOpts): Promise<ExecResult<R>> =>
    envelope<R>(await deps.runUnsafe<R>(conn, sql, bind(conn, params), { signal: opts?.signal, prepare: true, simple: false }));
  return {
    dialect: 'postgres',
    capabilities: POSTGRES_CAPABILITIES,
    query,
    run<R = Row>(fragment: SqlFragment, opts?: QueryOpts) {
      const { text, params } = renderFragment(fragment);
      return query<R>(text, params, opts);
    },
    async executeRaw<R = Row>(sql: string, params?: unknown[], opts?: QueryOpts): Promise<R[]> {
      deps.gauge.acquire('raw');
      try {
        return await deps.runUnsafe<R>(conn, sql, params, opts);
      } finally {
        deps.gauge.release('raw');
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:280-291
```typescript
          ? null
          : new Date(newestContentEpochMs).toISOString();
        await engine.executeRaw(
          `UPDATE sources SET last_commit = $1, last_sync_at = now(), newest_content_at = $3 WHERE id = $2`,
          [value, sourceId, iso],
        );
      } else {
        await engine.executeRaw(
          `UPDATE sources SET last_commit = $1, last_sync_at = now() WHERE id = $2`,
          [value, sourceId],
        );
      }
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/belief/purge.ts:48-59
```typescript

/** The source's purge counter, incremented in the purge transaction; payloads prepared under an older epoch are refused. */
export async function bumpPurgeEpoch(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<number> {
  const [row] = await tx.executeRaw<{ purge_epoch: string | number }>('UPDATE sources SET purge_epoch = purge_epoch + 1 WHERE id = $1 RETURNING purge_epoch', [sourceId]);
  return Number(row?.purge_epoch ?? 0);
}

export async function sourceHasBeliefEvents(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<boolean> {
  const [row] = await tx.executeRaw<{ present: boolean }>('SELECT EXISTS (SELECT 1 FROM belief_events WHERE source_id = $1) AS present', [sourceId]);
  return row?.present === true;
}

```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/sync-prepare.ts:569-580
```typescript
  const stamp = p.stamp!;
  if (stamp.configured) {
    const emptyScope = read.emptyScope ?? emptySyncScope(root, syncGitTopLevel(root, p.passId!));
    const changed = await tx.executeRaw(`UPDATE sources SET last_commit=$3,last_sync_at=now(),
      config=jsonb_set(${SOURCE_CONFIG_OBJECT_SQL},'{slug_root_mode}',to_jsonb(CASE WHEN $6::boolean THEN COALESCE(config->>'slug_root_mode',$5::text) ELSE $5::text END)),
      newest_content_at=(SELECT MAX(updated_at) FROM pages WHERE source_id=$1 AND deleted_at IS NULL)
      WHERE id=$1 AND incarnation=$2::uuid AND (last_commit IS NOT DISTINCT FROM $4 OR last_commit=$3)
      AND ($6::boolean OR config->>'slug_root_mode' IS NULL OR config->>'slug_root_mode'=$5) RETURNING id`,
    [row.source_id, row.source_incarnation, p.target, p.from, p.slugMode, emptyScope]);
    const pinned = !changed.length && !emptyScope ? await pinnedSlugModeMismatch(tx, row.source_id, row.source_incarnation, p.slugMode) : null;
    if (pinned) throw syncPublicationRefusal('slug_root_mode_mismatch', `The source pins slug_root_mode=${pinned}, but this sync ran under ${p.slugMode}.`, row, p, slugModeMismatchCause(row.source_id, pinned, p.slugMode));
    if (!changed.length) throw syncPublicationRefusal('revision_conflict', CHECKPOINT_MOVED_MESSAGE, row, p,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/readiness.ts:688-699
```typescript
  capability: 'sync',
  async run(engine) {
    const base = { capability: 'sync' as const, tier: 'probed' as const, http_visible: false };
    const rows = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM sources WHERE NOT archived AND local_path IS NOT NULL AND local_path <> ''`);
    const n = Number(rows[0]?.n ?? 0);
    if (n === 0) return { ...base, state: 'not_applicable', reason: 'no_repo_sources', why: 'No source is bound to a local repository, so `gbrain sync` has nothing to pull; pages arrive through gbrain writes and imports.' };
    return { ...base, state: 'ok', reason: 'git_sources', why: `${n} source(s) are bound to local repositories that \`gbrain sync\` reads.` };
  },
};

const transcriptsProbe: Prober = {
  capability: 'local_transcripts',
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:327-338
```typescript

async function countAllPages(engine: BrainEngine, id: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1`,
    [id],
  );
  return rows[0]?.n ?? 0;
}

async function countVisiblePages(engine: BrainEngine, id: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/source-delete.ts:56-67
```typescript
    ? `AND ${EXPIRED_ARCHIVE_SQL}`
    : '';
  const rows = await engine.executeRaw<{ id: string | null; stranded: number }>(
    `WITH rehomed AS (${rehomeNeedsRederiveSql('$1')}),
       stranded AS (SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND NOT ${PAGES_CASCADE_SQL}),
       gone AS (DELETE FROM sources WHERE id = $1 ${expired} AND (SELECT n FROM stranded) = 0 RETURNING id, incarnation),
       unbound AS (DELETE FROM persistence_source_bindings b USING gone
                    WHERE b.source_id = gone.id AND b.source_incarnation = gone.incarnation),
       cursors AS (DELETE FROM op_checkpoints c USING gone
                    WHERE c.op = 'managed-sync' AND c.completed_keys->0->>'sourceId' = gone.id),
       ${removedSourceScrubCtes('EXISTS (SELECT 1 FROM gone)')}
     SELECT id, 0 AS stranded FROM gone
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-embedding-budget.ts:140-151
```typescript

/** Hold a large page's embedding until the user approves it (`reason` names why). Idempotent; never touches open spend. */
export async function holdPageEmbedding(engine: Pick<BrainEngine, 'executeRaw'>, pageId: number, reason: string): Promise<void> {
  await engine.executeRaw(`INSERT INTO page_embedding_budget (page_id, state, reason) VALUES ($1, 'held', $2)
    ON CONFLICT (page_id) DO UPDATE SET state = 'held', reason = EXCLUDED.reason, updated_at = now()`, [pageId, reason]);
}

/**
 * Decide what one embedding run may spend on `page`. Small pages are
 * unmetered. A held page returns `held` unless the caller carries the user's
 * approval. Otherwise the newest stale chunks that fit the remaining budget are
 * granted and their estimated cost is reserved.
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:453-464
```typescript
async function insertApiSource(engine: BrainEngine, opts: AddSourceOpts, kind: 'meetings' | 'slack' | 'imessage' | 'apple-contacts' | 'published-works'): Promise<void> {
  if (kind === 'imessage') {
    const { imessageSourceConfig } = await import('./imessage/source-add.ts');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, NULL, $3::text::jsonb)',
      [opts.id, opts.name ?? opts.id, JSON.stringify(imessageSourceConfig(opts.imessage!, opts.federated))]);
    // GST-3032: with a delete trigger missing, removing this source later would leave no marks, so lineage reads closed now.
    await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
    return;
  }
  const { chooseMeetingsRecord, meetingsSourceConfig } = await import('./meetings/source-add.ts');
  const { slackSourceConfig } = await import('./slack/source-add.ts');
  let pwOpts = opts.publishedWorks;
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/sync-authority.ts:48-59
```typescript
  assertSyncDispatchActive();
  if (managed || opts.signal?.aborted) return managed;
  const [source] = routing ? [routing.id === null ? undefined : routing] : await engine.executeRaw<{ claimed: boolean }>(`SELECT
    EXISTS(SELECT 1 FROM persistence_source_bindings WHERE source_id=s.id AND source_incarnation=s.incarnation) AS claimed
    FROM sources s WHERE s.id=$1`, [opts.sourceId ?? 'default']);
  if (source?.claimed) throw await preActivationClaimRefusal(engine, opts.sourceId ?? 'default');
  return false;
}
/**
 * #6122: a source claimed while managed persistence was never activated. Classic sync must not run under the
 * claim and nothing managed publishes it, so the user chooses: release the claim (classic sync resumes) or
 * activate managed persistence. The fix is the state-bound release, behind ask_user; its preview changes nothing.
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/sources.ts:26-37
```typescript
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

export async function listAllSources(exec: LegacyUnscopedRead, opts?: {
  includeArchived?: boolean;
  localPathOnly?: boolean;
}): Promise<SourceRow[]> {
    // v0.38: lean per-source enumeration for autopilot dispatch + doctor.
    // Filters at SQL so the autopilot tick stays one query regardless of
    // how many archived rows exist. ORDER BY (id='default') DESC, id
    // matches sources-ops.listSources for operator-output stability.
    // localPathOnly skips pure-DB sources so autopilot fan-out doesn't
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/quarantine.ts:114-125
```typescript
 *  file walks that never read the page row before deriving links/timeline. */
export async function quarantinedSlugs(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND NOT ${quarantineFilterFragment('pages')}`, [sourceId]);
  return new Set(rows.map((row) => row.slug));
}

// ---------------------------------------------------------------------------
// content_flag marker (WARNS, does NOT hide)
// ---------------------------------------------------------------------------

/** Frontmatter key for the WARN marker. Stable contract. */
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/ops/backlinks-paged.ts:43-54
```typescript
async function scopeSources(ctx: OperationContext, policy: PageReadPolicy): Promise<string[]> {
  if (policy.sourceIds?.length) return policy.sourceIds;
  if (policy.sourceId) return [policy.sourceId];
  return (await ctx.engine.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id')).map(r => r.id);
}

/**
 * The entity page's source: the first source in scope holding a live page with this slug that the caller may read.
 * A page the caller cannot read resolves like a missing one, so every later step (the type check, its refusal) answers
 * the same for both.
 */
async function targetSource(ctx: OperationContext, slug: string, sources: string[], excludePrivate: boolean): Promise<string | null> {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sync/full.ts:464-475
```typescript
    // renamed file imports; its file being gone does not make it stale.
    const heldOrigins = await heldRenameOrigins(engine, sid);
    const rows = (await engine.executeRaw<{ slug: string; source_path: string | null }>(
      `SELECT slug, source_path FROM pages WHERE source_id = $1 AND source_path IS NOT NULL AND deleted_at IS NULL`,
      [sid],
    )).filter(row => !heldOrigins.has(row.source_path!));
    // #774: a scoped full sync is authoritative ONLY for its scope — pages
    // whose source_path lives outside the subpath (e.g. from an earlier
    // root-level sync of this source) are out of this walk's sight and must
    // not be treated as stale.
    const scopePrefix = slugRoot ? gitRelativePath(gitContextRoot, syncScopeRoot) + '/' : '';
    // 'malformed-path' rows ARE reconcile-eligible: junk filenames (bracket /
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-ops.ts:470-481
```typescript
  const request = kind === 'published-works' ? pwOpts! : kind === 'apple-contacts' ? opts.appleContacts! : kind === 'slack' ? opts.slack! : opts.meetings!;
  const choice = chooseMeetingsRecord(opts.id, request.record, request.dir, kind);
  if (choice.dir) {
    const overlap = (await engine.executeRaw<{ id: string; local_path: string }>('SELECT id,local_path FROM sources WHERE local_path IS NOT NULL'))
      .find(row => isPathContained(choice.dir!, row.local_path) || isPathContained(row.local_path, choice.dir!));
    if (overlap) throw new SourceOpError('overlapping_path',
      `${choice.dir} overlaps source "${overlap.id}" at ${overlap.local_path}; its pages would be imported by both sources. Choose a directory no other source covers.`);
    mkdirPrivate(choice.dir);
  }
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config)
         VALUES ($1, $2, $3, $4::text::jsonb)`,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/sources.ts:170-181
```typescript
 * Every source row ordered by id, each carrying whether `default` holds a live page, in one statement (the request
 * config snapshot's `sources` read, #7147). Unscoped on master.
 */
export async function listSourceRoutingRows(exec: RawQuery): Promise<SourceRoutingRow[]> {
  return exec.executeRaw<SourceRoutingRow>(
    `SELECT id, local_path, archived, config, EXISTS (SELECT 1 FROM pages WHERE source_id = 'default' AND deleted_at IS NULL) AS default_has_pages FROM sources ORDER BY id`,
  );
}

/**
 * Live pages in `default`, live pages elsewhere, and the number of non-default sources holding a live page (the
 * default-write guard). Soft-deleted pages are left out. Unscoped on master.
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/advisor/collect-stalled-jobs.ts:41-52
```typescript
    // Stale federated sources: synced sources that haven't advanced in a week.
    try {
      const rows = await ctx.engine.executeRaw<{ id: string }>(
        `SELECT id
           FROM sources
          WHERE last_sync_at IS NOT NULL
            AND last_sync_at < now() - interval '7 days'
            AND NOT archived
          ORDER BY id`,
      );
      for (const r of rows) {
        findings.push({
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/deactivation.ts:296-307
```typescript
          { fix: readFix('Shows whether managed persistence is enabled, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
      }
      await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
      await tx.executeRaw('SELECT id FROM sources ORDER BY id FOR UPDATE');
      await opts.hooks?.afterLocks?.();
      const inside = await deactivationBlockers(tx);
      if (inside.length) throw blockedError(inside);
      // Written before commit: if the transaction then fails, the brain stays managed and ignores these files.
      const carried_holds = await carryHoldsToClassicState(tx, hostId);
      const failed_effects = await failedEffectHistory(tx);
      const retired = await retiredTopology(tx);
      const [epoch] = await tx.executeRaw<{ mode_epoch: string }>(
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/coordinator.ts:649-660
```typescript
    const done = await publicationTransaction(engine, async tx => {
      await declarePublication(tx);
      const liveBinding = await guardOwnership(tx, row, hostId);
      if (prepared.sourceExclusive && !prepared.exclusiveSources?.length) await tx.executeRaw('SELECT id FROM sources WHERE id=$1 FOR UPDATE', [row.source_id]);
      if (prepared.exclusiveSources?.length) await lockCoreSources(tx, prepared.sourceExclusive ? [row.source_id, ...prepared.exclusiveSources] : prepared.exclusiveSources);
      if (binding && String(liveBinding?.owner_epoch) !== String(binding.owner_epoch)) throw opError('owner_unavailable', 'Owner epoch changed before publication.',
        `Source ${row.source_id}'s canonical owner changed (a transfer or re-claim) after request ${row.request_id} was prepared, so this host published nothing for it. Inspect the owner and the request before resubmitting; do not claim or transfer the source to push this write through.`,
        { fix: ownerStatusFix(row.source_id) });
      // A page target's visibility is checked below, once its page is locked.
      await authorizeStoredRequest(tx, row, true, { pageVisibility: skill });
      await lockCounters(tx, ['brain', principalKey(requestPrincipal(row)), ...(row.worktree_id ? [`worktree:${row.worktree_id}`] : [])]);
      // A file publication stamps `publication_started` on the row lock it takes anyway; the stamp lives and dies
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/doctor/checks/origin-twins.ts:32-43
```typescript
          'origin_twins', { docs: DOCS }) });
      return checks;
    }
    const [source] = await engine.executeRaw<{ id: string }>("SELECT id FROM sources ORDER BY (id = 'default') DESC, id LIMIT 1");
    const id = source?.id ?? 'default';
    checks.push({ name: 'origin_twins', status: 'warn', details: { index, sources: [], docs: DOCS },
      message: `Index pending: no duplicate-origin twins remain, but ${ORIGIN_INDEX.name} is ${index}. Build it with ${originTwinsRepairCommand(id)} --apply --expect <hash from its preview> --yes (online; writes no page).`,
      fix: agentFix(['gbrain', 'repair', 'origin-twins', '--source', id, '--json'],
        'Read-only preview of an empty set; its printed apply command builds the index online and changes no page.', 'origin_twins', { docs: DOCS }) });
  } catch (error) {
    checks.push(checkError('origin_twins', 'check for duplicate-origin twins and the origin index', error, { details: { index: 'unknown', docs: DOCS } }));
  }
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:328-339
```typescript
  const live = await perPath(valued, paths => {
    const identities = paths.flatMap(identityOf);
    return engine.executeRaw<LiveIdentityHolder>(
      `SELECT slug, source_path, frontmatter->>'id' AS fm_id, title FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND (frontmatter->>'id' = ANY($2::text[]) OR title = ANY($3::text[]))`,
      [opts.sourceId, [...new Set(identities.flatMap(identity => identity.id ? [identity.id] : []))], [...new Set(identities.flatMap(identity => identity.title ? [identity.title] : []))]]);
  });
  // A path whose identity the database refused: an inexact pair carrying it is held (the old page stays whole); on an
  // unpaired add or delete its identity is absent, which today's rules already treat as a plain add or delete.
  const held: HeldIdentityRename[] = [];
  for (const path of unreadable.keys()) { baseIdentity.delete(path); targetIdentity.delete(path); }
  const pairs = manifest.renamed.filter(rename => {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:365-376
```typescript
export async function redecideHeldRename(engine: Pick<BrainEngine, 'executeRaw'>, repo: string, target: string,
  pair: { from: string; to: string; gitTo: string; pageId: number }, opts: ConfirmRenameOpts): Promise<'confirmed' | 'downgraded' | 'held'> {
  const [page] = await engine.executeRaw<{ fm_id: string | null; title: string | null }>(
    `SELECT frontmatter->>'id' AS fm_id, title FROM pages WHERE id = $1 AND deleted_at IS NULL`, [pair.pageId]);
  if (!page) return 'downgraded';
  const before: FrontmatterIdentity = { ...NO_IDENTITY, id: queryable(page.fm_id?.trim() || null), title: queryable(page.title?.trim() || null) };
  const [head] = pair.gitTo.includes('\n') ? [null] : await catFileHeads(repo, [`${target}:${pair.gitTo}`]);
  const after = frontmatterIdentity(head ?? null);
  const ids = [...new Set([before.id, after.id].filter((value): value is string => !!value))];
  const titles = [...new Set([before.title, after.title].filter((value): value is string => !!value))];
  let live: LiveIdentityHolder[];
  try {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-embedding-budget.ts:373-384
```typescript
  if (opts.state) filters.push(`b.state = $${params.push(opts.state)}`);
  if (opts.sourceId) filters.push(`p.source_id = $${params.push(opts.sourceId)}`);
  const pending = `(CASE WHEN p.body_storage = 'segmented' THEN cc.${quoteIdentifier((await embeddingWriteTarget(engine)).column.name)} IS NULL ELSE cc.embedded_at IS NULL END)`;
  const rows = await engine.executeRaw<PageBudgetReport>(`SELECT p.slug, p.source_id, b.state, b.reason, b.spent_usd, b.cap_usd,
      (SELECT count(*)::int FROM content_chunks cc WHERE cc.page_id = p.id AND ${pending} AND ${chunkGenerationFilter('p', 'cc')}) AS pending_chunks,
      (SELECT COALESCE(sum(length(cc.chunk_text)), 0)::bigint FROM content_chunks cc WHERE cc.page_id = p.id AND ${pending} AND ${chunkGenerationFilter('p', 'cc')}) AS pending_chars
    FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id
    WHERE ${filters.join(' AND ')} ORDER BY b.updated_at DESC, p.id LIMIT $1::int`, params);
  return rows.map(row => ({ ...row, spent_usd: Number(row.spent_usd), cap_usd: row.cap_usd === null ? null : Number(row.cap_usd), pending_chunks: Number(row.pending_chunks), pending_chars: Number(row.pending_chars) }));
}

/** Run the provider call under a grant: booked as spent once it returns, settled proportionally on partial BudgetExhausted, released if nothing completed. */
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/repair/purged-change-reasons.ts:63-74
```typescript
/** Every stored change reason of the source that is the trailer text of one of its tombstoned (commit, path) pairs. Read-only. */
export async function findLeakedChangeReasons(engine: BrainEngine, sourceId: string): Promise<LeakedReasonScan> {
  const tombstones = await engine.executeRaw<{ commit_sha: string; path: string }>(
    'SELECT commit_sha, path FROM reason_purge_tombstones WHERE source_id = $1 ORDER BY commit_sha, path', [sourceId]);
  const root = await checkoutRoot(engine, sourceId);
  if (!root) return { rows: [], unreadable_commit: tombstones.length, without_checkout: true };
  const repo = tombstones.length ? gitTopLevel(root) : null;
  if (!repo) return { rows: [], unreadable_commit: tombstones.length, without_checkout: false };
  const forms = pathForms(repo.scopePrefix);
  const commits = new Map<string, TrailerCommit | null>();
  const pathsByText = new Map<string, Set<string>>();
  const sharedTexts = new Set<string>();
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-rename-identity.ts:316-327
```typescript
    }
  };
  const stored = await perPath(titled, paths => engine.executeRaw<{ slug: string; source_path: string | null; title: string | null }>(
    `SELECT slug, source_path, title FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND (source_path = ANY($2::text[]) OR slug = ANY($3::text[]))`,
    [opts.sourceId, [...new Set(paths.flatMap(path => [path, sourcePathOf(path)]))], paths.map(path => resolveSlugForPath(sourcePathOf(path)))]));
  for (const path of titled) {
    const row = stored.find(page => page.source_path === path || page.source_path === sourcePathOf(path))
      ?? stored.find(page => page.source_path === null && page.slug === resolveSlugForPath(sourcePathOf(path)));
    if (row) baseIdentity.set(path, { ...baseIdentity.get(path)!, title: row.title?.trim() || null });
  }
  const identityOf = (path: string) => [baseIdentity.get(path), targetIdentity.get(path)].filter((identity): identity is FrontmatterIdentity => !!identity);
  const valued = [...new Set([...basePaths, ...targetPaths])].filter(path => identityOf(path).some(identity => identity.id || identity.title));
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/context/corpus-source.ts:247-258
```typescript
  | { ok: false; reason: CorpusSourceHold };

async function soleSourceId(engine: BrainEngine): Promise<string | null> {
  const ids = await engine.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id LIMIT 2');
  return ids.length === 1 ? ids[0].id : null;
}

/**
 * The source a corpus file's facts, links and manifest belong to, or the
 * typed reason it is held (no sidecar: the file waits for evidence or an
 * operator mapping). Never the caller's pass source. `readOnly` writes no
 * session record.
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:355-366
```typescript
): Promise<string | null> {
  if (!sourceId) return null;
  const rows = await engine.executeRaw<{ chunker_version: string | null }>(
    `SELECT chunker_version FROM sources WHERE id = $1`,
    [sourceId],
  );
  return rows[0]?.chunker_version ?? null;
}

export async function writeChunkerVersion(
  engine: BrainEngine,
  sourceId: string | undefined,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/destructive-guard.ts:181-192
```typescript
): Promise<DestructiveImpact | null> {
  // Fetch source metadata
  const sources = await engine.executeRaw<{ id: string; name: string }>(
    `SELECT id, name FROM sources WHERE id = $1`,
    [sourceId],
  );
  if (sources.length === 0) return null;

  const src = sources[0];

  // Count pages
  const pageRows = await engine.executeRaw<{ n: number }>(
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/drift-classify.ts:511-522
```typescript
    signal?: AbortSignal;
  },
): Promise<AncestorProofResult> {
  const [source] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [input.sourceId]);
  const lastCommit = source?.last_commit ?? null;
  if (!lastCommit) return { status: 'unproven', lastCommit: null };
  if (!(await isAncestor(input.root, lastCommit, input.headSha, input.signal))) {
    return { status: 'rewound', lastCommit };
  }
  const [prov, commitsRaw] = await Promise.all([
    readSyncImportProvenance(engine, input.sourceId, input.sourceIncarnation, input.snapshot.page.id),
    pathFirstParentCommits(input.root, input.headSha, input.relPath, 32, input.signal),
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sources-not-readable.ts:50-61
```typescript
    const visible = ` AND ${quarantineFilterFragment('p')}`
      + (await resolveExcludePrivatePages(ctx.engine, ctx.remote) ? ` AND ${remoteReadFloorSql('p')}` : '');
    const [row] = await ctx.engine.executeRaw<{ refuse: boolean }>(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.source_id = ANY($1::text[]) AND p.deleted_at IS NULL${visible})${readableFacts} THEN false
                   ELSE EXISTS (SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
                                 WHERE p.deleted_at IS NULL AND s.archived IS NOT TRUE AND NOT (p.source_id = ANY($1::text[]))${visible})
              END AS refuse`,
      [readable],
    );
    refuse = row?.refuse === true;
  } catch {
    return;
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sources.ts:1113-1124
```typescript
    console.error(`Source "${id}" not found.`);
    process.exit(4);
  }
  await engine.executeRaw(`UPDATE sources SET name = $1 WHERE id = $2`, [newName, id]);
  console.log(`Renamed source "${id}" display: ${src.name} → ${newName} (id is immutable).`);
}

// ── Subcommand: default ─────────────────────────────────────

async function runDefault(engine: BrainEngine, args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-anchor.ts:369-380
```typescript
  return withCompanyBrainSource(engine, sourceId, async engine => {
  if (!sourceId) return;
  await engine.executeRaw(
    `UPDATE sources SET chunker_version = $1 WHERE id = $2`,
    [version, sourceId],
  );
  });
}

// ─── #4342 — sticky per-source slug-root mode ─────────────────────────────
//
// When a source's local_path is a SUBDIRECTORY of a git repo, sync has two
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/purge-reasons.ts:60-71
```typescript
  if (recheck.status === 'no_repository') throw scanFailed(input.sourceId, input.rawId, 'the Git checkout scanned before the purge is gone');
  const hits = [...plan.hits, ...(recheck.status === 'complete' ? recheck.hits : [])];
  if (!hits.length) return 0;
  return (await tx.executeRaw(`INSERT INTO reason_purge_tombstones(source_id, commit_sha, path)
    SELECT $1, t.c, t.p FROM unnest($2::text[], $3::text[]) AS t(c, p) ON CONFLICT DO NOTHING RETURNING 1`,
  [input.sourceId, hits.map(hit => hit.commit), hits.map(hit => hit.path)])).length;
}

/** A Git effect a worker is running may have its commit message in flight: the purge waits for it. */
const gitCommitRunning = (requestId: string) => opError('purge_blocked_pending_recovery', 'A Git commit that carries this content is being written, so nothing was purged.',
  `Request ${requestId} has a Git effect running whose commit message quotes the purged content. Wait for it to finish, then retry the purge with the same request id.`,
  { fix: { argv: ['gbrain', 'write-request', '--', requestId], consent: [], actor: 'agent', requires_exclusive: false,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/commands/sync/preflight.ts:193-204
```typescript
    // heartbeat masks real staleness from doctor.
    if (opts.sourceId && !opts.dryRun) {
      await engine.executeRaw(
        `UPDATE sources SET last_sync_at = now() WHERE id = $1`,
        [opts.sourceId],
      );
    }
    // #3479 blocker 2: quiet runs bypass the failure gate below, and an
    // orphaned `<rename:…>` sentinel would otherwise sit open forever.
    // #3583 review: NOT under --dry-run — the sweep rewrites the failure
    // ledger, and this early return sits ABOVE the dry-run gate, so an
    // unguarded sweep here made a preview clear the operator's only wedge
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/sync-upstream.ts:79-90
```typescript
    const observed = await observeUpstream(root, source.last_commit);
    if (!observed) return;
    await engine.executeRaw(
      `UPDATE sources SET upstream_checked_at = CASE WHEN upstream_commit = $3 AND upstream_checked_at > $2::timestamptz THEN upstream_checked_at ELSE $2::timestamptz END,
        upstream_commit=$3,upstream_behind=$4 WHERE id=$1`,
      [sourceId, observed.checkedAt.toISOString(), observed.commit, observed.behind]);
  } catch {
    // Pre-migration brain or unreadable checkout: freshness stays "upstream unknown".
  }
}

/** The managed refresh: a drained, worktree-wide fast-forward of the checkout followed by the managed sync (F0). */
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/persistence/skill-activation.ts:51-58
```typescript
      await assertWriterAdminState(tx, options.expectedState);
      await tx.executeRaw('SELECT singleton FROM persistence_brain WHERE singleton=1 FOR UPDATE');
      await declarePersistenceProtocol(tx);
      await assertWriterAdminUnlocked(tx);
      await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
      await tx.executeRaw('SELECT id FROM sources ORDER BY id FOR SHARE');
      await tx.executeRaw('LOCK TABLE gbrain_cycle_locks IN SHARE MODE');
      const current = await loadBindings(tx);
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/page-state/versions.ts:23-34
```typescript
 * insert reads the tombstone again under the page guard, whose `sources FOR SHARE` waits for a purge holding the source
 * `FOR UPDATE`: either the purge committed first and this read sees its tombstone, or it waits for this commit and
 * redacts the stamped reason itself.
 */
async function stampableReason(tx: BrainEngine, sourceId: string, history: VersionHistory): Promise<string | null> {
  if (!history.reason || !history.reasonSource) return history.reason ?? null;
  const purged = await tx.executeRaw('SELECT 1 FROM reason_purge_tombstones WHERE source_id = $1 AND commit_sha = $2 AND path = $3',
    [sourceId, history.reasonSource.commit, history.reasonSource.path]);
  return purged.length ? null : history.reason;
}

/**
```

## Full relevant source diff evidence

Comparison `72d115ef232ad86ee825659ed41d651aaa8a0645` → `b545282377dbd48bb3f55aa33d365bc1ea3e485e`. Empty diff explicitly means the component is unchanged. PostgresEngine contains unrelated typed additions; only complete relevant hunks are retained below (no truncated hunk).

### src/core/engine-sql/pages.ts
```diff
diff --git a/src/core/engine-sql/pages.ts b/src/core/engine-sql/pages.ts
index 71db8ecc32..e61acfdceb 100644
--- a/src/core/engine-sql/pages.ts
+++ b/src/core/engine-sql/pages.ts
@@ -45,11 +45,13 @@ import { quoteIdentifier, resolveWriteColumnFromConfigRows } from '../search/emb
 import { pickCanonicalOrigin } from '../persistence/origin-guard.ts';
 import { withTrustKeep } from '../persistence/context.ts';
 import { scrubPurgedSlugs } from '../feedback/store.ts';
 import { scrubPurgedNameStores } from '../persistence/purge-name-stores.ts';
 import { pageSecretOccurrences, scrubPurgedSlugHolds, scrubPurgedSlugStores } from '../persistence/purge-slug-stores.ts';
-import { expireGonePageFacts } from '../facts/gone-page-facts.ts';
+import { slugStoreScrubber } from './purge-slug-stores.ts';
+import { purgeStoreScrubber } from './purge-stores.ts';
+import { expireFactsOfGonePages } from './facts-purge.ts';
 import { guestSourceExclusionSql } from '../guests/derived.ts';
 import { EXACT_AUTHOR_MARK } from '../persistence/content-author-schema.ts';
 
 /**
  * PGLite can return zero rows from `INSERT ... ON CONFLICT DO UPDATE ...
@@ -213,12 +215,20 @@ export async function putPage(
       throw new Error(`putPage: RETURNING produced no row for ${sourceId}/${slug}`);
     }
     return rowToPage(rows[0]);
   }
 
-export async function deletePage(exec: SqlExecutor, slug: string, opts?: { sourceId?: string }): Promise<void> {
+export async function deletePage(exec: SqlExecutor, slug: string, opts?: { sourceId?: string; ifUnchanged?: { revision: string | null; contentHash: string | null } }): Promise<void> {
     const sourceId = opts?.sourceId ?? 'default';
+    const guard = opts?.ifUnchanged;
+    if (guard) {
+      const { revision, contentHash } = guard;
+      await exec.run(sqlFragment`DELETE FROM pages WHERE slug = ${slug} AND source_id = ${sourceId}
+        AND ((${revision}::text IS NOT NULL AND knowledge_revision::text = ${revision}::text)
+          OR (${revision}::text IS NULL AND knowledge_revision IS NULL AND content_hash IS NOT DISTINCT FROM ${contentHash}::text))`);
+      return;
+    }
     await exec.run(sqlFragment`DELETE FROM pages WHERE slug = ${slug} AND source_id = ${sourceId}`);
   }
 
 /**
  * v0.41.19.0 — batch delete primitive. See BrainEngine.deletePages JSDoc.
@@ -237,23 +247,23 @@ export async function deletePages(exec: SqlExecutor, slugs: string[], opts: { so
         `deletePages: input size ${slugs.length} exceeds DELETE_BATCH_SIZE=${DELETE_BATCH_SIZE}. Caller must chunk.`,
       );
     }
     return exec.transaction(async (tx) => {
       const { rows: candidates } = await tx.run<{ id: number }>(sqlFragment`SELECT id FROM pages WHERE slug = ANY(${slugs}::text[]) AND source_id = ${opts.sourceId}`);
-      const secrets = await pageSecretOccurrences(tx, candidates.map(r => r.id));
+      const secrets = await pageSecretOccurrences(slugStoreScrubber(tx), candidates.map(r => r.id));
       const { rows } = await tx.run<{ slug: string; id: number }>(sqlFragment`
         DELETE FROM pages
          WHERE slug = ANY(${slugs}::text[]) AND source_id = ${opts.sourceId}
         RETURNING slug, id
       `);
       const deleted = rows.map(r => r.slug);
       const gone = new Set(rows.map(r => Number(r.id)));
-      await scrubPurgedSlugs(tx, opts.sourceId, deleted);
-      await scrubPurgedNameStores(tx, opts.sourceId, deleted);
+      await scrubPurgedSlugs(purgeStoreScrubber(tx), opts.sourceId, deleted);
+      await scrubPurgedNameStores(purgeStoreScrubber(tx), opts.sourceId, deleted);
       // The holds go first: an unbound hold finds the purged page through the rename record, which the slug stores' scrub removes.
-      await scrubPurgedSlugHolds(tx, opts.sourceId, rows.map(r => ({ slug: r.slug, id: Number(r.id) })));
-      await scrubPurgedSlugStores(tx, opts.sourceId, deleted, { secretOccurrences: secrets.filter(o => gone.has(Number(o.page_id))).map(o => o.id) });
+      await scrubPurgedSlugHolds(slugStoreScrubber(tx), opts.sourceId, rows.map(r => ({ slug: r.slug, id: Number(r.id) })));
+      await scrubPurgedSlugStores(slugStoreScrubber(tx), opts.sourceId, deleted, { secretOccurrences: secrets.filter(o => gone.has(Number(o.page_id))).map(o => o.id) });
       return deleted;
     });
   }
 
 /**
@@ -271,10 +281,11 @@ export async function resolveSlugsByPaths(
     if (paths.length > DELETE_BATCH_SIZE) {
       throw new Error(
         `resolveSlugsByPaths: input size ${paths.length} exceeds DELETE_BATCH_SIZE=${DELETE_BATCH_SIZE}. Caller must chunk.`,
       );
     }
+    // The row order never reaches output: rows are grouped per path, and pickCanonicalOrigin picks by the derived slug or sorts the ambiguous slugs in JS.
     const { rows } = await exec.run<{ slug: string; source_path: string; live: boolean }>(sqlFragment`
       SELECT slug, source_path, deleted_at IS NULL AS live
         FROM pages
        WHERE source_path = ANY(${paths}::text[]) AND source_id = ${opts.sourceId}
        ORDER BY source_path, slug
@@ -371,11 +382,11 @@ export async function purgeDeletedPages(
           AND NOT EXISTS (SELECT 1 FROM op_checkpoints dg WHERE dg.op = 'sync-identity-downgrade' AND dg.fingerprint = pages.id::text
             AND dg.completed_keys->0->>'disposition' IS NULL AND pages.deleted_at = (dg.completed_keys->0->>'old_deleted_at')::timestamptz)
           AND ${trustedSql(atomRetirementPurgeHold('pages'))}
           AND ${trustedSql(derivedRetirementPurgeHold('pages'))}
           AND ${trustedSql(derivedOriginPurgeHold('pages'))}${excluded}
-        ORDER BY deleted_at ASC, slug ASC
+        ORDER BY deleted_at ASC, slug COLLATE "C" ASC
       `);
       const pages = rows.map((r) => ({
         slug: r.slug,
         source_id: r.source_id,
         deleted_at: r.deleted_at instanceof Date ? r.deleted_at : new Date(r.deleted_at),
@@ -386,11 +397,11 @@ export async function purgeDeletedPages(
     return exec.transaction(async (tx) => {
       const { rows: texts } = await tx.run<{ source_id: string; sha: string }>(sqlFragment`
         SELECT DISTINCT m.source_id, encode(m.sha256, 'hex') AS sha FROM page_body_manifest m JOIN pages p ON p.id = m.page_id
         WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - (${hours} || ' hours')::interval${excludedManifest}`);
       const { rows: candidates } = await tx.run<{ id: number }>(sqlFragment`SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < now() - (${hours} || ' hours')::interval`);
-      const secrets = await pageSecretOccurrences(tx, candidates.map(r => r.id));
+      const secrets = await pageSecretOccurrences(slugStoreScrubber(tx), candidates.map(r => r.id));
       const { rows } = await tx.run<{ id: number; slug: string; source_id: string; deleted_at: string }>(sqlFragment`
         DELETE FROM pages
         WHERE deleted_at IS NOT NULL
           AND deleted_at < now() - (${hours} || ' hours')::interval
           -- #6729: the old page of an open rename-identity downgrade waits for its disposition (identityDowngradePurgeHold).
@@ -404,11 +415,11 @@ export async function purgeDeletedPages(
           AND ${trustedSql(derivedOriginPurgeHold('pages'))}${excluded}
         RETURNING id, slug, source_id, deleted_at::text AS deleted_at
       `);
       const gone = new Set(rows.map(r => Number(r.id)));
       const goneSecrets = secrets.filter(o => gone.has(Number(o.page_id))).map(o => o.id);
-      await expireGonePageFacts(tx, rows);
+      if (rows.length) await expireFactsOfGonePages((sql, params) => tx.executeRaw(sql, params), rows.map(r => r.source_id), rows.map(r => r.slug));
       if (rows.length) await tx.run(sqlFragment`DELETE FROM page_body_stagings s USING unnest(${rows.map(r => r.source_id)}::text[], ${rows.map(r => r.slug)}::text[]) AS d(source_id, slug)
         WHERE s.source_id = d.source_id AND s.slug = d.slug`);
       if (texts.length) await tx.run(sqlFragment`DELETE FROM page_segment_texts t
         USING unnest(${texts.map(r => r.source_id)}::text[], ${texts.map(r => r.sha)}::text[]) AS d(source_id, sha)
         WHERE t.source_id = d.source_id AND t.sha256 = decode(d.sha, 'hex')
@@ -416,14 +427,14 @@ export async function purgeDeletedPages(
           AND NOT ${trustedSql(stagingNeedsTextSql('t'))}`);
       const bySource = new Map<string, Array<{ slug: string; id: number; deletedAt: string }>>();
       for (const r of rows) bySource.set(r.source_id, [...bySource.get(r.source_id) ?? [], { slug: r.slug, id: Number(r.id), deletedAt: r.deleted_at }]);
       for (const [sourceId, purged] of bySource) {
         const slugs = purged.map(p => p.slug);
-        await scrubPurgedSlugs(tx, sourceId, slugs);
-        await scrubPurgedNameStores(tx, sourceId, slugs);
-        await scrubPurgedSlugHolds(tx, sourceId, purged); // before the slug stores: their scrub removes the rename record the hold sweep reads
-        await scrubPurgedSlugStores(tx, sourceId, slugs, { secretOccurrences: goneSecrets });
+        await scrubPurgedSlugs(purgeStoreScrubber(tx), sourceId, slugs);
+        await scrubPurgedNameStores(purgeStoreScrubber(tx), sourceId, slugs);
+        await scrubPurgedSlugHolds(slugStoreScrubber(tx), sourceId, purged); // before the slug stores: their scrub removes the rename record the hold sweep reads
+        await scrubPurgedSlugStores(slugStoreScrubber(tx), sourceId, slugs, { secretOccurrences: goneSecrets });
       }
       const slugs = rows.map((r) => r.slug);
       return { slugs, count: slugs.length, pages: rows.map(r => ({ slug: r.slug, source_id: r.source_id, deleted_at: new Date(r.deleted_at) })) };
     });
   }
@@ -523,11 +534,11 @@ export async function listPages(exec: ScopedRead, filters?: PageFilters): Promis
       // Date, which would re-select every row in the last row's millisecond.
       // `::text::timestamptz`: a bare `::timestamptz` param is typed by the
       // postgres.js driver, which serializes strings through a JS Date and
       // truncates the cursor to milliseconds (re-selecting the whole
       // millisecond; a >limit cluster inside one millisecond never drains).
-      ? sqlFragment`AND (p.updated_at > ${keyset.updatedAt}::text::timestamptz OR (p.updated_at = ${keyset.updatedAt}::text::timestamptz AND p.slug > ${keyset.slug}))`
+      ? sqlFragment`AND (p.updated_at > ${keyset.updatedAt}::text::timestamptz OR (p.updated_at = ${keyset.updatedAt}::text::timestamptz AND p.slug COLLATE "C" > ${keyset.slug}))`
       : updatedAfter
         ? sqlFragment`AND p.updated_at > ${updatedAfter}::text::timestamptz`
         : sqlFragment``;
     // slugPrefix uses the (source_id, slug) UNIQUE btree index for range scans.
     // Escape LIKE metacharacters so the user prefix is treated as a literal.
@@ -543,11 +554,11 @@ export async function listPages(exec: ScopedRead, filters?: PageFilters): Promis
     const excludedSlugCondition = excludedSlugs.length
       ? sqlFragment` AND NOT EXISTS (SELECT 1 FROM unnest(${excludedSlugs}::text[]) AS excluded(prefix) WHERE starts_with(p.slug, excluded.prefix) OR (excluded.prefix = 'atoms/_' AND starts_with(p.slug, 'atoms/') AND strpos(p.slug, '/_') > 0))`
       : sqlFragment``;
     // #6500 slug keyset (single-source contract, see PageFilters.slugAfter).
     const slugAfterCondition = filters?.slugAfter !== undefined
-      ? sqlFragment`AND p.slug > ${filters.slugAfter}`
+      ? sqlFragment`AND p.slug COLLATE "C" > ${filters.slugAfter}`
       : sqlFragment``;
     // v0.31.12 + v0.34.1 (#876, D9): scope to a single source OR an array
     // of sources. When BOTH are set, the array wins (federated semantics
     // subsume the scalar case). When neither is set, no filter applies.
     const sourceCondition = filters?.sourceIds && filters.sourceIds.length > 0
@@ -627,11 +638,11 @@ export async function listAllPageRefs(exec: LegacyUnscopedRead): Promise<Array<{
     // visibility semantics (v0.26.5). #4304: updated_at projected so --since
     // walks can filter refs before any full-page fetch.
     const { rows } = await exec.run<{ slug: string; source_id: string; updated_at: string | Date }>(sqlFragment`
       SELECT slug, source_id, updated_at FROM pages
       WHERE deleted_at IS NULL
-      ORDER BY source_id, slug
+      ORDER BY source_id COLLATE "C", slug COLLATE "C"
     `);
     return rows.map((r) => ({
       slug: r.slug,
       source_id: r.source_id,
       updated_at: r.updated_at instanceof Date ? r.updated_at : new Date(r.updated_at),
@@ -720,11 +731,12 @@ export async function listPrefixSampledPages(scoped: ScopedReadRunner, opts: Dom
                   ELSE 0
                 END
               ELSE 0
               END) DESC,
               pp.connection_count DESC,
-              pp.slug ASC
+              pp.slug COLLATE "C" ASC,
+              pp.source_id COLLATE "C" ASC
           ) AS rn
         FROM prefix_pages pp
       ),
       with_chunk AS (
         SELECT
@@ -739,11 +751,11 @@ export async function listPrefixSampledPages(scoped: ScopedReadRunner, opts: Dom
         WHERE r.rn = 1
       )
       SELECT page_id, slug, source_id, title, compiled_truth, last_retrieved_at,
              prefix, connection_count, representative_chunk_id
       FROM with_chunk
-      ORDER BY prefix
+      ORDER BY prefix COLLATE "C"
     `);
       return rows.map(toDomainBankRow);
     });
   }
 
@@ -822,16 +834,17 @@ export async function resolveSlugs(
     // Try exact match first
     const visible = trustedSql(rederiveHiddenSql('pages', 'pages'));
     const exact = await exec.run<{ slug: string }>(sqlFragment`SELECT slug FROM pages WHERE slug = ${partial} AND deleted_at IS NULL AND ${visible}${scopeFragment}${privacy}`);
     if (exact.rows.length > 0) return [exact.rows[0].slug];
 
-    // Fuzzy match via pg_trgm
+    // Fuzzy match via pg_trgm. Equal similarity sorts by slug, then source, in byte order, so the
+    // five rows kept are the same on every engine (the Rust store sorts the same way).
     const fuzzy = await exec.run<{ slug: string }>(sqlFragment`
       SELECT slug, similarity(title, ${partial}) AS sim
       FROM pages
       WHERE deleted_at IS NULL AND ${visible} AND (title % ${partial} OR slug ILIKE ${'%' + partial + '%'})${scopeFragment}${privacy}
-      ORDER BY sim DESC
+      ORDER BY sim DESC, slug COLLATE "C", source_id COLLATE "C"
       LIMIT 5
     `);
     return fuzzy.rows.map((r) => r.slug);
   }
 
@@ -1006,16 +1019,17 @@ const normalizeStaleKeyCount = compileRowNormalizer<{ source_id: string; n: numb
 export async function countStaleFrontmatterKeyPages(exec: ScopedRead, opts: { sourceIds: string[] }): Promise<Array<{ source_id: string; n: number }>> {
     if (opts.sourceIds.length === 0) return [];
     const { rows } = await exec.run<{ source_id: string; n: number | string }>(sqlFragment`
       SELECT source_id, count(*)::bigint AS n FROM pages
       WHERE source_id = ANY(${opts.sourceIds}::text[]) AND deleted_at IS NULL AND frontmatter ?| ${RESERVED_FRONTMATTER_KEYS_SQL}::text[]
-      GROUP BY source_id ORDER BY source_id
+      GROUP BY source_id ORDER BY source_id COLLATE "C"
     `);
     return rows.map(row => normalizeStaleKeyCount(row));
   }
 export async function listStaleFrontmatterKeyPages(exec: ScopedRead, opts: { sourceId: string; afterId: number; limit: number }):
   Promise<Array<{ id: number; slug: string; keys: string[] }>> {
+    // The key order never reaches output: the keys are four fixed lower-case words (slug, tags, title, type) that sort alike in every collation, and display re-sorts them.
     const { rows } = await exec.run<{ id: number | string; slug: string; keys: string[] }>(sqlFragment`
       SELECT id, slug, ARRAY(SELECT k FROM unnest(${RESERVED_FRONTMATTER_KEYS_SQL}::text[]) AS k WHERE frontmatter ? k ORDER BY k) AS keys
       FROM pages
       WHERE source_id = ${opts.sourceId} AND deleted_at IS NULL AND frontmatter ?| ${RESERVED_FRONTMATTER_KEYS_SQL}::text[] AND id > ${opts.afterId}
       ORDER BY id LIMIT ${opts.limit}
@@ -1045,11 +1059,13 @@ export async function findByTitleFuzzy(
     // lose valid matches. Keep the explicit comparison in both paths as the
     // result contract.
     //
     // Tie-breaker: sort by slug after similarity so re-runs return the
     // same winner when multiple pages score equally (prevents churn
-    // in put_page auto-link reconciliation).
+    // in put_page auto-link reconciliation). The slug sorts in byte order
+    // (COLLATE "C") so every engine and every server locale picks the same
+    // winner; a locale collation ignores '-' and picks another page.
     //
     // `sourceId` + `deleted_at IS NULL` mirror the filters `tryFuzzyMatch`
     // in `src/core/entities/resolve.ts` got via #1436 (v0.41.13.0). Without
     // them, fuzzy resolution could suggest cross-source slugs that the
     // caller then silently drops at the FK filter in
@@ -1065,19 +1081,19 @@ export async function findByTitleFuzzy(
           FROM pages
           WHERE ${trgmPrefilter} similarity(title, ${name}) >= ${minSimilarity}
             AND slug LIKE ${prefixPattern}
             AND source_id = ${sourceId}
             AND deleted_at IS NULL
-          ORDER BY sim DESC, slug ASC
+          ORDER BY sim DESC, slug COLLATE "C" ASC
           LIMIT 1
         `)
       : await exec.run<{ slug: string; sim: number }>(sqlFragment`
           SELECT slug, similarity(title, ${name}) AS sim
           FROM pages
           WHERE ${trgmPrefilter} similarity(title, ${name}) >= ${minSimilarity}
             AND slug LIKE ${prefixPattern}
-          ORDER BY sim DESC, slug ASC
+          ORDER BY sim DESC, slug COLLATE "C" ASC
           LIMIT 1
         `);
     if (rows.length === 0) return null;
     return { slug: rows[0].slug, similarity: rows[0].sim };
   }
@@ -1120,10 +1136,19 @@ export function replacedBecauseSql(pv: string, excludePrivate: boolean): string
 }
 
 /** GBRA-217: each version's parsed valid time (the shared normaliser), so a timeline reads in one get_versions call. */
 const VERSION_VALID_TIME_COLUMNS = `${validDateSql("pv.frontmatter->>'valid_from'")} AS valid_from, ${validDateSql("pv.frontmatter->>'valid_until'")} AS valid_until`;
 
+/**
+ * The `excludePrivate` predicate of get_versions in the current caller context, over the live page `p` and the
+ * snapshot `pv`: the caller's page policy on `p`, the snapshot's readers, its privacy (widened by the caller's
+ * private-readable grant on `p`), and, while private pages are hidden, no `pinned_question` marker.
+ */
+export function versionPrivacySql(): string {
+  return `${privatePagesFilterForCaller('p')} AND ${callerReadersAllowedSql('pv', 'snapshot')} AND ${privacyForCaller('p', privateSnapshotFilterFragment('pv'))}${currentCallerAccess().hidePrivate ? " AND NOT COALESCE(pv.frontmatter ? 'pinned_question', false)" : ''}`;
+}
+
 /**
  * Newest first (`pv.id` breaks snapshot_at ties). Scope, privacy and
  * re-derivation (a page a purge hid) predicates sit in WHERE, so `limit`
  * bounds only rows the caller may read; `includeBody: false` never selects
  * the body columns.
@@ -1131,12 +1156,11 @@ const VERSION_VALID_TIME_COLUMNS = `${validDateSql("pv.frontmatter->>'valid_from
 export async function getVersions<B extends boolean = true>(
   exec: LegacyUnscopedRead,
   slug: string,
   opts?: GetVersionsOpts<B>,
 ): Promise<PageVersionRows<B>> {
-    const privacy = opts?.excludePrivate
-      ? trustedSql(`AND ${privatePagesFilterForCaller('p')} AND ${callerReadersAllowedSql('pv', 'snapshot')} AND ${privacyForCaller('p', privateSnapshotFilterFragment('pv'))}${currentCallerAccess().hidePrivate ? " AND NOT COALESCE(pv.frontmatter ? 'pinned_question', false)" : ''}`) : sqlFragment``;
+    const privacy = opts?.excludePrivate ? trustedSql(`AND ${versionPrivacySql()}`) : sqlFragment``;
     const scope = opts?.sourceIds && opts.sourceIds.length > 0
       ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
       : opts?.sourceId ? sqlFragment`AND p.source_id = ${opts.sourceId}` : sqlFragment``;
     const columns = opts?.includeBody === false ? PAGE_VERSION_METADATA_COLUMNS : PAGE_VERSION_COLUMNS;
     const limit = opts?.limit !== undefined ? sqlFragment`LIMIT ${opts.limit}` : sqlFragment``;
@@ -1252,19 +1276,21 @@ export async function setPageAliases(
 /** A derived alias row of one page (`origin` declared or subject, written by the mention pass). */
 export interface DerivedAliasRow { alias_norm: string; origin: string; case_sensitive: boolean; alias_text: string }
 
 /**
  * Replace one page's derived alias rows (`origin` declared/subject) with `aliases`: delete the existing ones, insert
- * the new set (an empty list only deletes). Frontmatter rows are untouched. Runs on the caller's transaction engine
- * (the page import's, or `reindex --aliases`'s).
+ * the new set (an empty list only deletes). Frontmatter rows are untouched. A `frontmatter` row in `aliases` is
+ * stored as `setPageAliases` stores one: not case-sensitive, no `alias_text`. Runs on the caller's transaction engine
+ * (the page import's, or `reindex --aliases`'s); the engines open one for a caller outside a transaction.
  */
 export async function replaceDerivedAliases(exec: SqlExecutor, slug: string, sourceId: string, aliases: readonly DerivedAliasRow[]): Promise<void> {
   await exec.executeRaw(`DELETE FROM page_aliases WHERE source_id = $1 AND slug = $2 AND origin IN ('declared','subject')`, [sourceId, slug]);
   if (aliases.length) {
     await exec.executeRaw(
       `INSERT INTO page_aliases (source_id, alias_norm, slug, origin, case_sensitive, alias_text)
-       SELECT $1, a, $2, o, c::boolean, t FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS x(a, o, c, t) ON CONFLICT DO NOTHING`,
+       SELECT $1, a, $2, o, CASE WHEN o = 'frontmatter' THEN false ELSE c::boolean END, CASE WHEN o = 'frontmatter' THEN NULL ELSE t END
+       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS x(a, o, c, t) ON CONFLICT DO NOTHING`,
       [sourceId, slug, aliases.map(a => a.alias_norm), aliases.map(a => a.origin), aliases.map(a => String(a.case_sensitive)), aliases.map(a => a.alias_text)]);
   }
 }
 
 export async function resolveSlugWithAliasDetailed(
@@ -1322,5 +1348,36 @@ export async function refreshPageOrigin(exec: SqlExecutor, slug: string, opts: {
   // origin-guard-ok: the caller (import-file refreshSourcePath) runs assertOriginUnclaimed in the same savepoint
   await exec.executeRaw(`UPDATE pages SET source_path = $1, source_uri = COALESCE($4::text, source_uri) WHERE source_id = $2 AND slug = $3
         AND deleted_at IS NULL AND (source_path IS DISTINCT FROM $1 OR source_uri IS DISTINCT FROM COALESCE($4::text, source_uri))`,
   [opts.sourcePath, opts.sourceId, slug, opts.sourceUri ?? null]);
 }
+
+/**
+ * The retrieval bump of `bumpLastRetrievedAt` (last-retrieved.ts): records now in page_retrievals for each id that
+ * names a page. Ids of pages that do not exist are skipped, as the UPDATE of `pages` skipped them. The SELECT drops
+ * rows still inside the 5-minute window before the upsert, because ON CONFLICT locks (and so dirties) a conflicting
+ * row even when its WHERE then skips it; the ON CONFLICT test keeps a concurrent bump from moving a row twice.
+ */
+function bumpRetrievalsFragment(pageIds: number[]): SqlFragment {
+  return sqlFragment`INSERT INTO page_retrievals (page_id, last_retrieved_at)
+  SELECT p.id, NOW() FROM pages p LEFT JOIN page_retrievals r ON r.page_id = p.id
+   WHERE p.id = ANY(${pageIds}::int[]) AND (r.page_id IS NULL OR r.last_retrieved_at < NOW() - INTERVAL '5 minutes')
+  ON CONFLICT (page_id) DO UPDATE SET last_retrieved_at = EXCLUDED.last_retrieved_at
+    WHERE page_retrievals.last_retrieved_at < NOW() - INTERVAL '5 minutes'`;
+}
+
+/** The bump statement's text, with `$1` the page ids (tests run it with RETURNING). */
+export const BUMP_LAST_RETRIEVED_SQL = renderFragment(bumpRetrievalsFragment([])).text;
+
+/** Runs the retrieval bump for `pageIds`; an empty list writes nothing. */
+export async function bumpPageRetrievals(exec: SqlExecutor, pageIds: number[]): Promise<void> {
+  if (pageIds.length === 0) return;
+  await exec.run(bumpRetrievalsFragment(pageIds));
+}
+
+/** The statement commands/reconcile-links.ts runReconcileLinks ran through executeRaw. */
+export const MARKDOWN_PAGE_SLUGS_SQL = `SELECT slug FROM pages WHERE page_kind = 'markdown' AND source_id = $1 ORDER BY slug COLLATE "C"`;
+
+/** The slugs of the source's markdown pages, soft-deleted pages included, by byte order. A failure is thrown unchanged. */
+export async function listMarkdownPageSlugs(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<string[]> {
+  return (await exec.executeRaw<{ slug: string }>(MARKDOWN_PAGE_SLUGS_SQL, [sourceId])).map(r => r.slug);
+}

```

### src/core/engine-sql/links.ts
```diff
diff --git a/src/core/engine-sql/links.ts b/src/core/engine-sql/links.ts
index 1588a7fc96..67ba8ea4ac 100644
--- a/src/core/engine-sql/links.ts
+++ b/src/core/engine-sql/links.ts
@@ -21,14 +21,14 @@ import { PageMissingError } from '../engine-errors.ts';
 import { rederiveHiddenSql } from '../eligibility/sql.ts';
 import { QUARANTINE_FILTER_FRAGMENT } from '../quarantine.ts';
 import type { SqlExecutor } from './executor.ts';
 import type { LegacyUnscopedRead, ScopedRead } from './brands.ts';
 import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
-import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
+import type { RelationshipKey } from '../link-relationships.ts';
+import { refreshRelationshipsSql } from './link-temporal.ts';
 import { isTemporalLinkType, relationshipFilterSql, temporalLinkJoinSql, TEMPORAL_LINK_SELECT_SQL, annotateTemporalRow } from '../link-validity.ts';
 import type { LinkReadScope } from '../link-validity.ts';
-import { refreshRelationshipsSql } from './link-temporal.ts';
 
 /** Bounded link reads annotate rows with relationship status (never filter) when a temporal read is requested. */
 function finishTemporal(rows: unknown[], opts?: LinkReadScope): Link[] {
   const t = opts?.page?.count ? undefined : opts?.temporal;
   return (t ? rows.map(r => annotateTemporalRow(r as Link, t.asOf)) : rows) as Link[];
@@ -45,24 +45,26 @@ function temporalWalkFilter(alias: string, opts?: LinkReadScope) {
   return opts?.temporal ? trustedSql(`AND ${relationshipFilterSql(alias, { ...opts.temporal, excludePrivate: opts.excludePrivate })}`) : sqlFragment``;
 }
 
 const liveLinkEndpoints = sqlFragment`f.deleted_at IS NULL AND t.deleted_at IS NULL
   AND ${trustedSql(rederiveHiddenSql('pages', 'f'))} AND ${trustedSql(rederiveHiddenSql('pages', 't'))}`;
+/** `includeRederiveHidden` (the engine migration's copy of marked pages' links): the same live endpoints, marks not hiding them. */
+const deletedLinkEndpoints = sqlFragment`f.deleted_at IS NULL AND t.deleted_at IS NULL`;
 
 const ORIGIN_COLUMNS = { l: 'l.origin_page_id', l2: 'l2.origin_page_id' } as const;
 
 /**
  * Keeps an edge only while its origin page (the page that authored it) is live
  * and, under a source scope, inside that scope. An edge with no origin page
  * passes.
  */
-function liveOriginFilter(link: keyof typeof ORIGIN_COLUMNS, scope?: { sourceId?: string; sourceIds?: string[] }) {
+function liveOriginFilter(link: keyof typeof ORIGIN_COLUMNS, scope?: { sourceId?: string; sourceIds?: string[] }, includeRederiveHidden?: boolean) {
   const inScope = scope?.sourceIds?.length
     ? sqlFragment` AND lo.source_id = ANY(${scope.sourceIds}::text[])`
     : scope?.sourceId ? sqlFragment` AND lo.source_id = ${scope.sourceId}` : sqlFragment``;
   const col = trustedSql(ORIGIN_COLUMNS[link]);
-  return sqlFragment`AND (${col} IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = ${col} AND lo.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'lo'))}${inScope}))`;
+  return sqlFragment`AND (${col} IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = ${col} AND lo.deleted_at IS NULL${includeRederiveHidden ? sqlFragment`` : sqlFragment` AND ${trustedSql(rederiveHiddenSql('pages', 'lo'))}`}${inScope}))`;
 }
 
 /**
  * SQL pieces of an opt-in keyset page (LinkReadScope.page, #6876). Without a
  * page every piece renders master's statement text, so internal callers read
@@ -249,11 +251,11 @@ export async function addLinksBatch(exec: SqlExecutor, links: LinkBatchInput[]):
     // Temporal relation types also refresh their relationship state in the
     // same transaction; batches of plain references skip it entirely.
     if (!rows.some(r => isTemporalLinkType(r.link_type))) return (await insert(exec)).length;
     return exec.transaction(async tx => {
       const inserted = await insert(tx);
-      await refreshRelationships(tx, inserted);
+      await refreshRelationshipsSql(tx, inserted);
       return inserted.length;
     });
   }
 
 
@@ -301,11 +303,11 @@ export async function removeLinksByPagesAndSource(
          )
        RETURNING l.from_page_id, l.to_page_id, l.link_type`,
       [opts.linkSource],
       [payload],
     ) as RelationshipKey[];
-    await refreshRelationships(exec, rows);
+    await refreshRelationshipsSql(exec, rows);
     return rows.length;
   }
 
 
 export async function removeLink(
@@ -331,40 +333,40 @@ export async function removeLink(
           AND to_page_id = (SELECT id FROM pages WHERE slug = ${to} AND source_id = ${toSrc})
           AND link_type = ${linkType}
           AND link_source IS NOT DISTINCT FROM ${linkSource}
         RETURNING from_page_id, to_page_id, link_type
       `)).rows as unknown as RelationshipKey[];
-      await refreshRelationships(exec, rows);
+      await refreshRelationshipsSql(exec, rows);
       return rows.length;
     } else if (linkType !== undefined) {
       const rows = (await exec.run(sqlFragment`
         DELETE FROM links
         WHERE from_page_id = (SELECT id FROM pages WHERE slug = ${from} AND source_id = ${fromSrc})
           AND to_page_id = (SELECT id FROM pages WHERE slug = ${to} AND source_id = ${toSrc})
           AND link_type = ${linkType}
         RETURNING from_page_id, to_page_id, link_type
       `)).rows as unknown as RelationshipKey[];
-      await refreshRelationships(exec, rows);
+      await refreshRelationshipsSql(exec, rows);
       return rows.length;
     } else if (linkSource !== undefined) {
       const rows = (await exec.run(sqlFragment`
         DELETE FROM links
         WHERE from_page_id = (SELECT id FROM pages WHERE slug = ${from} AND source_id = ${fromSrc})
           AND to_page_id = (SELECT id FROM pages WHERE slug = ${to} AND source_id = ${toSrc})
           AND link_source IS NOT DISTINCT FROM ${linkSource}
         RETURNING from_page_id, to_page_id, link_type
       `)).rows as unknown as RelationshipKey[];
-      await refreshRelationships(exec, rows);
+      await refreshRelationshipsSql(exec, rows);
       return rows.length;
     } else {
       const rows = (await exec.run(sqlFragment`
         DELETE FROM links
         WHERE from_page_id = (SELECT id FROM pages WHERE slug = ${from} AND source_id = ${fromSrc})
           AND to_page_id = (SELECT id FROM pages WHERE slug = ${to} AND source_id = ${toSrc})
         RETURNING from_page_id, to_page_id, link_type
       `)).rows as unknown as RelationshipKey[];
-      await refreshRelationships(exec, rows);
+      await refreshRelationshipsSql(exec, rows);
       return rows.length;
     }
   }
 
 
@@ -372,10 +374,11 @@ export async function getLinks(exec: ScopedRead, slug: string, opts?: LinkReadSc
     const privacy = opts?.excludePrivate ? `AND ${privatePagesFilterForCaller('f')} AND ${privatePagesFilterForCaller('t')} AND ${privateLinkOriginFilterForCaller('l')}` : '';
     const tSel = opts?.temporal ? TEMPORAL_LINK_SELECT_SQL : '';
     const tJoin = opts?.temporal ? temporalLinkJoinSql('l', opts.excludePrivate) : '';
     const finish = (rows: unknown[]) => finishTemporal(rows, opts);
     const page = linkPageSql(opts, 'from');
+    const endpoints = opts?.includeRederiveHidden ? deletedLinkEndpoints : liveLinkEndpoints;
       // #2200: federated grant scopes ALL THREE page endpoints — from, to, AND
       // the origin (the page that authored the edge, surfaced as origin_slug):
       // an edge whose origin is outside the grant or deleted is dropped with
       // its context and origin_field. Remote MCP clients always land here.
       if (opts?.sourceIds && opts.sourceIds.length > 0) {
@@ -389,11 +392,11 @@ export async function getLinks(exec: ScopedRead, slug: string, opts?: LinkReadSc
           FROM links l
           JOIN pages f ON f.id = l.from_page_id
           JOIN pages t ON t.id = l.to_page_id
           LEFT JOIN pages o ON o.id = l.origin_page_id ${trustedSql(tJoin)}
           WHERE f.slug = ${slug} AND f.source_id = ANY(${ids}::text[]) AND t.source_id = ANY(${ids}::text[])
-            AND ${liveLinkEndpoints} ${liveOriginFilter('l', { sourceIds: ids })} ${trustedSql(privacy)}${page.where}
+            AND ${endpoints} ${liveOriginFilter('l', { sourceIds: ids }, opts.includeRederiveHidden)} ${trustedSql(privacy)}${page.where}
           ORDER BY l.id${page.limit}
         `);
         return finish(rows);
       }
       // v0.31.8 (D16) + #2200: the federated arm above is the first branch; the
@@ -414,11 +417,11 @@ export async function getLinks(exec: ScopedRead, slug: string, opts?: LinkReadSc
           FROM links l
           JOIN pages f ON f.id = l.from_page_id
           JOIN pages t ON t.id = l.to_page_id
           LEFT JOIN pages o ON o.id = l.origin_page_id ${trustedSql(tJoin)}
           WHERE f.slug = ${slug} AND f.source_id = ${opts.sourceId}
-            AND ${liveLinkEndpoints} ${liveOriginFilter('l')} ${trustedSql(privacy)}${page.where}
+            AND ${endpoints} ${liveOriginFilter('l', undefined, opts?.includeRederiveHidden)} ${trustedSql(privacy)}${page.where}
           ORDER BY l.id${page.limit}
         `);
         return finish(rows);
       }
       const rows = await runLinkRead(exec, opts, sqlFragment`
@@ -430,11 +433,11 @@ export async function getLinks(exec: ScopedRead, slug: string, opts?: LinkReadSc
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
         JOIN pages t ON t.id = l.to_page_id
         LEFT JOIN pages o ON o.id = l.origin_page_id ${trustedSql(tJoin)}
         WHERE f.slug = ${slug}
-          AND ${liveLinkEndpoints} ${liveOriginFilter('l')} ${trustedSql(privacy)}${page.where}
+          AND ${endpoints} ${liveOriginFilter('l', undefined, opts?.includeRederiveHidden)} ${trustedSql(privacy)}${page.where}
         ORDER BY l.id${page.limit}
       `);
       return finish(rows);
   }
 
@@ -522,11 +525,11 @@ export async function listLinkSources(
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
         JOIN pages t ON t.id = l.to_page_id
         ${sourceCondition}
         GROUP BY l.link_source
-        ORDER BY count DESC, l.link_source ASC NULLS LAST
+        ORDER BY count DESC, l.link_source COLLATE "C" ASC NULLS LAST
       `)).rows;
       return rows as unknown as { link_source: string | null; count: number }[];
   }
 
 
@@ -589,11 +592,11 @@ export async function findOrphanPages(exec: LegacyUnscopedRead, opts?: {
           JOIN pages src ON src.id = l.from_page_id
           WHERE l.to_page_id = p.id
             AND src.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'src'))} ${opts?.scopeInbound ? sourceScope('src', opts) : sqlFragment``} ${origin} ${opts?.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('src')} AND ${privateLinkOriginFilterForCaller('l')}`) : sqlFragment``}
         )
         ${outboundFilter}
-      ORDER BY p.slug
+      ORDER BY p.slug COLLATE "C"
     `)).rows;
     return rows as unknown as Array<{ slug: string; title: string; domain: string | null; type?: string | null; quarantined?: boolean; source_id?: string }>;
   }
 
 
@@ -631,21 +634,21 @@ function bfsWalkCtes(w: {
           WHERE ${w.step}`;
   const neighbours = w.direction === 'out' ? out : w.direction === 'in' ? into : sqlFragment`${out} UNION ALL ${into}`;
   const budget = sqlFragment`greatest(0, ${TRAVERSE_WALK_ROW_CAP + 1}::int - cardinality(bfs.visited))`;
   const limit = w.layerCap !== undefined && w.layerCap > 0 ? sqlFragment`least(${w.layerCap}::int, ${budget})` : budget;
   return sqlFragment`bfs(depth, frontier, visited) AS (
-        SELECT 0, array_agg(p.id ORDER BY p.slug, p.id), array_agg(p.id ORDER BY p.slug, p.id)
+        SELECT 0, array_agg(p.id ORDER BY p.slug COLLATE "C", p.id), array_agg(p.id ORDER BY p.slug COLLATE "C", p.id)
         FROM pages p WHERE ${w.seed}
         HAVING count(*) > 0
         UNION ALL
         SELECT bfs.depth + 1, n.next, bfs.visited || n.next
         FROM bfs CROSS JOIN LATERAL (
-          SELECT array_agg(c.id ORDER BY c.slug, c.id) AS next
+          SELECT array_agg(c.id ORDER BY c.slug COLLATE "C", c.id) AS next
           FROM (
-            SELECT DISTINCT nb.id, nb.slug FROM (${neighbours}) nb
+            SELECT DISTINCT nb.id, nb.slug COLLATE "C" AS slug FROM (${neighbours}) nb
             WHERE NOT EXISTS (SELECT 1 FROM unnest(bfs.visited) v(id) WHERE v.id = nb.id)
-            ORDER BY nb.slug, nb.id
+            ORDER BY nb.slug COLLATE "C", nb.id
             LIMIT ${limit}
           ) c
         ) n
         WHERE bfs.depth < ${w.maxLayer}::int AND n.next IS NOT NULL
       ),
@@ -685,26 +688,28 @@ export async function traverseGraph(
         step: sqlFragment`p2.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p2'))} ${privacy('p2', 'l')} ${sourceScope('p2', opts)} ${liveOriginFilter('l', opts)} ${temporalWalkFilter('l', opts)}`,
         layerCap: opts?.frontierCap,
       })}
       SELECT g.slug, g.source_id, g.title, g.type, g.depth,
         coalesce(
-          -- jsonb_agg(DISTINCT ...) collapses duplicate (to_slug, link_type)
+          -- SELECT DISTINCT collapses duplicate (to_slug, link_type)
           -- edges that originate from different provenance (markdown body
           -- vs frontmatter vs auto-extracted). The underlying links table
           -- preserves every row with its origin_page_id / link_source —
           -- the dedup is presentation-only for the legacy traverseGraph
-          -- aggregation. See plan Bug 6/10.
-          (SELECT jsonb_agg(DISTINCT jsonb_build_object('to_slug', p3.slug, 'link_type', l2.link_type))
-           FROM links l2
-           JOIN pages p3 ON p3.id = l2.to_page_id
-           WHERE l2.from_page_id = g.id AND p3.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p3'))} ${privacy('p3', 'l2')} ${sourceScope('p3', opts)} ${liveOriginFilter('l2', opts)} ${temporalWalkFilter('l2', opts)}),
+          -- aggregation. See plan Bug 6/10. The pairs list in byte order,
+          -- as PGLite and the Rust store give them on every locale.
+          (SELECT jsonb_agg(jsonb_build_object('to_slug', e.to_slug, 'link_type', e.link_type) ORDER BY e.to_slug COLLATE "C", e.link_type COLLATE "C")
+           FROM (SELECT DISTINCT p3.slug AS to_slug, l2.link_type
+                 FROM links l2
+                 JOIN pages p3 ON p3.id = l2.to_page_id
+                 WHERE l2.from_page_id = g.id AND p3.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p3'))} ${privacy('p3', 'l2')} ${sourceScope('p3', opts)} ${liveOriginFilter('l2', opts)} ${temporalWalkFilter('l2', opts)}) e),
           '[]'::jsonb
         ) as links
       FROM (SELECT p.id, p.slug, p.source_id, p.title, p.type, w.depth
             FROM walk w JOIN pages p ON p.id = w.id
             WHERE w.pos <= ${TRAVERSE_WALK_ROW_CAP}::int) g
-      ORDER BY g.depth, g.slug, g.source_id
+      ORDER BY g.depth, g.slug COLLATE "C", g.source_id COLLATE "C"
     `)).rows;
 
     return rows.map((r: Record<string, unknown>) => ({
       slug: r.slug as string,
       source_id: r.source_id as string,
@@ -733,10 +738,12 @@ export async function traversePathsDetailed(
     // private or deleted page neither anchors, relays nor terminates a path;
     // an edge whose origin page is deleted or out of scope is not walked.
     // The walk visits pages at depth < `depth`; each qualifying edge is
     // returned once, at one past the depth of its shallower visited endpoint
     // on the walked side ('both' counts either endpoint).
+    // Ties on depth, slugs and sources break by link_type in byte order, then
+    // link id, so every engine returns one order (the Rust store sorts the same way).
     const walk = bfsWalkCtes({
       seed: sqlFragment`p.slug = ${slug} AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} ${privacy('p')} ${sourceScope('p', opts)}`,
       maxLayer: depth - 1,
       direction,
       step: sqlFragment`p2.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p2'))} ${privacy('p2', 'l')} ${linkTypeFilter} ${temporalWalkFilter('l', opts)} ${sourceScope('p2', opts)} ${liveOriginFilter('l', opts)}`,
@@ -744,32 +751,32 @@ export async function traversePathsDetailed(
     const visited = sqlFragment`nodes AS (SELECT p.id, p.slug, p.source_id, w.depth FROM walk w JOIN pages p ON p.id = w.id WHERE w.pos <= ${TRAVERSE_WALK_ROW_CAP}::int)`;
     const walkTruncated = sqlFragment`(SELECT count(*) FROM walk) > ${TRAVERSE_WALK_ROW_CAP}::int AS walk_truncated`;
     const edges = direction === 'out'
       ? sqlFragment`w.id as from_id, w.slug as from_slug, w.source_id as from_source_id,
                p2.id as to_id, p2.slug as to_slug, p2.source_id as to_source_id,
-               l.link_type, l.context, w.depth + 1 as depth
+               l.id AS link_id, l.link_type, l.context, w.depth + 1 as depth
         FROM nodes w
         JOIN links l ON l.from_page_id = w.id
         JOIN pages p2 ON p2.id = l.to_page_id
         WHERE w.depth < ${depth}
           AND p2.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p2'))} ${privacy('p2', 'l')}
           ${linkTypeFilter} ${temporalWalkFilter('l', opts)}
           ${sourceScope('p2', opts)} ${liveOriginFilter('l', opts)}`
       : direction === 'in'
         ? sqlFragment`p2.id as from_id, p2.slug as from_slug, p2.source_id as from_source_id,
                w.id as to_id, w.slug as to_slug, w.source_id as to_source_id,
-               l.link_type, l.context, w.depth + 1 as depth
+               l.id AS link_id, l.link_type, l.context, w.depth + 1 as depth
         FROM nodes w
         JOIN links l ON l.to_page_id = w.id
         JOIN pages p2 ON p2.id = l.from_page_id
         WHERE w.depth < ${depth}
           AND p2.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p2'))} ${privacy('p2', 'l')}
           ${linkTypeFilter} ${temporalWalkFilter('l', opts)}
           ${sourceScope('p2', opts)} ${liveOriginFilter('l', opts)}`
         : sqlFragment`pf.id as from_id, pf.slug as from_slug, pf.source_id as from_source_id,
                pt.id as to_id, pt.slug as to_slug, pt.source_id as to_source_id,
-               l.link_type, l.context, e.depth + 1 as depth
+               l.id AS link_id, l.link_type, l.context, e.depth + 1 as depth
         FROM (
           SELECT l.id AS link_id, wf.depth FROM nodes wf
           JOIN links l ON l.from_page_id = wf.id
           LEFT JOIN nodes wt ON wt.id = l.to_page_id
           WHERE wt.id IS NULL OR wf.depth <= wt.depth
@@ -788,15 +795,17 @@ export async function traversePathsDetailed(
           ${linkTypeFilter} ${temporalWalkFilter('l', opts)}
           ${sourceScope('pf', opts)}
           ${sourceScope('pt', opts)} ${liveOriginFilter('l', opts)}`;
     const rows = (await exec.run(sqlFragment`
       WITH RECURSIVE ${walk}, ${visited}
-      SELECT ${walkTruncated}, ${edges}
-      ORDER BY depth, from_slug, to_slug, from_source_id, to_source_id
+      SELECT * FROM (SELECT ${walkTruncated}, ${edges}) e
+      ORDER BY depth, from_slug COLLATE "C", to_slug COLLATE "C", from_source_id COLLATE "C", to_source_id COLLATE "C", link_type COLLATE "C", link_id
       LIMIT ${TRAVERSE_PATH_ROW_CAP + 1}
     `)).rows;
 
+    // Ties between two links of one edge pair go by link type in byte order, then link id, so
+    // every engine returns them, and keeps the same duplicate below, in one order.
     // Row cap: the LIMIT above fetched CAP + 1 rows; the probe row only tells
     // us the walk overflowed and is dropped with everything past the cap.
     const truncated = rows.length > TRAVERSE_PATH_ROW_CAP || (rows as Array<{ walk_truncated?: boolean }>).some((r) => r.walk_truncated === true);
     const bounded = (truncated ? rows.slice(0, TRAVERSE_PATH_ROW_CAP) : rows) as Record<string, unknown>[];
     // Duplicate link rows (same edge, different provenance) collapse here.

```

### src/core/engine-sql/tags.ts
```diff
diff --git a/src/core/engine-sql/tags.ts b/src/core/engine-sql/tags.ts
index a7970a998a..a87710cf71 100644
--- a/src/core/engine-sql/tags.ts
+++ b/src/core/engine-sql/tags.ts
@@ -26,13 +26,13 @@ export async function getTags(
         ? sqlFragment`source_id = ANY(${opts.sourceIds}::text[])`
         : sqlFragment`source_id = ${opts?.sourceId ?? 'default'}`;
     const privacy = opts?.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('pages')}`) : sqlFragment``;
     const live = opts?.liveOnly ? sqlFragment`AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))}` : sqlFragment``;
     const { rows } = await exec.run<{ tag: string }>(sqlFragment`
-      SELECT DISTINCT tag FROM tags
+      SELECT DISTINCT tag COLLATE "C" AS tag FROM tags
       WHERE page_id IN (SELECT id FROM pages WHERE slug = ${slug} AND ${scope} ${privacy} ${live})
-      ORDER BY tag
+      ORDER BY tag COLLATE "C"
     `);
     return rows.map((r) => r.tag);
   }
 
 /**

```

### src/core/engine-sql/timeline.ts
```diff
diff --git a/src/core/engine-sql/timeline.ts b/src/core/engine-sql/timeline.ts
index af2e230ab3..7d6ba2fbdf 100644
--- a/src/core/engine-sql/timeline.ts
+++ b/src/core/engine-sql/timeline.ts
@@ -128,13 +128,24 @@ export async function getTimeline(exec: LegacyUnscopedRead, slug: string, opts?:
 
 
   // ── v0.42.x Life Chronicle (#2390) timeline reads ───────────────────────
   // Shared shape: timeline_entries JOIN depth page (deleted_at IS NULL) LEFT
   // JOIN event page; hide soft-deleted event projections (read-time, not just
-  // doctor); order by COALESCE(event effective_date, date) for intra-day
-  // sequence. Source scope: federated sourceIds[] > scalar sourceId > unscoped.
+  // doctor); order by COALESCE(event effective_date, UTC midnight of date)
+  // for intra-day sequence. Source scope: federated sourceIds[] > scalar sourceId > unscoped.
   // ep=true: the ep LEFT JOIN carries the same scope so out-of-scope event fields null out (#2200 origin-join shape).
+  // UTC pin: these four reads never follow the session TimeZone. An event's
+  // effective_date prints as its UTC instant ('YYYY-MM-DD HH:MM:SS[.ffffff]+00'),
+  // a plain row orders at UTC midnight of its day, and the no-date default of
+  // getOnThisDay / getLastSeen is the UTC day (finalizeLastSeen counts days_ago
+  // from the UTC day too). PGLite opens in the host zone; Postgres and the Rust
+  // store open in theirs, so a session-zone read printed different text per engine.
+const UTC_EFFECTIVE_DATE = sqlFragment`CASE WHEN isfinite(ep.effective_date)
+               THEN regexp_replace((ep.effective_date AT TIME ZONE 'UTC')::text, '( BC)?$', '+00\\1')
+               ELSE ep.effective_date::text END`;
+const UTC_DAY_START = sqlFragment`(te.date::timestamp AT TIME ZONE 'UTC')`;
+const UTC_TODAY = sqlFragment`(now() AT TIME ZONE 'UTC')::date`;
 function chronicleSourceCond(opts?: PageReadScope, ep = false) {
     const privacy = opts?.excludePrivate && !ep
       ? trustedSql(`AND ${privatePagesFilterForCaller('p')} AND ${privateTimelineEventFilterForCaller('te')}`)
       : sqlFragment``;
     if (opts?.sourceIds && opts.sourceIds.length > 0)
@@ -151,20 +162,20 @@ export async function getTimelineForDate(exec: LegacyUnscopedRead, date: string,
     const upper = opts?.week ? sqlFragment`(date_trunc('week', ${date}::date) + interval '6 days')::date` : sqlFragment`${date}::date`;
     const rows = (await exec.run(sqlFragment`
       SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
              te.page_id, p.slug AS page_slug,
              te.event_page_id, ep.slug AS event_slug,
-             ep.effective_date::text AS effective_date,
+             ${UTC_EFFECTIVE_DATE} AS effective_date,
              ep.frontmatter->'event'->>'kind' AS kind
       FROM timeline_entries te
       JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
       LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
       WHERE te.date >= ${lower} AND te.date <= ${upper}
         AND ${trustedSql(rederiveHiddenSql('timeline_entries', 'te'))}
         AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
         ${chronicleSourceCond(opts)}
-      ORDER BY COALESCE(ep.effective_date, te.date::timestamptz) ASC, te.id ASC
+      ORDER BY COALESCE(ep.effective_date, ${UTC_DAY_START}) ASC, te.id ASC
       LIMIT ${limit}`)).rows;
     return rows as unknown as ChronicleTimelineRow[];
   }
 
 
@@ -173,34 +184,34 @@ export async function getSince(exec: LegacyUnscopedRead, date: string, opts?: Ch
     const kindCond = opts?.kind ? sqlFragment`AND ep.frontmatter->'event'->>'kind' = ${opts.kind}` : sqlFragment``;
     const rows = (await exec.run(sqlFragment`
       SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
              te.page_id, p.slug AS page_slug,
              te.event_page_id, ep.slug AS event_slug,
-             ep.effective_date::text AS effective_date,
+             ${UTC_EFFECTIVE_DATE} AS effective_date,
              ep.frontmatter->'event'->>'kind' AS kind
       FROM timeline_entries te
       JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
       LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
       WHERE te.date >= ${date}::date
         AND ${trustedSql(rederiveHiddenSql('timeline_entries', 'te'))}
         AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
         ${kindCond}
         ${chronicleSourceCond(opts)}
-      ORDER BY COALESCE(ep.effective_date, te.date::timestamptz) ASC, te.id ASC
+      ORDER BY COALESCE(ep.effective_date, ${UTC_DAY_START}) ASC, te.id ASC
       LIMIT ${limit}`)).rows;
     return rows as unknown as ChronicleTimelineRow[];
   }
 
 
 export async function getOnThisDay(exec: LegacyUnscopedRead, opts?: PageReadScope & { date?: string; limit?: number }): Promise<ChronicleTimelineRow[]> {
     const limit = opts?.limit ?? 50;
-    const target = opts?.date ? sqlFragment`${opts.date}::date` : sqlFragment`current_date`;
+    const target = opts?.date ? sqlFragment`${opts.date}::date` : UTC_TODAY;
     const rows = (await exec.run(sqlFragment`
       SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
              te.page_id, p.slug AS page_slug,
              te.event_page_id, ep.slug AS event_slug,
-             ep.effective_date::text AS effective_date,
+             ${UTC_EFFECTIVE_DATE} AS effective_date,
              ep.frontmatter->'event'->>'kind' AS kind
       FROM timeline_entries te
       JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
       LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
       WHERE EXTRACT(MONTH FROM te.date) = EXTRACT(MONTH FROM ${target})
@@ -226,11 +237,11 @@ export async function getLastSeen(exec: LegacyUnscopedRead, entitySlug: string,
     // <= asof/today or a scheduled event reads as "seen today". Mirrors
     // getOnThisDay's `te.date < target` bound.
     // The newest sighting is the newest projected day (te.date is already the
     // chronicle.tz local day); the event instant only orders within a day, so
     // a late-evening event never outranks a plain row dated the next day.
-    const seenThrough = opts?.asof ? sqlFragment`${opts.asof}::date` : sqlFragment`current_date`;
+    const seenThrough = opts?.asof ? sqlFragment`${opts.asof}::date` : UTC_TODAY;
     const likeSlug = entitySlug.replace(/[\\%_]/g, (c) => '\\' + c);
     const rows = (await exec.run(sqlFragment`
       SELECT te.date::text AS last_date, ep.slug AS last_event_slug
       FROM timeline_entries te
       JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
@@ -249,11 +260,11 @@ export async function getLastSeen(exec: LegacyUnscopedRead, entitySlug: string,
                OR w.name LIKE ${'%[[' + likeSlug + ']]%'} ESCAPE '\\'
                OR w.name LIKE ${'%[[' + likeSlug + '|%'} ESCAPE '\\'
           ))
         )
         ${chronicleSourceCond(opts)}
-      ORDER BY te.date DESC, COALESCE(ep.effective_date, te.date::timestamptz) DESC, te.id DESC
+      ORDER BY te.date DESC, COALESCE(ep.effective_date, ${UTC_DAY_START}) DESC, te.id DESC
       LIMIT 1`)).rows;
     const row = rows[0] as { last_date?: string; last_event_slug?: string } | undefined;
     return finalizeLastSeen(entitySlug, row?.last_date ?? null, row?.last_event_slug ?? null, opts?.asof);
   }
 
@@ -278,15 +289,18 @@ export async function upsertEventProjection(exec: SqlExecutor, opts: { depthSlug
 export interface TimelineRowRemoval { id: number; date: string; source: string; summary: string; detail: string; removed: boolean }
 
 /** One stored non-event timeline row whose detail a write refreshes: `detail` is the preimage, `next` the new text. */
 export interface TimelineDetailRefresh { id: number; detail: string; next: string | undefined }
 
-const REMOVE_TIMELINE_ROWS_SQL = `DELETE FROM timeline_entries t USING jsonb_to_recordset($2::text::jsonb) AS d(id integer,date date,source text,summary text,detail text,removed boolean)
+/** One timeline bullet of a page body the fence projection inserts as the page's own row (`date` is `YYYY-MM-DD`). */
+export interface CanonicalTimelineRow { date: string; source: string; summary: string; detail: string }
+
+export const REMOVE_TIMELINE_ROWS_SQL = `DELETE FROM timeline_entries t USING jsonb_to_recordset($2::text::jsonb) AS d(id integer,date date,source text,summary text,detail text,removed boolean)
         WHERE t.page_id=$1 AND t.event_page_id IS NULL AND t.id=d.id AND t.date=d.date AND t.source=d.source
           AND t.summary=d.summary AND t.detail=d.detail RETURNING t.date::text AS date, d.removed`;
 
-const UPDATE_TIMELINE_DETAILS_SQL = `UPDATE timeline_entries t SET detail=r.next FROM jsonb_to_recordset($2::text::jsonb) AS r(id integer,detail text,next text)
+export const UPDATE_TIMELINE_DETAILS_SQL = `UPDATE timeline_entries t SET detail=r.next FROM jsonb_to_recordset($2::text::jsonb) AS r(id integer,detail text,next text)
         WHERE t.page_id=$1 AND t.event_page_id IS NULL AND t.id=r.id AND t.detail=r.detail`;
 
 /**
  * Deletes the page's own (non-event) timeline rows that `rows` name and that still match them field for field, and
  * returns each deleted row's date and `removed` mark (`BrainEngine.removeTimelineRows`). Event projections
@@ -294,9 +308,33 @@ const UPDATE_TIMELINE_DETAILS_SQL = `UPDATE timeline_entries t SET detail=r.next
  */
 export async function removeTimelineRows(exec: SqlExecutor, pageId: number, rows: readonly TimelineRowRemoval[]): Promise<Array<{ date: string; removed: boolean }>> {
   return exec.executeRaw<{ date: string; removed: boolean }>(REMOVE_TIMELINE_ROWS_SQL, [pageId, JSON.stringify(rows)]);
 }
 
+const INSERT_CANONICAL_TIMELINE_SQL = `INSERT INTO timeline_entries (page_id,date,source,summary,detail)
+    SELECT $1,r.date::date,r.source,r.summary,r.detail FROM jsonb_to_recordset($2::text::jsonb) AS r(ord integer,date text,source text,summary text,detail text)
+    ORDER BY r.ord
+    ON CONFLICT (page_id,date,md5(summary),source) DO NOTHING`;
+
+/**
+ * Inserts the page's own timeline rows in `rows` order; a row equal on (date, summary, source) to a stored row of the
+ * page is skipped (`BrainEngine.insertCanonicalTimelineRows`). The page id is not checked for soft deletion.
+ */
+export async function insertCanonicalTimelineRows(exec: SqlExecutor, pageId: number, rows: readonly CanonicalTimelineRow[]): Promise<void> {
+  await exec.executeRaw(INSERT_CANONICAL_TIMELINE_SQL, [pageId, JSON.stringify(rows.map((row, ord) => ({ ord, ...row })))]);
+}
+
+/**
+ * The id of the newest timeline row of the page (deleted or not) at `slug` in `sourceId` on `date` whose summary is
+ * `summary`, event rows included, or null (`BrainEngine.readNewestTimelineEntryId`): the row add_timeline_entry just
+ * wrote, whose write-gate receipt it records (persistence/semantic-pages.ts). Runs in the caller's transaction.
+ */
+export async function readNewestTimelineEntryId(exec: SqlExecutor, sourceId: string, slug: string, date: string, summary: string): Promise<number | null> {
+  const [row] = await exec.executeRaw<{ id: number | string }>(`SELECT t.id FROM timeline_entries t JOIN pages p ON p.id = t.page_id
+      WHERE p.source_id = $1 AND p.slug = $2 AND t.date = $3::date AND t.summary = $4 ORDER BY t.id DESC LIMIT 1`, [sourceId, slug, date, summary]);
+  return row ? Number(row.id) : null;
+}
+
 /** Replaces the detail of the page's own (non-event) rows named in `rows` with `next` when the stored detail still equals `detail` (`BrainEngine.updateTimelineDetails`). */
 export async function updateTimelineDetails(exec: SqlExecutor, pageId: number, rows: readonly TimelineDetailRefresh[]): Promise<void> {
   await exec.executeRaw(UPDATE_TIMELINE_DETAILS_SQL, [pageId, JSON.stringify(rows)]);
 }

```

### src/core/engine-sql/sources.ts
```diff
diff --git a/src/core/engine-sql/sources.ts b/src/core/engine-sql/sources.ts
index a6f444c335..69e6f53d3e 100644
--- a/src/core/engine-sql/sources.ts
+++ b/src/core/engine-sql/sources.ts
@@ -3,18 +3,19 @@
  * W1-extended). Statement text is PostgresEngine's master text (SQL-text
  * golden `sql-text/sources.json`); PGLite runs the same statements
  * (docs/designs/refactor-wave-1/w1-inventory.md). `listAllSources` was
  * unscoped on master (EO4 inventory), so it takes `LegacyUnscopedRead`.
  */
+import { rehomeNeedsRederiveSql } from '../facts/purge-schema.ts';
 import type { SourceDetailRow, SourceRow } from '../engine.ts';
 import { SOURCE_CONFIG_OBJECT_SQL } from '../source-config-sql.ts';
-import { jsonbParam, type SqlExecutor } from './executor.ts';
+import { jsonbParam, type RawQuery, type SqlExecutor } from './executor.ts';
 import type { LegacyUnscopedRead } from './brands.ts';
-import type { RawQuery } from './executor.ts';
-import { sqlFragment, trustedSql } from './fragment.ts';
-import { renderFragment } from './fragment.ts';
+import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
 import { ANY_OWNER_ONLY_SQL, OWNER_ONLY_LINEAGE_PRESENT_SQL } from '../access/owner-only.ts';
+import { remoteReadFloorSql } from '../search/private-visibility.ts';
+import { quarantineFilterFragment } from '../quarantine.ts';
 
 function parseSourceConfig(raw: unknown): Record<string, unknown> {
   if (typeof raw === 'string') {
     try {
       const parsed = JSON.parse(raw);
@@ -31,22 +32,23 @@ export async function listAllSources(exec: LegacyUnscopedRead, opts?: {
   localPathOnly?: boolean;
 }): Promise<SourceRow[]> {
     // v0.38: lean per-source enumeration for autopilot dispatch + doctor.
     // Filters at SQL so the autopilot tick stays one query regardless of
     // how many archived rows exist. ORDER BY (id='default') DESC, id
-    // matches sources-ops.listSources for operator-output stability.
+    // matches sources-ops.listSources for operator-output stability. COLLATE "C" on the id tie-break keeps a Postgres
+    // server with a linguistic locale (en_US.utf8) in the byte order PGLite and the Rust engine give.
     // localPathOnly skips pure-DB sources so autopilot fan-out doesn't
     // dispatch jobs that would fall back to the global sync.repo_path, and
     // the storage shelf, whose cycle is always skipped (GST-1943).
     const includeArchived = opts?.includeArchived === true;
     const localPathOnly = opts?.localPathOnly === true;
     const { rows } = await exec.run(sqlFragment`
       SELECT id, name, local_path, last_sync_at, config
         FROM sources
        WHERE (${includeArchived} OR archived IS NOT TRUE)
          AND (${!localPathOnly} OR (local_path IS NOT NULL AND config->>'role' IS DISTINCT FROM 'storage_manifest'))
-       ORDER BY (id = 'default') DESC, id
+       ORDER BY (id = 'default') DESC, id COLLATE "C"
     `);
     return rows.map((r) => ({
       id: r.id as string,
       name: (r.name as string | null) ?? null,
       local_path: (r.local_path as string | null) ?? null,
@@ -93,10 +95,16 @@ export async function updateSourceConfig(exec: SqlExecutor, sourceId: string, pa
        WHERE id = ${sourceId}
     `);
     return affectedRows > 0;
   }
 
+/** Sets the source's display `name` (`sources rename`). Returns whether the source exists; an unknown id changes nothing. */
+export async function renameSource(exec: SqlExecutor, sourceId: string, name: string): Promise<boolean> {
+  const { affectedRows } = await exec.run(sqlFragment`UPDATE sources SET name = ${name} WHERE id = ${sourceId}`);
+  return affectedRows > 0;
+}
+
 /** One active source with its raw config (`listActiveSourceConfigs`). */
 export interface ActiveSourceConfigRow { id: string; config: unknown; archived: boolean }
 
 /**
  * The active sources with their raw config, by id: the read that scopes a legacy remote caller to the sources it may see
@@ -119,100 +127,248 @@ export async function readSourceRow(exec: RawQuery, sourceId: string): Promise<S
 export async function lockSourceRow(exec: SqlExecutor, sourceId: string): Promise<SourceCheckRow | null> {
   const [row] = await exec.executeRaw<SourceCheckRow>('SELECT id, local_path, config, archived FROM sources WHERE id=$1 FOR UPDATE', [sourceId]);
   return row ?? null;
 }
 
-/** One source with the columns import and contextual retrieval read, or null for an unknown id. Rows come back as the driver returns them. */
-export async function getSource(exec: RawQuery, sourceId: string): Promise<SourceDetailRow | null> {
-  const rows = await exec.executeRaw<SourceDetailRow>(
-    `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at,
-            contextual_retrieval_mode, trust_frontmatter_overrides
-     FROM sources WHERE id = $1`,
-    [sourceId],
-  );
-  return rows[0] ?? null;
+/**
+ * Takes the source row's lock (`SELECT id FROM sources WHERE id=$1 FOR UPDATE`) for the rest of the caller's transaction,
+ * reading nothing back; an unknown source is a no-op. The publication transaction of a `sourceExclusive` mutation takes it
+ * before any other publication statement (persistence/coordinator.ts).
+ */
+export async function lockSourceForUpdate(exec: SqlExecutor, sourceId: string): Promise<void> {
+  await exec.executeRaw('SELECT id FROM sources WHERE id=$1 FOR UPDATE', [sourceId]);
 }
 
 /**
- * Local paths of every source that has one, unscoped on master (`withSourceFilesystemLock` read it through
- * `executeRaw`). Empty strings are dropped as well as NULLs.
+ * Whether a writer binding claims the source's current incarnation (classic sync refuses a claimed source while managed
+ * persistence is off). False for an unknown source. The text is the statement sync-authority.ts ran through executeRaw.
  */
-export async function listSourceLocalPaths(exec: LegacyUnscopedRead): Promise<string[]> {
-  const { rows } = await exec.query<{ local_path: string }>(`SELECT local_path FROM sources WHERE local_path IS NOT NULL AND local_path <> ''`);
-  return rows.map(r => r.local_path);
+export const SOURCE_CLAIMED_SQL = `SELECT
+    EXISTS(SELECT 1 FROM persistence_source_bindings WHERE source_id=s.id AND source_incarnation=s.incarnation) AS claimed
+    FROM sources s WHERE s.id=$1`;
+
+/** True when a writer binding claims the source's current incarnation; false when none does or the source is unknown. Unscoped on master. */
+export async function isSourceClaimed(exec: LegacyUnscopedRead, sourceId: string): Promise<boolean> {
+  const [row] = await exec.executeRaw<{ claimed: boolean }>(SOURCE_CLAIMED_SQL, [sourceId]);
+  return row?.claimed === true;
 }
 
-/** The engine's own executeRaw (or a persistence view's), so access/owner-only.ts runs the same statement on either. */
-export interface OwnerOnlyRead {
-  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
+/** The chunker version the source's last full sync stamped, or null. Unscoped on master. */
+export async function readSourceChunkerVersion(exec: LegacyUnscopedRead, sourceId: string): Promise<string | null> {
+  const [row] = await exec.executeRaw<{ chunker_version: string | null }>('SELECT chunker_version FROM sources WHERE id = $1', [sourceId]);
+  return row?.chunker_version ?? null;
 }
 
+/** Stamps the chunker version a full sync of the source used; an unknown source changes nothing. */
+export async function setSourceChunkerVersion(exec: SqlExecutor, sourceId: string, version: string): Promise<void> {
+  await exec.executeRaw('UPDATE sources SET chunker_version = $1 WHERE id = $2', [version, sourceId]);
+}
+
+/** The 0-change sync heartbeat statement (src/core/sync-upstream.ts), verbatim. */
+export const SOURCE_SYNC_HEARTBEAT_SQL = 'UPDATE sources SET last_sync_at = now() WHERE id = $1';
+
 /**
- * Does the brain hold an owner-only source, archived ones included, or (with `lineage` on, the v320 lineage function
- * the schema carries, see access/owner-only.ts `ownerOnlyLineageReadable`) a row derived from a removed one? No row counts as yes (fail closed).
+ * The 0-change sync heartbeat: stamps `last_sync_at` with the database clock and leaves `last_commit` alone, so doctor's
+ * sync freshness sees a quiet source as synced. An unknown source changes nothing.
  */
-export async function readOwnerOnlySourcesPresent(exec: OwnerOnlyRead, lineage: boolean = false): Promise<boolean> {
-  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(lineage ? OWNER_ONLY_LINEAGE_PRESENT_SQL : ANY_OWNER_ONLY_SQL)} AS present`);
-  const [row] = await exec.executeRaw<{ present: boolean }>(text, params);
-  return row?.present !== false;
+export async function writeSourceSyncHeartbeat(exec: SqlExecutor, sourceId: string): Promise<void> {
+  await exec.executeRaw(SOURCE_SYNC_HEARTBEAT_SQL, [sourceId]);
 }
 
-/** One source's raw `config` for the owner-only test, or null when the source is missing (`sourceIsOwnerOnly`). */
-export async function readOwnerOnlySourceConfig(exec: OwnerOnlyRead, sourceId: string): Promise<{ config: unknown } | null> {
-  const rows = await exec.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1', [sourceId]);
-  return rows[0] ?? null;
+/** What sync observed of the checkout's Git upstream (`observeUpstream` in sync-upstream.ts). */
+export interface SourceUpstreamObservation { checkedAt: string; commit: string; behind: number | null }
+/** The statement `recordUpstreamObservation` (src/core/sync-upstream.ts) sends, verbatim. */
+export const SOURCE_UPSTREAM_OBSERVATION_SQL = `UPDATE sources SET upstream_checked_at = CASE WHEN upstream_commit = $3 AND upstream_checked_at > $2::timestamptz THEN upstream_checked_at ELSE $2::timestamptz END,
+  upstream_commit=$3,upstream_behind=$4 WHERE id=$1`;
+
+/**
+ * The sync's upstream observation: sets `upstream_checked_at` (an ISO time), `upstream_commit` and `upstream_behind`
+ * (null when the synced commit is unknown). A check time never moves back for the same upstream commit (#9933): a failed
+ * fetch empties FETCH_HEAD and the reflog can be older than the no-change fetch already recorded. An unknown source
+ * changes nothing.
+ */
+export async function writeSourceUpstreamObservation(exec: SqlExecutor, sourceId: string, observed: SourceUpstreamObservation): Promise<void> {
+  await exec.executeRaw(SOURCE_UPSTREAM_OBSERVATION_SQL, [sourceId, observed.checkedAt, observed.commit, observed.behind]);
 }
 
-export async function listLocalPathSources(exec: RawQuery): Promise<LocalPathSourceRow[]> {
-  return exec.executeRaw<LocalPathSourceRow>(`SELECT id, local_path, archived FROM sources WHERE local_path IS NOT NULL`);
+/** The commit the source's last sync advanced to (`last_commit`), or null before the first sync and for an unknown source. */
+export async function readSourceLastCommit(exec: LegacyUnscopedRead, sourceId: string): Promise<string | null> {
+  const [row] = await exec.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [sourceId]);
+  return row?.last_commit ?? null;
 }
 
 /**
- * Every source row ordered by id, each carrying whether `default` holds a live page, in one statement (the request
- * config snapshot's `sources` read, #7147). Unscoped on master.
+ * Advances the source's sync anchor: stamps last_commit and last_sync_at (the database clock), and newest_content_at
+ * too when `newestContentAt` is given (null clears it; undefined keeps it). An unknown source changes nothing.
  */
-export async function listSourceRoutingRows(exec: RawQuery): Promise<SourceRoutingRow[]> {
-  return exec.executeRaw<SourceRoutingRow>(
-    `SELECT id, local_path, archived, config, EXISTS (SELECT 1 FROM pages WHERE source_id = 'default' AND deleted_at IS NULL) AS default_has_pages FROM sources ORDER BY id`,
-  );
+export async function advanceSourceCommit(exec: SqlExecutor, sourceId: string, commit: string, newestContentAt?: string | null): Promise<void> {
+  if (newestContentAt !== undefined) {
+    await exec.executeRaw(
+      `UPDATE sources SET last_commit = $1, last_sync_at = now(), newest_content_at = $3 WHERE id = $2`,
+      [commit, sourceId, newestContentAt],
+    );
+  } else {
+    await exec.executeRaw(
+      `UPDATE sources SET last_commit = $1, last_sync_at = now() WHERE id = $2`,
+      [commit, sourceId],
+    );
+  }
 }
 
 /**
- * Live pages in `default`, live pages elsewhere, and the number of non-default sources holding a live page (the
- * default-write guard). Soft-deleted pages are left out. Unscoped on master.
+ * Every source id, archived sources included, in byte order of the id: the read scope of a caller with no source
+ * (ops/backlinks-paged.ts). `COLLATE "C"` keeps a Postgres server with a linguistic locale (en_US.utf8) in the order
+ * PGLite and the Rust engine give. Unscoped on master.
  */
-export async function countDefaultSourceSplit(exec: RawQuery): Promise<DefaultSourceSplit> {
-  const rows = await exec.executeRaw<{
-    default_pages: number | string | bigint | null;
-    non_default_pages: number | string | bigint | null;
-    non_default_sources: number | string | bigint | null;
-  }>(
-    `SELECT
-       COALESCE(SUM(CASE WHEN source_id = 'default' THEN 1 ELSE 0 END), 0) AS default_pages,
-       COALESCE(SUM(CASE WHEN source_id <> 'default' THEN 1 ELSE 0 END), 0) AS non_default_pages,
-       COUNT(DISTINCT source_id) FILTER (WHERE source_id <> 'default') AS non_default_sources
-     FROM pages
-     WHERE deleted_at IS NULL`,
-  );
-  const r = rows[0];
-  return {
-    defaultPages: Number(r?.default_pages) || 0,
-    nonDefaultPages: Number(r?.non_default_pages) || 0,
-    nonDefaultSources: Number(r?.non_default_sources) || 0,
-  };
+export async function listSourceIds(exec: LegacyUnscopedRead): Promise<string[]> {
+  const rows = await exec.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id COLLATE "C"');
+  return rows.map(r => r.id);
+}
+
+/** The only source's id, or null when the brain has none or more than one (corpus-source.ts, sweep, doctor memory_writeback). Unscoped on master. */
+export async function readSoleSourceId(exec: LegacyUnscopedRead): Promise<string | null> {
+  // The order never reaches output: an id is returned only when exactly one row exists, so no order changes the result.
+  const rows = await exec.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id LIMIT 2');
+  return rows.length === 1 ? rows[0]!.id : null;
+}
+
+/** `default` when it exists, else the lowest id in byte order, else null (doctor origin_twins). Unscoped on master. */
+export async function readFirstSourceId(exec: LegacyUnscopedRead): Promise<string | null> {
+  const [row] = await exec.executeRaw<{ id: string }>(`SELECT id FROM sources ORDER BY (id = 'default') DESC, id COLLATE "C" LIMIT 1`);
+  return row?.id ?? null;
 }
 
+/**
+ * Locks every source row (`FOR UPDATE`, or `FOR SHARE`) until the caller's transaction ends (persistence deactivation,
+ * pre-activation release, skill activation).
+ */
+export async function lockAllSourceRows(exec: SqlExecutor, mode: 'update' | 'share'): Promise<void> {
+  // Plain ORDER BY id on purpose, not COLLATE "C": the same lock order as topology-locks.ts and core-guard.ts, so no deadlock.
+  await exec.executeRaw(mode === 'update' ? 'SELECT id FROM sources ORDER BY id FOR UPDATE' : 'SELECT id FROM sources ORDER BY id FOR SHARE');
+}
+
+/**
+ * `markSourceSynced` options. `incarnation` stamps only while the source is still that incarnation (a managed sync
+ * run's guard). `newestContentAt` (a timestamptz text) also sets `newest_content_at`; null keeps the stored value
+ * (`COALESCE`), as a connector run that saw nothing newer does.
+ */
+export interface SourceSyncStampOptions { incarnation?: string; newestContentAt?: string | null }
+
 /**
  * Sets the source's last sync time to the database clock (`now()`): the stamp a clean `gbrain import` of a folder
- * source makes (#1691). Returns whether a source was stamped; an unknown source changes nothing. One statement: the
- * sync paths that also stamp an incarnation or newest_content_at keep their own writes until they move here.
+ * source makes (#1691), a no-change sync's heartbeat and a connector's clean run. With `incarnation`, only a source
+ * still of that incarnation is stamped. Returns whether a source was stamped; an unknown source (or another
+ * incarnation) changes nothing.
  */
-export async function markSourceSynced(exec: SqlExecutor, sourceId: string): Promise<boolean> {
-  const rows = await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now() WHERE id = $1 RETURNING id', [sourceId]);
+export async function markSourceSynced(exec: SqlExecutor, sourceId: string, opts: SourceSyncStampOptions = {}): Promise<boolean> {
+  const newest = opts.newestContentAt;
+  let rows: Array<{ id: string }>;
+  if (newest === undefined) {
+    rows = opts.incarnation === undefined
+      ? await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now() WHERE id = $1 RETURNING id', [sourceId])
+      : await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now() WHERE id = $1 AND incarnation = $2::uuid RETURNING id', [sourceId, opts.incarnation]);
+  } else {
+    rows = opts.incarnation === undefined
+      ? await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now(), newest_content_at = COALESCE($2::timestamptz, newest_content_at) WHERE id = $1 RETURNING id', [sourceId, newest])
+      : await exec.executeRaw<{ id: string }>('UPDATE sources SET last_sync_at = now(), newest_content_at = COALESCE($3::timestamptz, newest_content_at) WHERE id = $1 AND incarnation = $2::uuid RETURNING id', [sourceId, opts.incarnation, newest]);
+  }
   return rows.length > 0;
 }
 
+/** `advanceSyncCheckpoint` input: the managed sync checkpoint of src/core/persistence/sync-prepare.ts. */
+export interface SyncCheckpointAdvance {
+  sourceId: string;
+  /** The source incarnation the run started under; another incarnation changes nothing. */
+  incarnation: string;
+  /** The commit the checkpoint moves to (`last_commit`); null re-stamps a checkpoint still at a null `from` (a first sync's unfinished slice). */
+  commit: string | null;
+  /** The `last_commit` the run started from (null before the first sync). */
+  from: string | null;
+  /** Also accept a checkpoint already at `commit` (an overtaken run, and every pass stamp). */
+  acceptAtCommit: boolean;
+  /** The slug mode the run used; written to `config.slug_root_mode`. */
+  slugMode: string;
+  /** An empty scope: both modes give the same slugs, so a pinned mode stays and never refuses. */
+  keepPinnedSlugMode: boolean;
+}
+
+/**
+ * The managed sync checkpoint: when the source is still `incarnation` and its `last_commit` is still `from` (or already
+ * `commit` with `acceptAtCommit`), and its pinned slug mode allows the run, sets `last_commit`, `last_sync_at` (the
+ * database clock), `newest_content_at` (the newest `updated_at` of the source's live pages, or null) and
+ * `config.slug_root_mode`. A refused checkpoint changes nothing; `pinnedSlugMode` then names a pinned mode that
+ * differs from the run's (not read when the run keeps the pinned mode), else null.
+ */
+export async function advanceSyncCheckpoint(exec: SqlExecutor, input: SyncCheckpointAdvance): Promise<{ advanced: boolean; pinnedSlugMode: string | null }> {
+  const { rows: changed } = await exec.run<{ id: string }>(advanceSyncCheckpointFragment(input));
+  if (changed.length > 0) return { advanced: true, pinnedSlugMode: null };
+  if (input.keepPinnedSlugMode) return { advanced: false, pinnedSlugMode: null };
+  const [row] = await exec.executeRaw<{ mode: string | null }>(PINNED_SLUG_MODE_SQL, [input.sourceId, input.incarnation]);
+  return { advanced: false, pinnedSlugMode: row?.mode != null && row.mode !== input.slugMode ? row.mode : null };
+}
+
+const PINNED_SLUG_MODE_SQL = "SELECT config->>'slug_root_mode' AS mode FROM sources WHERE id = $1 AND incarnation = $2::uuid";
+function advanceSyncCheckpointFragment(input: SyncCheckpointAdvance): SqlFragment {
+  return sqlFragment`
+    UPDATE sources SET last_commit = ${input.commit}, last_sync_at = now(),
+      config = jsonb_set(${trustedSql(SOURCE_CONFIG_OBJECT_SQL)}, '{slug_root_mode}',
+        to_jsonb(CASE WHEN ${input.keepPinnedSlugMode}::boolean THEN COALESCE(config->>'slug_root_mode', ${input.slugMode}::text) ELSE ${input.slugMode}::text END)),
+      newest_content_at = (SELECT MAX(updated_at) FROM pages WHERE source_id = ${input.sourceId} AND deleted_at IS NULL)
+    WHERE id = ${input.sourceId} AND incarnation = ${input.incarnation}::uuid
+      AND (last_commit IS NOT DISTINCT FROM ${input.from}::text OR (${input.acceptAtCommit}::boolean AND last_commit = ${input.commit}))
+      AND (${input.keepPinnedSlugMode}::boolean OR config->>'slug_root_mode' IS NULL OR config->>'slug_root_mode' = ${input.slugMode})
+    RETURNING id`;
+}
+/** Every statement `advanceSyncCheckpoint` can send (the checkpoint update of `sources` and the pinned-mode read; the fragment's values are placeholders, its text is fixed): the shadow write sampler judges the member by them (shadow/write-capture.ts). */
+export const ADVANCE_SYNC_CHECKPOINT_SQL: readonly string[] = [
+  renderFragment(advanceSyncCheckpointFragment({ sourceId: '', incarnation: '', commit: null, from: null, acceptAtCommit: false, slugMode: '', keepPinnedSlugMode: false } as SyncCheckpointAdvance)).text,
+  PINNED_SLUG_MODE_SQL,
+];
+
+/**
+ * Ids of live sources whose last sync is more than seven days old by the database clock (`now()`), by id: the
+ * advisor's stale-sync read. Unscoped on master. Throws on a schema without `last_sync_at` or `archived`.
+ */
+export async function listStaleSyncSourceIds(exec: LegacyUnscopedRead): Promise<string[]> {
+  const rows = await exec.executeRaw<{ id: string }>(
+    `SELECT id FROM sources WHERE last_sync_at IS NOT NULL AND last_sync_at < now() - interval '7 days' AND NOT archived ORDER BY id COLLATE "C"`,
+  );
+  return rows.map(r => r.id);
+}
+
+/** One source with the columns import and contextual retrieval read, or null for an unknown id. Rows come back as the driver returns them. */
+export async function getSource(exec: RawQuery, sourceId: string): Promise<SourceDetailRow | null> {
+  const rows = await exec.executeRaw<SourceDetailRow>(
+    `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at,
+            contextual_retrieval_mode, trust_frontmatter_overrides
+     FROM sources WHERE id = $1`,
+    [sourceId],
+  );
+  return rows[0] ?? null;
+}
+
+/**
+ * Local paths of every source that has one, unscoped on master (`withSourceFilesystemLock` read it through
+ * `executeRaw`). Empty strings are dropped as well as NULLs.
+ */
+export async function listSourceLocalPaths(exec: LegacyUnscopedRead): Promise<string[]> {
+  const { rows } = await exec.query<{ local_path: string }>(`SELECT local_path FROM sources WHERE local_path IS NOT NULL AND local_path <> ''`);
+  return rows.map(r => r.local_path);
+}
+
+/**
+ * How many live (not archived) sources are bound to a local repository, unscoped (the readiness sync probe read it
+ * through `executeRaw`). An empty path counts as unbound, as NULL does.
+ */
+export async function countRepoBoundSources(exec: LegacyUnscopedRead): Promise<number> {
+  const rows = await exec.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM sources WHERE NOT archived AND local_path IS NOT NULL AND local_path <> ''`);
+  return Number(rows[0]?.n ?? 0);
+}
+
+/** A source id and its local path (`listSourcePathRows`). */
+export interface SourcePathRow { id: string; local_path: string }
+
 /**
  * One distinct directory a live page of another live source was imported from (`listImportOriginDirs`): the page's
  * `file://` origin with its last path segment removed, and the source's checkout path.
  */
 export interface ImportOriginDirRow { source_id: string; dir_uri: string; local_path: string | null }
@@ -304,5 +460,389 @@ export interface LocalPathSourceRow { id: string; local_path: string; archived:
 /** One source row for request-scoped source resolution, with the brain-wide `default` emptiness flag (`listSourceRoutingRows`). */
 export interface SourceRoutingRow { id: string; local_path: string | null; archived: boolean; config: unknown; default_has_pages: boolean }
 
 /** Live page counts of `default` against every other source (`countDefaultSourceSplit`). */
 export interface DefaultSourceSplit { defaultPages: number; nonDefaultPages: number; nonDefaultSources: number }
+
+/**
+ * Sources that have a local path, with `archived`, in no particular order. Unscoped on master (source resolution
+ * tier 4 read it through `executeRaw`). Throws on a brain older than the `archived` column; the caller falls back.
+ */
+/** Every source with a local path, archived ones included, as `{ id, local_path }`, in no particular order: the other
+ * sources' directories `sources add` checks an API-backed kind's --dir against (sources-ops.ts insertApiSource). */
+export async function listSourcePathRows(exec: LegacyUnscopedRead): Promise<SourcePathRow[]> {
+  return exec.executeRaw<SourcePathRow>('SELECT id,local_path FROM sources WHERE local_path IS NOT NULL');
+}
+
+export async function listLocalPathSources(exec: RawQuery): Promise<LocalPathSourceRow[]> {
+  return exec.executeRaw<LocalPathSourceRow>(`SELECT id, local_path, archived FROM sources WHERE local_path IS NOT NULL`);
+}
+
+/** The engine's own executeRaw (or a persistence view's), so access/owner-only.ts runs the same statement on either. */
+export interface OwnerOnlyRead {
+  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
+}
+
+/**
+ * Does the brain hold an owner-only source, archived ones included, or (with `lineage` on, the v320 lineage function
+ * the schema carries, see access/owner-only.ts `ownerOnlyLineageReadable`) a row derived from a removed one? No row counts as yes (fail closed).
+ */
+export async function readOwnerOnlySourcesPresent(exec: OwnerOnlyRead, lineage: boolean = false): Promise<boolean> {
+  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(lineage ? OWNER_ONLY_LINEAGE_PRESENT_SQL : ANY_OWNER_ONLY_SQL)} AS present`);
+  const [row] = await exec.executeRaw<{ present: boolean }>(text, params);
+  return row?.present !== false;
+}
+
+/** One source's raw `config` for the owner-only test, or null when the source is missing (`sourceIsOwnerOnly`). */
+export async function readOwnerOnlySourceConfig(exec: OwnerOnlyRead, sourceId: string): Promise<{ config: unknown } | null> {
+  const rows = await exec.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1', [sourceId]);
+  return rows[0] ?? null;
+}
+
+/** The live (not archived) source a plain-directory sync reads (`plainDirectorySyncRoot`). */
+export interface PlainSyncSourceRow { local_path: string | null; last_commit: string | null; config: { kind?: unknown } | null }
+
+/** The registered path, last commit and config of a source that is not archived, or null. */
+export async function readPlainSyncSource(exec: LegacyUnscopedRead, sourceId: string): Promise<PlainSyncSourceRow | null> {
+  const [row] = await exec.executeRaw<PlainSyncSourceRow>('SELECT local_path,last_commit,config FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
+  return row ?? null;
+}
+
+/**
+ * Every source row ordered by id, each carrying whether `default` holds a live page, in one statement (the request
+ * config snapshot's `sources` read, #7147). Unscoped on master.
+ */
+export async function listSourceRoutingRows(exec: RawQuery): Promise<SourceRoutingRow[]> {
+  return exec.executeRaw<SourceRoutingRow>(
+    `SELECT id, local_path, archived, config, EXISTS (SELECT 1 FROM pages WHERE source_id = 'default' AND deleted_at IS NULL) AS default_has_pages FROM sources ORDER BY id COLLATE "C"`,
+  );
+}
+
+/**
+ * Live pages in `default`, live pages elsewhere, and the number of non-default sources holding a live page (the
+ * default-write guard). Soft-deleted pages are left out. Unscoped on master.
+ */
+export async function countDefaultSourceSplit(exec: RawQuery): Promise<DefaultSourceSplit> {
+  const rows = await exec.executeRaw<{
+    default_pages: number | string | bigint | null;
+    non_default_pages: number | string | bigint | null;
+    non_default_sources: number | string | bigint | null;
+  }>(
+    `SELECT
+       COALESCE(SUM(CASE WHEN source_id = 'default' THEN 1 ELSE 0 END), 0) AS default_pages,
+       COALESCE(SUM(CASE WHEN source_id <> 'default' THEN 1 ELSE 0 END), 0) AS non_default_pages,
+       COUNT(DISTINCT source_id) FILTER (WHERE source_id <> 'default') AS non_default_sources
+     FROM pages
+     WHERE deleted_at IS NULL`,
+  );
+  const r = rows[0];
+  return {
+    defaultPages: Number(r?.default_pages) || 0,
+    nonDefaultPages: Number(r?.non_default_pages) || 0,
+    nonDefaultSources: Number(r?.non_default_sources) || 0,
+  };
+}
+
+/** The stored frontmatter id and title of one live page, by id. */
+export interface PageIdentityRow { fm_id: string | null; title: string | null }
+
+export const PAGE_IDENTITY_SQL = `SELECT frontmatter->>'id' AS fm_id, title FROM pages WHERE id = $1 AND deleted_at IS NULL`;
+
+/** The frontmatter id and title of live page `pageId`; null for a missing or soft-deleted page. Unscoped on master. */
+export async function readPageIdentity(exec: LegacyUnscopedRead, pageId: number): Promise<PageIdentityRow | null> {
+  const [row] = await exec.executeRaw<PageIdentityRow>(PAGE_IDENTITY_SQL, [pageId]);
+  return row ?? null;
+}
+
+/** Pages of one source (`SELECT COUNT(*)::int AS n FROM pages WHERE source_id=$1`); soft-deleted pages count only with `includeDeleted`. Unscoped on master. */
+export async function countSourcePages(exec: LegacyUnscopedRead, sourceId: string, opts?: { includeDeleted?: boolean }): Promise<number> {
+  const sql = opts?.includeDeleted === true
+    ? 'SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1'
+    : 'SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL';
+  const [row] = await exec.executeRaw<{ n: number }>(sql, [sourceId]);
+  return Number(row?.n ?? 0);
+}
+
+/** A stored page a sync size-state read reports (`readPageSizeRows`); `state`/`reason` are its page_embedding_budget row. */
+export interface PageSizeRow { slug: string; bytes: number | string | null; segmented: boolean; frontmatter: Record<string, unknown> | null; state: 'held' | 'capped' | null; reason: string | null }
+
+const PAGE_SIZE_ROWS_SQL = `SELECT p.slug, (CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END)::bigint AS bytes, p.body_storage = 'segmented' AS segmented, p.frontmatter, b.state, b.reason
+       FROM pages p LEFT JOIN page_embedding_budget b ON b.page_id = p.id
+      WHERE p.source_id = $1 AND p.deleted_at IS NULL
+        AND (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip' OR (CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END) > $2 OR p.body_storage = 'segmented' OR b.page_id IS NOT NULL) ORDER BY p.slug COLLATE "C"`;
+const PAGE_SIZE_ROWS_FOR_SLUGS_SQL = `SELECT p.slug, (CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END)::bigint AS bytes, p.body_storage = 'segmented' AS segmented, p.frontmatter, b.state, b.reason
+       FROM pages p LEFT JOIN page_embedding_budget b ON b.page_id = p.id
+      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.slug = ANY($3::text[])
+        AND (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip' OR (CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END) > $2 OR p.body_storage = 'segmented' OR b.page_id IS NOT NULL) ORDER BY p.slug COLLATE "C"`;
+
+/**
+ * The live pages of one source (only `slugs` when given) that carry embed_skip, have a body over `maxBytes`, are
+ * segmented or have a page_embedding_budget row, in slug byte order (COLLATE "C", so a Postgres brain on a locale
+ * collation answers in PGLite's order): the rows page-embedding-budget.ts readPageSizeStates maps.
+ */
+export async function readPageSizeRows(exec: LegacyUnscopedRead, sourceId: string, maxBytes: number, slugs: readonly string[] | null): Promise<PageSizeRow[]> {
+  return slugs
+    ? exec.executeRaw<PageSizeRow>(PAGE_SIZE_ROWS_FOR_SLUGS_SQL, [sourceId, maxBytes, [...slugs]])
+    : exec.executeRaw<PageSizeRow>(PAGE_SIZE_ROWS_SQL, [sourceId, maxBytes]);
+}
+
+/** A text-free purged change-reason pair (`reason_purge_tombstones`): the commit and repository path a purge found it under. */
+export interface ReasonPurgeTombstone { commit_sha: string; path: string }
+
+/**
+ * The source's tombstoned (commit, path) pairs, by commit then path; with `pair`, that pair when it is stored, else
+ * none: the reads a sync's reason scan, the purged-reason repair and a version snapshot check (reason-trailers.ts,
+ * repair/purged-change-reasons.ts, page-state/versions.ts).
+ */
+export async function readReasonPurgeTombstones(exec: LegacyUnscopedRead, sourceId: string, pair?: ReasonPurgeTombstone): Promise<ReasonPurgeTombstone[]> {
+  return pair
+    ? exec.executeRaw<ReasonPurgeTombstone>('SELECT commit_sha, path FROM reason_purge_tombstones WHERE source_id = $1 AND commit_sha = $2 AND path = $3', [sourceId, pair.commit_sha, pair.path])
+    : exec.executeRaw<ReasonPurgeTombstone>('SELECT commit_sha, path FROM reason_purge_tombstones WHERE source_id = $1 ORDER BY commit_sha, path', [sourceId]);
+}
+
+/**
+ * Stores each pair not stored yet and returns how many it added (facts/purge-reasons.ts `recordReasonTombstones`). No
+ * pairs add nothing; an unknown source throws (the `sources` foreign key) and stores nothing.
+ */
+export async function writeReasonPurgeTombstones(exec: SqlExecutor, sourceId: string, pairs: readonly ReasonPurgeTombstone[]): Promise<number> {
+  if (!pairs.length) return 0;
+  return (await exec.executeRaw(`INSERT INTO reason_purge_tombstones(source_id, commit_sha, path)
+    SELECT $1, t.c, t.p FROM unnest($2::text[], $3::text[]) AS t(c, p) ON CONFLICT DO NOTHING RETURNING 1`,
+  [sourceId, pairs.map(pair => pair.commit_sha), pairs.map(pair => pair.path)])).length;
+}
+
+/**
+ * Adds one to the source's purge epoch and returns the new value as stored, or null for an unknown source: the bump a
+ * fact, page or replayed purge makes in its transaction, so a request prepared under the old epoch is refused
+ * (belief/purge.ts `bumpPurgeEpoch`) and a cached sync reason scan is not reused (reason-trailers.ts).
+ */
+export async function advanceSourcePurgeEpoch(exec: SqlExecutor, sourceId: string): Promise<string | number | null> {
+  const [row] = await exec.executeRaw<{ purge_epoch: string | number }>('UPDATE sources SET purge_epoch = purge_epoch + 1 WHERE id = $1 RETURNING purge_epoch', [sourceId]);
+  return row?.purge_epoch ?? null;
+}
+
+/** Sets the page's embedding hold to `held` with `reason`, adding its page_embedding_budget row when it has none (page-embedding-budget.ts). */
+export async function holdPageEmbedding(exec: SqlExecutor, pageId: number, reason: string): Promise<void> {
+  await exec.executeRaw(`INSERT INTO page_embedding_budget (page_id, state, reason) VALUES ($1, 'held', $2)
+    ON CONFLICT (page_id) DO UPDATE SET state = 'held', reason = EXCLUDED.reason, updated_at = now()`, [pageId, reason]);
+}
+
+/** A live page with a file origin (`listSourcePathPages`). */
+export interface SourcePathPageRow { slug: string; source_path: string }
+
+/** The live pages of one source that have a `source_path`, in no set order: the pages a full sync reconciles (sync/full.ts). */
+export async function listSourcePathPages(exec: LegacyUnscopedRead, sourceId: string): Promise<SourcePathPageRow[]> {
+  return exec.executeRaw<SourcePathPageRow>(
+    `SELECT slug, source_path FROM pages WHERE source_id = $1 AND source_path IS NOT NULL AND deleted_at IS NULL`,
+    [sourceId],
+  );
+}
+
+/** The slugs of one source's live quarantined pages, in no set order: the pages link and timeline extraction skips (quarantine.ts `quarantinedSlugs`). */
+export async function listQuarantinedSlugs(exec: LegacyUnscopedRead, sourceId: string): Promise<string[]> {
+  const { text, params } = renderFragment(sqlFragment`SELECT slug FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND NOT ${trustedSql(quarantineFilterFragment('pages'))}`);
+  const rows = await exec.executeRaw<{ slug: string }>(text, params);
+  return rows.map(row => row.slug);
+}
+
+/** A live page a rename's identity check compares (`readRenameIdentityRows`). */
+export interface RenameIdentityRow { slug: string; source_path: string | null; title: string | null }
+
+/**
+ * The live pages of one source whose source_path is in `paths` or whose slug is in `slugs`, in no set order
+ * (sync-rename-identity.ts). A value the database cannot encode throws the driver's error (22021/22P05), which the
+ * caller retries path by path.
+ */
+export async function readRenameIdentityRows(exec: LegacyUnscopedRead, sourceId: string, paths: readonly string[], slugs: readonly string[]): Promise<RenameIdentityRow[]> {
+  return exec.executeRaw<RenameIdentityRow>(
+    `SELECT slug, source_path, title FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND (source_path = ANY($2::text[]) OR slug = ANY($3::text[]))`,
+    [sourceId, [...paths], [...slugs]],
+  );
+}
+
+/** A live page that holds a frontmatter id or a title (`readLiveIdentityHolders`). */
+export interface LiveIdentityHolderRow { slug: string; source_path: string | null; fm_id: string | null; title: string | null }
+
+/**
+ * The live pages of one source whose frontmatter id is in `ids` or whose title is in `titles`, in no set order
+ * (sync-rename-identity.ts). A value the database cannot encode throws the driver's error, which the caller handles.
+ */
+export async function readLiveIdentityHolders(exec: LegacyUnscopedRead, sourceId: string, ids: readonly string[], titles: readonly string[]): Promise<LiveIdentityHolderRow[]> {
+  return exec.executeRaw<LiveIdentityHolderRow>(
+    `SELECT slug, source_path, frontmatter->>'id' AS fm_id, title FROM pages
+        WHERE source_id = $1 AND deleted_at IS NULL AND (frontmatter->>'id' = ANY($2::text[]) OR title = ANY($3::text[]))`,
+    [sourceId, [...ids], [...titles]],
+  );
+}
+
+/** What `readSourcesNotReadable` counts (sources-not-readable.ts): world facts too (recall, query), and the remote read floor. */
+export interface SourcesNotReadableOpts { facts: boolean; excludePrivate: boolean }
+
+/**
+ * Whether an unscoped remote read over `readable` reads nothing while other sources hold pages: no live, unquarantined
+ * page in `readable` (with `facts`, no active world fact either) and such a page in some other source that is not
+ * archived. `excludePrivate` adds the remote read floor (`remoteReadFloorSql('p')`) for the caller in context to both
+ * sides. Unscoped on master.
+ */
+export async function readSourcesNotReadable(exec: LegacyUnscopedRead, readable: readonly string[], opts: SourcesNotReadableOpts): Promise<boolean> {
+  const ids = [...readable];
+  const visible = opts.excludePrivate
+    ? sqlFragment` AND ${trustedSql(quarantineFilterFragment('p'))} AND ${trustedSql(remoteReadFloorSql('p'))}`
+    : sqlFragment` AND ${trustedSql(quarantineFilterFragment('p'))}`;
+  const facts = opts.facts
+    ? sqlFragment` OR EXISTS (SELECT 1 FROM facts WHERE source_id = ANY(${ids}::text[]) AND visibility = 'world'
+                       AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()))`
+    : sqlFragment``;
+  const { text, params } = renderFragment(sqlFragment`SELECT CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.source_id = ANY(${ids}::text[]) AND p.deleted_at IS NULL${visible})${facts} THEN false
+                   ELSE EXISTS (SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
+                                 WHERE p.deleted_at IS NULL AND s.archived IS NOT TRUE AND NOT (p.source_id = ANY(${ids}::text[]))${visible})
+              END AS refuse`);
+  const [row] = await exec.executeRaw<{ refuse: boolean }>(text, params);
+  return row?.refuse === true;
+}
+
+/** The columns `insertSource` writes; the table fills the rest with its defaults. */
+export interface SourceInsert { id: string; name: string; local_path: string | null; config: Record<string, unknown> }
+
+/**
+ * Inserts one source row. A taken id or name throws the table's unique-key error and writes nothing. The config binds
+ * through jsonbParam, never a JSON.stringify'd string into `::jsonb` (postgres.js would double-encode it).
+ */
+export async function insertSource(exec: SqlExecutor, row: SourceInsert): Promise<void> {
+  await exec.run(sqlFragment`
+    INSERT INTO sources (id, name, local_path, config)
+         VALUES (${row.id}, ${row.name}, ${row.local_path}, ${jsonbParam(row.config)})
+  `);
+}
+
+/** A source id and its incarnation as text (`listSourceIncarnations`). */
+export interface SourceIncarnationListRow { id: string; incarnation: string }
+
+/** The incarnation of each known source of `sourceIds`, in byte order of id (a repair preview hash binds it). */
+export async function listSourceIncarnations(exec: LegacyUnscopedRead, sourceIds: readonly string[]): Promise<SourceIncarnationListRow[]> {
+  return exec.executeRaw<SourceIncarnationListRow>('SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id COLLATE "C"', [[...sourceIds]]);
+}
+
+/**
+ * An archived source is purge-eligible only when both archive timestamps are real
+ * and its window has elapsed. A missing or epoch timestamp (#5452) cannot prove the
+ * 72h recovery window was honored, so it never reads as expired.
+ */
+export const EXPIRED_ARCHIVE_SQL = `archived = true AND archived_at > '1970-01-02'::timestamptz
+  AND archive_expires_at > '1970-01-02'::timestamptz AND archive_expires_at <= now()`;
+export const UNVERIFIED_ARCHIVE_SQL = `archived = true AND (archived_at IS NULL OR archived_at <= '1970-01-02'::timestamptz
+  OR archive_expires_at IS NULL OR archive_expires_at <= '1970-01-02'::timestamptz)`;
+
+/**
+ * #7072: a source delete removes its pages only through the pages -> sources
+ * ON DELETE CASCADE. True when that cascade fires on this brain: the foreign key
+ * exists on pages.source_id, cascades, and its delete trigger on sources is enabled
+ * for this session. Where it does not, a delete would leave the pages live with no
+ * sources row, unwritable and outside every per-source audit.
+ */
+const PAGES_CASCADE_SQL = `EXISTS (
+  SELECT 1 FROM pg_constraint c JOIN pg_trigger t ON t.tgconstraint = c.oid AND t.tgrelid = c.confrelid
+   WHERE c.contype = 'f' AND c.conrelid = 'pages'::regclass AND c.confrelid = 'sources'::regclass AND c.confdeltype = 'c'
+     AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = 'pages'::regclass AND a.attname = 'source_id')]
+     AND t.tgfoid = 'pg_catalog."RI_FKey_cascade_del"'::regproc
+     AND (t.tgenabled = 'A' OR (t.tgenabled = 'O' AND current_setting('session_replication_role') <> 'replica')))`;
+
+/**
+ * #9068: CTEs that remove what names a removed source's pages outside a foreign key, for `sourceId`, each only
+ * when `gate` holds: the source's retrieval_event_pages, retrieval_event_links, retrieval_feedback and
+ * context_volunteer_events rows, and each eval candidate's captured slugs that no other source the candidate covers
+ * still has a page for (retrieval_weights and mention_gazetteer_entries cascade from sources). #9146: also the
+ * source's core_edit_notices and write_gate_holds with the holds' receipts (take_proposals, open_loops, page_aliases,
+ * slug_aliases and slug_rename_history cascade from sources). Every removal runs
+ * them in the statement that deletes the sources row (gated on that delete), so the source and those rows go
+ * together, then again in a later statement: that statement reads past a feedback write or eval capture that held one
+ * of the source's page rows while the delete waited for it (a later one finds no page).
+ */
+export function removedSourceScrubCtes(sourceId: string, gate: SqlFragment): SqlFragment {
+  const elsewhereU = sqlFragment`EXISTS (SELECT 1 FROM pages pg WHERE pg.slug = u.s AND pg.source_id = ANY(c.source_ids) AND pg.source_id <> ${sourceId})`;
+  const elsewhereR = sqlFragment`EXISTS (SELECT 1 FROM pages pg WHERE pg.slug = r.s AND pg.source_id = ANY(c.source_ids) AND pg.source_id <> ${sourceId})`;
+  return sqlFragment`scrub_retrieval_event_pages AS (DELETE FROM retrieval_event_pages WHERE source_id = ${sourceId} AND ${gate}),
+       scrub_retrieval_event_links AS (DELETE FROM retrieval_event_links WHERE source_id = ${sourceId} AND ${gate}),
+       scrub_retrieval_feedback AS (DELETE FROM retrieval_feedback WHERE source_id = ${sourceId} AND ${gate}),
+       scrub_context_volunteer_events AS (DELETE FROM context_volunteer_events WHERE source_id = ${sourceId} AND ${gate}),
+       scrub_core_edit_notices AS (DELETE FROM core_edit_notices WHERE source_id = ${sourceId} AND ${gate}),
+       scrub_write_gate_holds AS (DELETE FROM write_gate_holds WHERE source_id = ${sourceId} AND ${gate} RETURNING id::text AS id),
+       scrub_write_gate_receipts AS (DELETE FROM write_gate_receipts r USING scrub_write_gate_holds h WHERE r.target_table = 'write_gate_holds' AND r.target_id = h.id),
+       scrub_eval_candidates AS (UPDATE eval_candidates c
+      SET retrieved_slugs = ARRAY(SELECT u.s FROM unnest(c.retrieved_slugs) WITH ORDINALITY AS u(s, n) WHERE ${elsewhereU} ORDER BY u.n)
+      WHERE ${sourceId} = ANY(c.source_ids) AND EXISTS (SELECT 1 FROM unnest(c.retrieved_slugs) AS r(s) WHERE NOT ${elsewhereR}) AND ${gate})`;
+}
+
+/**
+ * The source lifecycle's remove/purge statements (it runs them in its own topology transaction): delete one
+ * incarnation's sources row with the removedSourceScrubCtes rows, and the later ungated rescrub. Text and params.
+ */
+export function sourceIncarnationDeleteStatement(sourceId: string, incarnation: string): { text: string; params: unknown[] } {
+  return renderFragment(sqlFragment`WITH gone AS (DELETE FROM sources WHERE id = ${sourceId} AND incarnation = ${incarnation}::uuid RETURNING id),
+       ${removedSourceScrubCtes(sourceId, sqlFragment`EXISTS (SELECT 1 FROM gone)`)} SELECT 1`);
+}
+export function removedSourceRescrubStatement(sourceId: string): { text: string; params: unknown[] } {
+  return renderFragment(sqlFragment`WITH ${removedSourceScrubCtes(sourceId, sqlFragment`true`)} SELECT 1`);
+}
+
+/** What `deleteSourceRecord` did: whether the row went, and how many pages blocked it (then nothing was deleted). */
+export interface SourceDeleteResult { deleted: boolean; stranded: number }
+
+/**
+ * Deletes a `sources` row with that incarnation's persistence source binding (#5732; the binding has no FK, and a
+ * kept one would make a same-id replacement read as claimed), the source's managed-sync cursors (`op_checkpoints`,
+ * #8741) and the removedSourceScrubCtes rows, in one statement; a second statement repeats the scrub once the row is
+ * gone, unless a source with this id exists again by then. A source with pages goes only when the pages cascade
+ * (#7072); otherwise nothing is deleted and `stranded` counts the pages. #10924: the statement first moves a `needs_rederive`
+ * mark filed under this source for a row another source owns to that source (rehomeNeedsRederiveSql; `$1` is the id, the first value),
+ * so the delete's cascade never removes another source's mark. `expiredArchiveOnly` deletes only an
+ * archived source whose window has elapsed (EXPIRED_ARCHIVE_SQL). An unknown source returns `deleted: false`.
+ */
+export async function deleteSourceRecord(exec: SqlExecutor, id: string, opts: { expiredArchiveOnly?: boolean } = {}): Promise<SourceDeleteResult> {
+  const expired = opts.expiredArchiveOnly ? sqlFragment`AND ${trustedSql(EXPIRED_ARCHIVE_SQL)}` : sqlFragment``;
+  const { rows } = await exec.run<{ id: string | null; stranded: number }>(sqlFragment`
+    WITH rehomed AS (${trustedSql(rehomeNeedsRederiveSql('$1'))}),
+       stranded AS (SELECT count(*)::int AS n FROM pages WHERE source_id = ${id} AND NOT ${trustedSql(PAGES_CASCADE_SQL)}),
+       gone AS (DELETE FROM sources WHERE id = ${id} ${expired} AND (SELECT n FROM stranded) = 0 RETURNING id, incarnation),
+       unbound AS (DELETE FROM persistence_source_bindings b USING gone
+                    WHERE b.source_id = gone.id AND b.source_incarnation = gone.incarnation),
+       cursors AS (DELETE FROM op_checkpoints c USING gone
+                    WHERE c.op = 'managed-sync' AND c.completed_keys->0->>'sourceId' = gone.id),
+       ${removedSourceScrubCtes(id, sqlFragment`EXISTS (SELECT 1 FROM gone)`)}
+     SELECT id, 0 AS stranded FROM gone
+     UNION ALL SELECT NULL, n FROM stranded WHERE n > 0 AND EXISTS (SELECT 1 FROM sources WHERE id = ${id} ${expired})`);
+  const stranded = rows.find(row => row.id === null);
+  if (stranded) return { deleted: false, stranded: Number(stranded.stranded) };
+  if (!rows.length) return { deleted: false, stranded: 0 };
+  await exec.run(sqlFragment`WITH ${removedSourceScrubCtes(id, sqlFragment`NOT EXISTS (SELECT 1 FROM sources WHERE id = ${id})`)} SELECT 1`);
+  return { deleted: true, stranded: 0 };
+}
+
+/** The counts a source delete would remove (`sources remove` preview); null for an unknown source. */
+export interface SourceDeleteImpact { id: string; name: string; pages: number; chunks: number; embeddings: number; files: number; facts: number }
+
+/**
+ * One source's id and name with the rows a delete would remove: pages (soft-deleted ones too), their chunks, the
+ * chunks with an embedding, its files (0 on a brain without the `files` table) and its facts (0 on a brain from
+ * before the `facts` table). Null for an unknown source.
+ */
+export async function readSourceDeleteImpact(exec: LegacyUnscopedRead, sourceId: string): Promise<SourceDeleteImpact | null> {
+  const [src] = (await exec.run<{ id: string; name: string }>(sqlFragment`SELECT id, name FROM sources WHERE id = ${sourceId}`)).rows;
+  if (!src) return null;
+  const [counts] = (await exec.run<{ pages: number; chunks: number; embeddings: number }>(
+    // chunk-visibility-ok: a source delete removes every chunk row of its pages, staged and retired ones too
+    sqlFragment`SELECT (SELECT COUNT(*)::int FROM pages WHERE source_id = ${sourceId}) AS pages,
+            (SELECT COUNT(*)::int FROM content_chunks cc JOIN pages p ON cc.page_id = p.id WHERE p.source_id = ${sourceId}) AS chunks,
+            (SELECT COUNT(*)::int FROM content_chunks cc JOIN pages p ON cc.page_id = p.id
+              WHERE p.source_id = ${sourceId} AND cc.embedding IS NOT NULL) AS embeddings`,
+  )).rows;
+  const [probe] = (await exec.run<{ files: boolean; facts: boolean }>(
+    sqlFragment`SELECT to_regclass('public.files') IS NOT NULL AS files, to_regclass('public.facts') IS NOT NULL AS facts`,
+  )).rows;
+  const count = async (fragment: SqlFragment) => Number((await exec.run<{ n: number }>(fragment)).rows[0]?.n ?? 0);
+  return {
+    id: src.id, name: src.name,
+    pages: Number(counts?.pages ?? 0), chunks: Number(counts?.chunks ?? 0), embeddings: Number(counts?.embeddings ?? 0),
+    files: probe?.files ? await count(sqlFragment`SELECT COUNT(*)::int AS n FROM files WHERE source_id = ${sourceId}`) : 0,
+    facts: probe?.facts ? await count(sqlFragment`SELECT COUNT(*)::int AS n FROM facts WHERE source_id = ${sourceId}`) : 0,
+  };
+}

```

### src/core/engine-sql/chunks.ts
```diff
diff --git a/src/core/engine-sql/chunks.ts b/src/core/engine-sql/chunks.ts
index dca792a52e..c122f6bab2 100644
--- a/src/core/engine-sql/chunks.ts
+++ b/src/core/engine-sql/chunks.ts
@@ -62,11 +62,11 @@ export interface ChunkPageGuards {
 /**
  * The engine's `transaction()`. The invalidations run their source lock and
  * UPDATE through the transaction clone's own `executeRaw`, exactly as master
  * did (raw gauge, and the clone's `executeRaw` is the seam callers observe).
  */
-export type ChunkTransactionRunner = <T>(fn: (tx: Pick<BrainEngine, 'executeRaw'>) => Promise<T>) => Promise<T>;
+export type ChunkTransactionRunner = <T>(fn: (tx: Pick<BrainEngine, 'executeRaw' | 'invalidateContentDriftChunks'>) => Promise<T>) => Promise<T>;
 
 type StaleChunkOpts = { sourceId?: string; signature?: string; includeNullSignature?: boolean };
 
 /** Held or capped large pages (page-embedding-budget.ts) leave the embedding queue while the hold applies. */
 const budgetLimited = trustedSql(pageBudgetLimitedFilter('p'));
@@ -440,11 +440,13 @@ export async function getChunks(
                ${embedCol}`;
       const from = sqlFragment`FROM content_chunks cc
         JOIN pages p ON p.id = cc.page_id
         ${trustedSql(chunkManifestJoin('p', 'cc', 'm', opts?.chunkManifest ?? true))}
         WHERE ${chunkReadWhere(slug, scope, opts)}`;
-      const order = trustedSql(chunkDocumentOrder('cc', 'm'));
+      // A read over several sources finds one page per source, and their chunks tie on document order (chunk 0 of each
+      // page), so the source id, in byte order, breaks the tie and every engine returns the same order.
+      const order = trustedSql(`${chunkDocumentOrder('cc', 'm')}, p.source_id COLLATE "C"`);
       const range = opts?.indexRange;
       if (range?.ordinal) {
         const { rows } = await exec.run(sqlFragment`
           SELECT * FROM (
             SELECT ${columns},
@@ -644,37 +646,13 @@ export interface ContentDriftBatch {
 export async function invalidateContentDriftBatch(
   inTransaction: ChunkTransactionRunner,
   column: string,
   opts: { afterChunkId: number; limit: number; sourceId?: string },
 ): Promise<ContentDriftBatch> {
-    const after = Math.trunc(opts.afterChunkId);
-    const limit = Math.trunc(opts.limit);
-    if (!Number.isFinite(after) || !Number.isFinite(limit) || after < 0 || limit < 1) {
-      throw new Error(`invalid content-drift batch window: after ${opts.afterChunkId}, limit ${opts.limit}`);
-    }
-    const colId = trustedSql(quoteIdentifier(column));
-    const window = trustedSql(`id > ${after} ORDER BY id LIMIT ${limit}`);
-    const srcClause = opts.sourceId !== undefined ? sqlFragment` AND p.source_id = ${opts.sourceId}` : sqlFragment``;
+    // The batch statement is the typed member invalidateContentDriftChunks (engine-sql/embed-stale-work.ts), so every engine runs it.
     return inTransaction(async tx => {
-      const sources = await lockEmbeddingSources(tx, opts.sourceId);
-      // chunk-visibility-ok: the drift sweep visits every chunk row by id; the UPDATE's predicates decide eligibility
-      const { text, params } = renderFragment(sqlFragment`WITH b AS (SELECT id FROM content_chunks WHERE ${window}),
-             w AS (UPDATE content_chunks cc
-            SET ${colId} = NULL, embedded_at = NULL, embedded_text_hash = NULL, embedding_pending_since = now()
-           FROM b, pages p
-          WHERE cc.id = b.id
-            AND cc.page_id = p.id
-            AND p.source_id=ANY(${sources}::text[])
-            AND EXISTS (SELECT 1 FROM sources s WHERE s.id=p.source_id AND NOT s.archived)
-            AND p.deleted_at IS NULL
-            AND cc.${colId} IS NOT NULL
-            AND cc.embedded_text_hash IS NOT NULL
-            AND cc.embedded_text_hash <> md5(cc.chunk_text)
-            AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip') AND NOT ${budgetLimited}${srcClause}
-          RETURNING 1)
-        SELECT (SELECT max(id) FROM b) AS last_id, (SELECT count(*) FROM b)::int AS checked, (SELECT count(*) FROM w)::int AS drifted`);
-      const [row] = await tx.executeRaw<{ last_id: number | string | null; checked: number | string; drifted: number | string }>(text, params);
+      const row = await tx.invalidateContentDriftChunks({ column, afterChunkId: opts.afterChunkId, limit: opts.limit, ...(opts.sourceId !== undefined && { sourceId: opts.sourceId }) });
       return {
         checked: Number(row?.checked ?? 0),
         drifted: Number(row?.drifted ?? 0),
         lastChunkId: row?.last_id == null ? null : Number(row.last_id),
       };
@@ -1044,11 +1022,11 @@ export async function listEmbeddingStateRows(exec: ScopedRead, column: string,
                p.frontmatter -> 'quarantine' ->> 'reason', p.deleted_at, false
           FROM pages p
          WHERE p.deleted_at IS NULL AND ${NO_CHUNK_ROWS}${scope}
       ) r
      WHERE r.state = ANY(${[...opts.states]}::text[])
-     ORDER BY r.state, r.source_id, r.slug
+     ORDER BY r.state COLLATE "C", r.source_id COLLATE "C", r.slug COLLATE "C"
      LIMIT ${opts.limit}`);
   return rows.map(row => normalizeStateRow(row));
 }
 
 /** The transaction engine's own steps `sealChunks` runs (its page guard, chunk delete and sealing chunk insert). */

```

### src/core/engine-sql/facts.ts
```diff
diff --git a/src/core/engine-sql/facts.ts b/src/core/engine-sql/facts.ts
index e839a207d4..17884d0026 100644
--- a/src/core/engine-sql/facts.ts
+++ b/src/core/engine-sql/facts.ts
@@ -23,19 +23,21 @@ import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
 import { resolveSupersededByRow, isInt4RowRef, supersessionChainOf, type SupersedeTarget } from '../facts/supersede-resolve.ts';
 import { escapeLikePattern } from '../cjk.ts';
 import { getFtsLanguage } from '../fts-language.ts';
 import type { SqlExecutor } from './executor.ts';
 import type { LegacyUnscopedRead } from './brands.ts';
+import type { EngineRawRead } from './cli-reads-ops.ts';
 import { sqlFragment, trustedSql } from './fragment.ts';
 import { compileRowNormalizer } from './normalize.ts';
 import { deletedPageProjectionHiddenSql, projectionEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';
 import { FACT_WITHDRAWAL_STAMP_DEFERRED_SETTING } from '../facts/insert-guard-schema.ts';
 import { privateProvenanceFilterUnderPolicy } from '../search/private-visibility.ts';
 import { factVisibilitySql, onOwnedMemoryPageSql } from '../access/member-facts.ts';
 import { storedTrustTier } from '../trust/tier.ts';
 import { ensureWellFormed } from '../text-safe.ts';
 import { valueHash } from '../chronicle/ontology.ts';
+import { openedFactRowSql } from '../persistence/context.ts';
 import { PROFILE_METRIC_SQL_PATTERN } from '../profile/facets.ts';
 
 export type EmbeddingCast = '::vector' | '::halfvec';
 
 /**
@@ -617,23 +619,30 @@ export async function findCandidateDuplicates(
     // its valid_until lapses re-inserts fresh (WP5 read-time TTL honesty).
     if (opts?.arm === 'keyword') return findKeywordCandidates(exec, source_id, entitySlug, factText, k, opts);
     if (opts?.embedding) {
       if (!opts.embeddingModel) return [];
       const lit = toPgVectorLiteral(opts.embedding);
+      // The inner query orders by distance alone so Postgres can serve it from the HNSW index (a
+      // second sort key makes the planner sort every row instead); the outer query breaks distance
+      // ties by id inside the k rows. Which rows tie at the LIMIT boundary stays approximate, as ANN is.
+      const distance = trustedSql(vectorLiteralSql(lit, '::vector'));
       const rows = (await exec.run<FactRowSqlShape>(sqlFragment`
-        SELECT * FROM facts
-        WHERE source_id = ${source_id}
-          AND entity_slug = ${entitySlug}
-          AND expired_at IS NULL
-          AND (valid_until IS NULL OR valid_until > now())
-          AND embedding IS NOT NULL
-          AND embedding_model=${opts.embeddingModel} AND embedded_text_hash=md5(fact)
-          AND vector_dims(embedding)=${opts.embedding.length}
-          AND source != ALL(${AUDIT_ROW_SOURCES}::text[])
-          ${speaker}${members}
-        ORDER BY embedding <=> ${trustedSql(vectorLiteralSql(lit, '::vector'))}
-        LIMIT ${k}
+        SELECT * FROM (
+          SELECT * FROM facts
+          WHERE source_id = ${source_id}
+            AND entity_slug = ${entitySlug}
+            AND expired_at IS NULL
+            AND (valid_until IS NULL OR valid_until > now())
+            AND embedding IS NOT NULL
+            AND embedding_model=${opts.embeddingModel} AND embedded_text_hash=md5(fact)
+            AND vector_dims(embedding)=${opts.embedding.length}
+            AND source != ALL(${AUDIT_ROW_SOURCES}::text[])
+            ${speaker}${members}
+          ORDER BY embedding <=> ${distance}
+          LIMIT ${k}
+        ) q
+        ORDER BY q.embedding <=> ${distance}, q.id
       `)).rows;
       return rows.map(rowToFact);
     }
     const rows = (await exec.run<FactRowSqlShape>(sqlFragment`
       SELECT * FROM facts
@@ -786,11 +795,11 @@ export async function getFactsHealth(exec: LegacyUnscopedRead, source_id: string
       FROM facts
       WHERE source_id = ${source_id} AND expired_at IS NULL
         AND (valid_until IS NULL OR valid_until > now())
         AND entity_slug IS NOT NULL
       GROUP BY entity_slug
-      ORDER BY count DESC, entity_slug ASC
+      ORDER BY count DESC, entity_slug COLLATE "C" ASC
       LIMIT 5
     `)).rows;
     const r = totals[0] ?? {
       total_active: 0n, total_today: 0n, total_week: 0n, total_expired: 0n, total_consolidated: 0n,
     };
@@ -924,5 +933,98 @@ function vectorLiteralSql(literal: string, cast: EmbeddingCast): string {
 
 function toPgVectorLiteral(v: Float32Array | number[]): string {
   if (v instanceof Float32Array) return '[' + Array.from(v).join(',') + ']';
   return '[' + v.join(',') + ']';
 }
+
+/** The columns a fact's before-state keeps (generations/adapters/fact-rows.ts records them as the preimage of a retired fence row). */
+export const FACT_PREIMAGE_SQL = `jsonb_build_object('id', f.id, 'row_num', f.row_num, 'fact', f.fact, 'visibility', f.visibility, 'kind', f.kind,
+  'entity_slug', f.entity_slug, 'source', f.source, 'expired_at', f.expired_at, 'valid_from', f.valid_from, 'valid_until', f.valid_until,
+  'superseded_by', f.superseded_by, 'consolidated_at', f.consolidated_at, 'consolidated_into', f.consolidated_into, 'attributed_to', f.attributed_to)`;
+
+/** A fact's before-state: `FACT_PREIMAGE_SQL` as read back (the times are `timestamptz` JSON text). */
+export type FactPreimage = { id: number; row_num: number | null; fact: string; visibility: string; expired_at: string | null; valid_until: string | null;
+  superseded_by: number | null; consolidated_at: string | null; consolidated_into: number | null; entity_slug: string | null; attributed_to: string | null; source?: string | null };
+
+/** The page a fence projection reads: its source, slug and the incoming fence (`jsonb_to_recordset` text of row_num, fact, visibility). */
+export interface FenceProjectionTarget { sourceId: string; slug: string; incoming: string }
+
+/**
+ * The facts a page publication's fence projection would retire (generations/adapters/fact-rows.ts
+ * `projectFactFenceGeneration`): the before-state of each fact attached to the page at a fence position, in row number
+ * then id order, that the incoming fence does not hold at the same number, claim and visibility. A conversation-extractor
+ * row (`source` starting `cli:extract-conversation-facts`) is a candidate only when a fence row claims its number, and a
+ * private row `gbrain repair open-facts` opens in place is never one (#8194). The caller decides which candidates retire.
+ */
+export async function listFenceRetireCandidates(exec: LegacyUnscopedRead, target: FenceProjectionTarget): Promise<FactPreimage[]> {
+  const opened = trustedSql(openedFactRowSql('f', 'v.incoming'));
+  return (await exec.run<{ preimage: FactPreimage }>(sqlFragment`SELECT ${trustedSql(FACT_PREIMAGE_SQL)} AS preimage FROM facts f
+      CROSS JOIN (SELECT ${target.incoming}::text AS incoming) v
+      WHERE f.source_id=${target.sourceId} AND f.source_markdown_slug=${target.slug} AND f.row_num IS NOT NULL
+        AND (COALESCE(f.source,'') NOT LIKE 'cli:extract-conversation-facts%'
+          OR EXISTS (SELECT 1 FROM jsonb_to_recordset(v.incoming::text::jsonb) AS c(row_num integer) WHERE c.row_num=f.row_num))
+        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(v.incoming::text::jsonb) AS n(row_num integer,fact text,visibility text)
+          WHERE n.row_num=f.row_num AND n.fact=f.fact AND n.visibility=f.visibility)
+        AND NOT ${opened}
+      ORDER BY f.row_num, f.id`)).rows.map(row => row.preimage);
+}
+
+/** Refuses fact ids that are not whole numbers in the safe integer range, before any engine reads them. */
+export function checkFactIds(op: string, ids: readonly number[]): void {
+  const bad = ids.find(id => !Number.isSafeInteger(id));
+  if (bad !== undefined) throw new Error(`${op}: fact ids must be whole numbers: ${JSON.stringify(bad)}`);
+}
+
+/**
+ * The before-state of the facts `ids` of `sourceId` (`FACT_PREIMAGE_SQL`), in id order. An id that is not a fact of
+ * the source is left out. The generation adapters record it before a writer retires, consolidates or restores rows.
+ */
+export async function readFactPreimages(exec: LegacyUnscopedRead, sourceId: string, ids: readonly number[]): Promise<FactPreimage[]> {
+  checkFactIds('readFactPreimages', ids);
+  if (!ids.length) return [];
+  return (await exec.run<{ preimage: FactPreimage }>(sqlFragment`SELECT ${trustedSql(FACT_PREIMAGE_SQL)} AS preimage FROM facts f WHERE f.source_id=${sourceId} AND f.id = ANY(${[...ids]}::bigint[]) ORDER BY f.id`))
+    .rows.map(row => row.preimage);
+}
+
+/**
+ * Puts a fact's recorded before-state back (generations/adapters/fact-rows.ts `restoreFactRow`): lifecycle
+ * (`expired_at`, `valid_until`, `superseded_by`), consolidation marks, and its fence position when no other row of the
+ * page holds that number. Only the row of the source whose claim and visibility still match is changed.
+ */
+const RESTORE_FACT_PREIMAGE_SQL = `UPDATE facts f SET expired_at=$4::timestamptz, valid_until=$5::timestamptz, superseded_by=$6::bigint,
+      consolidated_at=$7::timestamptz, consolidated_into=$8::bigint,
+      row_num=CASE WHEN $9::integer IS NULL OR f.row_num IS NOT DISTINCT FROM $9::integer THEN f.row_num
+        WHEN NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug AND o.row_num=$9::integer AND o.id<>f.id)
+        THEN $9::integer ELSE f.row_num END
+    WHERE f.source_id=$1 AND f.id=$2::bigint AND f.fact=$3 AND f.visibility=$10 RETURNING f.id`;
+
+/** Writes `preimage` back onto its fact (`RESTORE_FACT_PREIMAGE_SQL`) in the caller's transaction; resolves whether it did. */
+export async function restoreFactPreimage(raw: EngineRawRead, sourceId: string, preimage: Record<string, unknown>): Promise<boolean> {
+  const p = preimage as unknown as FactPreimage;
+  const rows = await raw<{ id: number }>(RESTORE_FACT_PREIMAGE_SQL,
+    [sourceId, p.id, p.fact, p.expired_at, p.valid_until, p.superseded_by, p.consolidated_at, p.consolidated_into, p.row_num, p.visibility]);
+  return rows.length === 1;
+}
+
+/** The extracted facts generation's rows of a page (generations/adapters/extracted-facts.ts): every row of the page coordinate whose `source` starts with the writer's prefix, by id. */
+const FACT_IDS_BY_SOURCE_PREFIX_SQL = `SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND COALESCE(source,'') LIKE $3 ORDER BY id`;
+
+/** The extracted facts generation's retire: ends the still-live rows of `ids` in the source now; nothing else changes. */
+const EXPIRE_FACT_ROWS_SQL = 'UPDATE facts SET expired_at = now() WHERE source_id=$1 AND id = ANY($2::bigint[]) AND expired_at IS NULL';
+
+/** A source prefix is matched literally, so it may not hold a LIKE wildcard or escape. */
+export function checkFactSourcePrefix(op: string, prefix: string): void {
+  if (/[%_\\]/.test(prefix)) throw new Error(`${op}: a source prefix must not hold %, _ or \\: ${JSON.stringify(prefix)}`);
+}
+
+/** The ids of the facts of the page coordinate (`source_id`, `source_markdown_slug`) whose `source` starts with `sourcePrefix`, by id. */
+export async function listFactIdsBySourcePrefix(raw: EngineRawRead, sourceId: string, slug: string, sourcePrefix: string): Promise<number[]> {
+  checkFactSourcePrefix('listFactIdsBySourcePrefix', sourcePrefix);
+  return (await raw<{ id: number }>(FACT_IDS_BY_SOURCE_PREFIX_SQL, [sourceId, slug, `${sourcePrefix}%`])).map(row => Number(row.id));
+}
+
+/** Expires the live facts of `ids` in `sourceId` now (`EXPIRE_FACT_ROWS_SQL`), in the caller's transaction. */
+export async function expireFactRows(raw: EngineRawRead, sourceId: string, ids: readonly number[]): Promise<void> {
+  checkFactIds('expireFactRows', ids);
+  if (!ids.length) return;
+  await raw(EXPIRE_FACT_ROWS_SQL, [sourceId, [...ids]]);
+}

```

### src/core/engine-sql/salience.ts
```diff
diff --git a/src/core/engine-sql/salience.ts b/src/core/engine-sql/salience.ts
index c9242fda7d..e96c49c3b4 100644
--- a/src/core/engine-sql/salience.ts
+++ b/src/core/engine-sql/salience.ts
@@ -170,11 +170,11 @@ export async function getRecentSalience(exec: LegacyUnscopedRead, opts: Salience
        WHERE ${trustedSql(touchedSql)} >= ${boundaryIso}::timestamptz
          ${prefixCondition}
          ${excludeBriefings}
          ${sourceCondition} ${readCondition}
        GROUP BY p.id
-       ORDER BY score DESC, p.source_id ASC, p.slug ASC
+       ORDER BY score DESC, p.source_id COLLATE "C" ASC, p.slug COLLATE "C" ASC
        LIMIT ${limit}
     `)).rows;
     return rows.map((r: Record<string, unknown>) => ({
       slug: String(r.slug),
       source_id: String(r.source_id),
@@ -441,21 +441,21 @@ export async function findAnomalies(exec: LegacyUnscopedRead, opts: AnomaliesOpt
 
     // Today's window — current counts + slugs per cohort.
     const tagToday = (await exec.run(sqlFragment`
       SELECT t.tag AS cohort_value,
              COUNT(DISTINCT p.id)::int AS count,
-             array_agg(DISTINCT p.slug) AS slugs
+             array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C") AS slugs
         FROM tags t JOIN pages p ON p.id = t.page_id
        WHERE p.updated_at >= ${sinceIso}::timestamptz
          AND p.updated_at <  ${sinceEnd.toISOString()}::timestamptz
          ${sourceCondition} ${readCondition}
        GROUP BY 1
     `)).rows;
     const typeToday = (await exec.run(sqlFragment`
       SELECT p.type AS cohort_value,
              COUNT(DISTINCT p.id)::int AS count,
-             array_agg(DISTINCT p.slug) AS slugs
+             array_agg(DISTINCT p.slug COLLATE "C" ORDER BY p.slug COLLATE "C") AS slugs
         FROM pages p
        WHERE p.updated_at >= ${sinceIso}::timestamptz
          AND p.updated_at <  ${sinceEnd.toISOString()}::timestamptz
          ${sourceCondition} ${readCondition}
        GROUP BY 1

```

### src/core/engine-sql/code-edges.ts
```diff
diff --git a/src/core/engine-sql/code-edges.ts b/src/core/engine-sql/code-edges.ts
index 4b872901f9..fac3eef149 100644
--- a/src/core/engine-sql/code-edges.ts
+++ b/src/core/engine-sql/code-edges.ts
@@ -63,10 +63,23 @@ export async function deleteCodeEdgesForChunks(exec: SqlExecutor, chunkIds: numb
     if (chunkIds.length === 0) return;
     (await exec.run(sqlFragment`DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY(${chunkIds}::int[]) OR to_chunk_id = ANY(${chunkIds}::int[])`)).rows;
     (await exec.run(sqlFragment`DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
   }
 
+/**
+ * Drops the edges that LEAVE these chunks (both tables) and clears their `edges_backfilled_at`, so a page's chunks can take
+ * freshly extracted edges (`installCodeChunkEdges`, code-chunks.ts). Unlike `deleteCodeEdgesForChunks` it keeps the
+ * edges other pages' chunks hold that point AT these chunks. The three statements are the ones `installCodeChunkEdges` ran
+ * through `executeRaw`, unchanged (`test/embed-stale-sql-pin.test.ts`).
+ */
+export async function clearCodeEdgesLeavingChunks(exec: SqlExecutor, chunkIds: number[]): Promise<void> {
+    if (chunkIds.length === 0) return;
+    (await exec.run(sqlFragment`DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
+    (await exec.run(sqlFragment`DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY(${chunkIds}::int[])`)).rows;
+    (await exec.run(sqlFragment`UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY(${chunkIds}::int[])`)).rows;
+  }
+
 /**
  * #5439: `opts.chunkId` keys the read on chunk identity instead of the name.
  * Callers of a chunk: code_edges_chunk rows pointing at it plus
  * code_edges_symbol rows the resolver stamped with that resolved_chunk_id.
  * The source filter still applies, so a chunk id is only ever read inside

```

### src/core/page-state/snapshot.ts
```diff
diff --git a/src/core/page-state/snapshot.ts b/src/core/page-state/snapshot.ts
index 9962cf4120..110431d93c 100644
--- a/src/core/page-state/snapshot.ts
+++ b/src/core/page-state/snapshot.ts
@@ -1,12 +1,16 @@
-import { fenceClaimHashes, overlayWithdrawalBody } from '../facts/withdrawal-overlay.ts';
+import { fenceClaimHashes, overlayWithdrawalBody, withLegacyLedgerRows } from '../facts/withdrawal-overlay.ts';
+import { FACT_SPACE_CLASS } from '../facts/withdrawal-schema.ts';
 import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
 import type { ReadQuery } from '../search/read-enrichment.ts';
 import { isSegmentedPage } from '../page-body/page-shape.ts';
 import { pageHasMarkedTakeSql } from '../eligibility/sql.ts';
 import { rowToPage } from '../utils.ts';
+import type { BrainEngine } from '../engine.ts';
+import { hasCapability } from '../engine-capabilities.ts';
 import type { GlobalPurgeMarker, PageSnapshot, PageSnapshotOptions, PageWithdrawal } from './types.ts';
+import { GLOBAL_PURGES_SQL, GLOBAL_WORLD_PURGES_SQL } from '../engine-sql/segmented-mirror-effects.ts';
 import { PageSnapshotAmbiguousError, REVISION_BACKFILL_PENDING } from './types.ts';
 
 /**
  * Subject-'*' fact purges that name a fence row of the given DB-normalized
  * text, as purge withdrawals. Snapshot reads carry only a marker for them
@@ -22,33 +26,71 @@ import { PageSnapshotAmbiguousError, REVISION_BACKFILL_PENDING } from './types.t
 export async function resolveGlobalPurges(query: ReadQuery, sourceId: string, marker: GlobalPurgeMarker | undefined,
   normalizedTexts: readonly string[]): Promise<PageWithdrawal[]> {
   if (!marker || marker.count <= 0) return [];
   const hashes = fenceClaimHashes(normalizedTexts);
   if (!hashes.length) return [];
-  const rows = await query<{ w: PageWithdrawal }>(`SELECT jsonb_build_object('visibility',visibility,'fact_hash',fact_hash,
-      'withdrawn_at',min(purged_at),'purged',true) AS w
-    FROM fact_purges WHERE source_id=$1 AND subject='*' AND fact_hash=ANY($2::text[]) ${marker.world_only ? "AND visibility='world'" : ''}
-    GROUP BY visibility,fact_hash ORDER BY visibility,fact_hash`, [sourceId, hashes]);
+  const rows = await query<{ w: PageWithdrawal }>(marker.world_only ? GLOBAL_WORLD_PURGES_SQL : GLOBAL_PURGES_SQL, [sourceId, hashes]);
   return rows.map(r => typeof r.w === 'string' ? JSON.parse(r.w) as PageWithdrawal : r.w);
 }
 
 /**
  * Normalize filesystem bytes with the exact ledger fingerprint rules before comparing them. `global` names the
- * snapshot's source and '*' purge marker, resolved against this text's fence rows (not the stored page's).
+ * snapshot's source and '*' purge marker, resolved against this text's fence rows (not the stored page's). On a SQL
+ * query the lines fold the explicit whitespace list (FACT_SPACE_CLASS, as every fingerprint does) and a withdrawal or
+ * purge stored under a fence claim's pre-v353 Postgres fingerprint is aliased in (withLegacyLedgerRows).
  */
 export async function overlayCanonicalBodies(query: ReadQuery, body: string, timeline: string, withdrawals: PageWithdrawal[],
+  global?: { sourceId: string; marker?: GlobalPurgeMarker }): Promise<{ compiled_truth: string; timeline: string }> {
+  return overlayWith({
+    normalize: async () => (await query<{ body: string; timeline: string }>(`SELECT
+    (SELECT string_agg(regexp_replace(lower(line),'${FACT_SPACE_CLASS}+',' ','g'),chr(10) ORDER BY ord)
+      FROM unnest(string_to_array($1::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS body,
+    (SELECT string_agg(regexp_replace(lower(line),'${FACT_SPACE_CLASS}+',' ','g'),chr(10) ORDER BY ord)
+      FROM unnest(string_to_array($2::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS timeline`, [body, timeline]))[0],
+    purges: (sourceId, marker, texts) => resolveGlobalPurges(query, sourceId, marker, texts),
+    legacy: (ledger, pending) => withLegacyLedgerRows(query, [body, timeline], ledger, pending),
+  }, body, timeline, withdrawals, global);
+}
+
+/**
+ * `overlayCanonicalBodies` through typed engine members: the line normalization is `normalizeFenceLines` and the `*`
+ * purge lookup is `listGlobalPurgeWithdrawals`, so an engine without raw SQL (the Rust engine) overlays the same way. An
+ * engine with raw SQL also aliases the pre-v353 Postgres fingerprints in, as the SQL form does; the Rust store never held
+ * one.
+ */
+export async function overlayCanonicalBodiesTyped(engine: Pick<BrainEngine, 'normalizeFenceLines' | 'listGlobalPurgeWithdrawals'>
+  & Partial<Pick<BrainEngine, 'executeRaw' | 'capabilities'>>, body: string, timeline: string,
+  withdrawals: PageWithdrawal[], global?: { sourceId: string; marker?: GlobalPurgeMarker }): Promise<{ compiled_truth: string; timeline: string }> {
+  const sql = engine.capabilities && engine.executeRaw && hasCapability(engine as Pick<BrainEngine, 'capabilities'>, 'raw_sql')
+    ? engine.executeRaw.bind(engine) as ReadQuery : undefined;
+  return overlayWith({
+    normalize: async () => (await engine.normalizeFenceLines([body], [timeline]))[0],
+    purges: async (sourceId, marker, texts) => {
+      if (!marker || marker.count <= 0) return [];
+      const hashes = fenceClaimHashes(texts);
+      return hashes.length ? engine.listGlobalPurgeWithdrawals(sourceId, hashes, marker.world_only === true) : [];
+    },
+    ...(sql ? { legacy: (ledger: PageWithdrawal[], pending?: { sourceId: string; marker?: GlobalPurgeMarker }) => withLegacyLedgerRows(sql, [body, timeline], ledger, pending) } : {}),
+  }, body, timeline, withdrawals, global);
+}
+
+interface OverlayReads {
+  normalize(): Promise<{ body: string | null; timeline: string | null } | undefined>;
+  purges(sourceId: string, marker: GlobalPurgeMarker, normalizedTexts: readonly string[]): Promise<PageWithdrawal[]>;
+  /** The ledger with the rows stored under a fence claim's pre-v353 fingerprint added (SQL engines only). */
+  legacy?(ledger: PageWithdrawal[], pending?: { sourceId: string; marker?: GlobalPurgeMarker }): Promise<PageWithdrawal[]>;
+}
+
+async function overlayWith(reads: OverlayReads, body: string, timeline: string, withdrawals: PageWithdrawal[],
   global?: { sourceId: string; marker?: GlobalPurgeMarker }): Promise<{ compiled_truth: string; timeline: string }> {
   const pending = global?.marker && global.marker.count > 0 ? global : undefined;
   if (!withdrawals.length && !pending) return { compiled_truth: body, timeline };
   if (!body.includes('gbrain:facts:begin') && !timeline.includes('gbrain:facts:begin')) return { compiled_truth: body, timeline };
-  const [normalized] = await query<{ body: string; timeline: string }>(`SELECT
-    (SELECT string_agg(regexp_replace(lower(line),'[[:space:]]+',' ','g'),chr(10) ORDER BY ord)
-      FROM unnest(string_to_array($1::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS body,
-    (SELECT string_agg(regexp_replace(lower(line),'[[:space:]]+',' ','g'),chr(10) ORDER BY ord)
-      FROM unnest(string_to_array($2::text,chr(10))) WITH ORDINALITY AS lines(line,ord)) AS timeline`, [body, timeline]);
-  const resolved = pending ? await resolveGlobalPurges(query, pending.sourceId, pending.marker, [normalized.body ?? '', normalized.timeline ?? '']) : [];
-  const all = resolved.length ? [...withdrawals, ...resolved] : withdrawals;
+  const normalized = (await reads.normalize()) ?? { body: '', timeline: '' };
+  const resolved = pending ? await reads.purges(pending.sourceId, pending.marker!, [normalized.body ?? '', normalized.timeline ?? '']) : [];
+  const ledger = resolved.length ? [...withdrawals, ...resolved] : withdrawals;
+  const all = reads.legacy ? await reads.legacy(ledger, pending) : ledger;
   return { compiled_truth: overlayWithdrawalBody(body, normalized.body ?? '', all),
     timeline: overlayWithdrawalBody(timeline, normalized.timeline ?? '', all) };
 }
 
 /**
@@ -101,26 +143,26 @@ async function readSnapshotStatement(query: ReadQuery, slug: string, opts?: Page
       AND EXISTS (SELECT 1 FROM sources alias_source WHERE alias_source.id=a.source_id ${opts?.includeDeleted ? '' : 'AND NOT alias_source.archived'})
       ${opts?.preserveExactIdentity ? 'AND NOT EXISTS (SELECT 1 FROM pages exact_page WHERE exact_page.source_id=a.source_id AND exact_page.slug=$1)' : ''}${and}) p`
     : `pages p WHERE p.slug=$1${and}`;
   const rows = await query<Record<string, unknown>>(`WITH chosen AS (
     SELECT p.*${opts?.requireUnambiguous ? ', count(*) OVER () AS snapshot_matches' : ''} FROM ${candidates}
-    ORDER BY (p.slug=$1) DESC, (p.source_id=$${params.length}) DESC, p.source_id ASC LIMIT 1
+    ORDER BY (p.slug=$1) DESC, (p.source_id=$${params.length}) DESC, p.source_id COLLATE "C" ASC LIMIT 1
   ) SELECT p.*,
     (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
-    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
+    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag COLLATE "C") FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
     wd.snapshot_withdrawals, wd.snapshot_global_purges,
-    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
+    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
       FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
-    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
+    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
       FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
     FROM chosen p
     CROSS JOIN LATERAL (SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',w.withdrawn_at)
-      ORDER BY w.visibility,w.fact_hash) FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
+      ORDER BY w.visibility COLLATE "C",w.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
         FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN (${opts?.excludePrivate ? "'world'" : "'private','world'"}) AND subject IN ('*',p.slug)
         GROUP BY visibility,fact_hash) w), '[]'::jsonb)
       || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
-        ORDER BY x.visibility,x.fact_hash) FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
+        ORDER BY x.visibility COLLATE "C",x.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
           FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
           ${opts?.excludePrivate ? "AND visibility='world'" : ''} GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
       (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g WHERE g.source_id=p.source_id AND g.subject='*'
         ${opts?.excludePrivate ? "AND g.visibility='world'" : ''}) AS snapshot_global_purges) wd`, params);
   if (!rows.length) return null;
@@ -132,12 +174,13 @@ async function readSnapshotStatement(query: ReadQuery, slug: string, opts?: Page
   const raw = (typeof row.snapshot_global_purges === 'string' ? JSON.parse(row.snapshot_global_purges) : row.snapshot_global_purges) as { count?: unknown; latest?: unknown } | null;
   const globalPurges: GlobalPurgeMarker = { count: Number(raw?.count ?? 0), latest: raw?.latest == null ? null : String(raw.latest), world_only: opts?.excludePrivate === true };
   const withdrawals = [...row.snapshot_withdrawals as PageWithdrawal[], ...await resolveGlobalPurges(query, page.source_id, globalPurges,
     [String(row.fingerprint_body ?? ''), String(row.fingerprint_timeline ?? '')])];
   if (!isSegmentedPage(page)) {
-    page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), withdrawals);
-    page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), withdrawals);
+    const overlay = await withLegacyLedgerRows(query, [page.compiled_truth, page.timeline], withdrawals, { sourceId: page.source_id, marker: globalPurges });
+    page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), overlay);
+    page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), overlay);
   }
   return { page, tags: row.snapshot_tags as string[], revision: row.knowledge_revision == null ? REVISION_BACKFILL_PENDING : String(row.knowledge_revision),
     sourceIncarnation: String(row.source_incarnation), withdrawals, ...(globalPurges.count > 0 ? { globalPurges } : {}),
     ...(isSegmentedPage(page) ? { bodyGeneration: Number(row.body_generation) } : {}) };
 }

```

### src/core/page-snapshot-batch.ts
```diff
diff --git a/src/core/page-snapshot-batch.ts b/src/core/page-snapshot-batch.ts
index ed2e3ae608..e99896c613 100644
--- a/src/core/page-snapshot-batch.ts
+++ b/src/core/page-snapshot-batch.ts
@@ -13,23 +13,23 @@
  *
  * #9350: a source's '*' withdrawals (source-wide forgets, often thousands) are
  * read once per batch and carried on the first row of each source; each page
  * row carries only its own page-subject withdrawals, already merged with a
  * '*' row for the same claim at the earlier time. Read per page, the '*' ledger
- * cost a scan of fact_withdrawals and its whole JSON on every page, enough to
- * push a 39k-file source's sync past its 600 s deadline.
+ * cost a scan of fact_withdrawals and its whole JSON on every page.
  *
  * Page bodies are unbounded, so a call covers the longest prefix of `refs`
  * whose bodies fit `maxBytes` (always at least one ref); `covered` says how
  * many refs the result answers. A ref the statement does not return is read
  * again through `readPageSnapshot`, so a caller never gets less than the
  * per-page read would give it; with `absentIsNull` (GBRA-75 wave 10, the managed
  * import, where most refs name new pages) the statement's own answer stands.
  * Engines run every statement on `query`, so
  * Postgres can bind the batch's sources for RLS (`engine.readPageSnapshotsBatch`).
  */
-import { overlayWithdrawalBody } from './facts/withdrawal-overlay.ts';
+import { overlayWithdrawalBody, withLegacyLedgerRows } from './facts/withdrawal-overlay.ts';
+import { FACT_SPACE_CLASS } from './facts/withdrawal-schema.ts';
 import { readPageSnapshot, resolveGlobalPurges } from './page-state/snapshot.ts';
 import type { GlobalPurgeMarker, PageSnapshot, PageWithdrawal } from './page-state/types.ts';
 import { REVISION_BACKFILL_PENDING } from './page-state/types.ts';
 import type { ReadQuery } from './search/read-enrichment.ts';
 import { isSegmentedPage } from './page-body/page-shape.ts';
@@ -48,19 +48,20 @@ export interface PageSnapshotBatch {
 }
 
 /**
  * A page's withdrawals as the per-page read lists them: its own withdrawals (each already at the earlier of its own
  * and a '*' row's time for the same claim, which SQL computed) and every other '*' withdrawal of its source, ordered by
- * visibility then fact hash, with its purge rows after them.
+ * visibility then fact hash in byte order (the statement's COLLATE "C"), with its purge rows after them.
  */
 function withSourceWide(own: PageWithdrawal[], sourceWide: PageWithdrawal[]): PageWithdrawal[] {
   if (!sourceWide.length) return own;
   const key = (w: PageWithdrawal) => `${w.visibility}\u0000${w.fact_hash}`;
   const withdrawn = own.filter(w => !w.purged);
   const mine = new Set(withdrawn.map(key));
+  const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
   const merged = [...withdrawn, ...sourceWide.filter(w => !mine.has(key(w)))]
-    .sort((a, b) => a.visibility < b.visibility ? -1 : a.visibility > b.visibility ? 1 : a.fact_hash < b.fact_hash ? -1 : a.fact_hash > b.fact_hash ? 1 : 0);
+    .sort((a, b) => bytes(a.visibility, b.visibility) || bytes(a.fact_hash, b.fact_hash));
   return [...merged, ...own.filter(w => w.purged)];
 }
 
 export async function readPageSnapshotsBatch(
   query: ReadQuery,
@@ -81,27 +82,27 @@ export async function readPageSnapshotsBatch(
   ), source_wide AS MATERIALIZED (
     SELECT source_id, visibility, fact_hash, min(withdrawn_at) AS withdrawn_at FROM fact_withdrawals
     WHERE subject='*' AND source_id IN (SELECT source_id FROM chosen WHERE id IS NOT NULL) GROUP BY source_id, visibility, fact_hash
   ) SELECT p.*,
     (SELECT s.incarnation FROM sources s WHERE s.id=p.source_id) AS source_incarnation,
-    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
+    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag COLLATE "C") FROM tags t WHERE t.page_id=p.id), '[]'::jsonb) AS snapshot_tags,
     wd.snapshot_withdrawals, wd.snapshot_global_purges,
     CASE WHEN p.batch_n=(SELECT min(c.batch_n) FROM chosen c WHERE c.source_id=p.source_id) THEN (SELECT jsonb_agg(jsonb_build_object(
-      'visibility',g.visibility,'fact_hash',g.fact_hash,'withdrawn_at',g.withdrawn_at) ORDER BY g.visibility,g.fact_hash) FROM source_wide g
+      'visibility',g.visibility,'fact_hash',g.fact_hash,'withdrawn_at',g.withdrawn_at) ORDER BY g.visibility COLLATE "C",g.fact_hash COLLATE "C") FROM source_wide g
       WHERE g.source_id=p.source_id) END AS snapshot_source_withdrawals,
-    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
+    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
       FROM unnest(string_to_array(p.compiled_truth,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_body,
-    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '[[:space:]]+', ' ', 'g'), chr(10) ORDER BY ord)
+    CASE WHEN wd.snapshot_withdrawals <> '[]'::jsonb OR (wd.snapshot_global_purges->>'count')::int > 0 OR wd.source_wide THEN (SELECT string_agg(regexp_replace(lower(line), '${FACT_SPACE_CLASS}+', ' ', 'g'), chr(10) ORDER BY ord)
       FROM unnest(string_to_array(p.timeline,chr(10))) WITH ORDINALITY AS lines(line,ord)) END AS fingerprint_timeline
     FROM chosen p
     CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM source_wide g WHERE g.source_id=p.source_id) AS source_wide,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',w.visibility,'fact_hash',w.fact_hash,'withdrawn_at',LEAST(w.withdrawn_at,g.withdrawn_at))
-      ORDER BY w.visibility,w.fact_hash) FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
+      ORDER BY w.visibility COLLATE "C",w.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(withdrawn_at) AS withdrawn_at
         FROM fact_withdrawals WHERE source_id=p.source_id AND visibility IN ('private','world') AND subject=p.slug
         GROUP BY visibility,fact_hash) w LEFT JOIN source_wide g ON g.source_id=p.source_id AND g.visibility=w.visibility AND g.fact_hash=w.fact_hash), '[]'::jsonb)
       || COALESCE((SELECT jsonb_agg(jsonb_build_object('visibility',x.visibility,'fact_hash',x.fact_hash,'withdrawn_at',x.purged_at,'purged',true)
-        ORDER BY x.visibility,x.fact_hash) FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
+        ORDER BY x.visibility COLLATE "C",x.fact_hash COLLATE "C") FROM (SELECT visibility,fact_hash,min(purged_at) AS purged_at
           FROM fact_purges WHERE source_id=p.source_id AND subject=p.slug
           GROUP BY visibility,fact_hash) x), '[]'::jsonb) AS snapshot_withdrawals,
       (SELECT jsonb_build_object('count',count(*),'latest',max(g.purged_at)) FROM fact_purges g
         WHERE g.source_id=p.source_id AND g.subject='*') AS snapshot_global_purges) wd
     ORDER BY p.batch_n`,
@@ -131,12 +132,13 @@ export async function readPageSnapshotsBatch(
     const raw = (typeof row.snapshot_global_purges === 'string' ? JSON.parse(row.snapshot_global_purges) : row.snapshot_global_purges) as { count?: unknown; latest?: unknown } | null;
     const globalPurges: GlobalPurgeMarker = { count: Number(raw?.count ?? 0), latest: raw?.latest == null ? null : String(raw.latest), world_only: false };
     const withdrawals = [...withSourceWide(row.snapshot_withdrawals as PageWithdrawal[], sourceWide.get(page.source_id) ?? []), ...await resolveGlobalPurges(query, page.source_id, globalPurges,
       [String(row.fingerprint_body ?? ''), String(row.fingerprint_timeline ?? '')])];
     if (!isSegmentedPage(page)) {
-      page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), withdrawals);
-      page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), withdrawals);
+      const overlay = await withLegacyLedgerRows(query, [page.compiled_truth, page.timeline], withdrawals, { sourceId: page.source_id, marker: globalPurges });
+      page.compiled_truth = overlayWithdrawalBody(page.compiled_truth, String(row.fingerprint_body ?? ''), overlay);
+      page.timeline = overlayWithdrawalBody(page.timeline, String(row.fingerprint_timeline ?? ''), overlay);
     }
     snapshots.set(key, { page, tags: row.snapshot_tags as string[], revision: row.knowledge_revision == null ? REVISION_BACKFILL_PENDING : String(row.knowledge_revision),
       sourceIncarnation: String(row.source_incarnation), withdrawals, ...(globalPurges.count > 0 ? { globalPurges } : {}),
       ...(isSegmentedPage(page) ? { bodyGeneration: Number(row.body_generation) } : {}) });
   }

```

### src/core/types.ts
```diff
diff --git a/src/core/types.ts b/src/core/types.ts
index 4961187376..c0190e2baf 100644
--- a/src/core/types.ts
+++ b/src/core/types.ts
@@ -447,26 +447,26 @@ export interface GetPageOpts extends PageReadScope {
 export const PAGE_SORT_SQL: Record<NonNullable<PageFilters['sort']>, string> = {
   // #6500: the same tiebreakers as updated_asc, so a tie cluster (bulk
   // imports stamp one now() across a transaction) lists deterministically.
   // OFFSET over it is still unstable under timestamp-changing writes; walk
   // a source by `sort: 'slug'` + `slugAfter` when every page must be seen once.
-  updated_desc: 'p.updated_at DESC, p.slug DESC, p.source_id DESC, p.id DESC',
+  updated_desc: 'p.updated_at DESC, p.slug COLLATE "C" DESC, p.source_id COLLATE "C" DESC, p.id DESC',
   // v0.45.7: slug tiebreaker makes updated_asc a TOTAL order, so keyset
   // pagination (updatedAfterKeyset) can page deterministically through a
   // cluster of pages sharing one updated_at (bulk syncs stamp identical
   // now() across a transaction). Without the tiebreaker, rows at the same
   // timestamp order arbitrarily and a >limit tie cluster is unpageable.
   // The cursor must carry the column's microsecond precision to be exact:
   // resume from `Page.updated_at_iso`, never from a JS Date. Slug is unique
   // only per source, so a federated listing needs source_id + id behind it to
   // stay a total order (same tiebreakers as `slug` below).
-  updated_asc:  'p.updated_at ASC, p.slug ASC, p.source_id ASC, p.id ASC',
-  created_desc: 'p.created_at DESC',
+  updated_asc:  'p.updated_at ASC, p.slug COLLATE "C" ASC, p.source_id COLLATE "C" ASC, p.id ASC',
+  created_desc: 'p.created_at DESC, p.id DESC',
   // Slug uniqueness is per (source_id, slug), so a federated listing can hold
   // the same slug from several sources; source_id + id make slug+offset paging
   // a TOTAL order (same class as the updated_asc tiebreaker above).
-  slug:         'p.slug ASC, p.source_id ASC, p.id ASC',
+  slug:         'p.slug COLLATE "C" ASC, p.source_id COLLATE "C" ASC, p.id ASC',
 };
 
 /**
  * v0.29 — Salience: pages ranked by emotional + activity salience over a recency window.
  * See `src/core/cycle/emotional-weight.ts` for the score formula and
@@ -628,14 +628,14 @@ export interface EnrichCandidate {
  * No SQL-injection risk: callers pass the enum, engines map to these literal
  * fragments. Every fragment ends with the (source_id, slug) tiebreaker so
  * tied scores produce a deterministic order across engines and runs.
  */
 export const ENRICH_ORDER_SQL: Record<EnrichCandidatesOpts['order'], string> = {
-  'inbound-links': 'inbound_count DESC, p.source_id ASC, p.slug ASC',
-  'updated':       'p.updated_at DESC, p.source_id ASC, p.slug ASC',
-  'salience':      "CASE WHEN EXISTS (SELECT 1 FROM takes elig_mt JOIN needs_rederive elig_mtnr ON elig_mtnr.derived_table = 'takes' AND elig_mtnr.derived_id = elig_mt.id::text WHERE elig_mt.page_id = p.id) THEN 0 ELSE p.emotional_weight END DESC, inbound_count DESC, p.source_id ASC, p.slug ASC",
-  'owner-contact': 'contact_score DESC, inbound_count DESC, p.source_id ASC, p.slug ASC',
+  'inbound-links': 'inbound_count DESC, p.source_id COLLATE "C" ASC, p.slug COLLATE "C" ASC',
+  'updated':       'p.updated_at DESC, p.source_id COLLATE "C" ASC, p.slug COLLATE "C" ASC',
+  'salience':      `CASE WHEN EXISTS (SELECT 1 FROM takes elig_mt JOIN needs_rederive elig_mtnr ON elig_mtnr.derived_table = 'takes' AND elig_mtnr.derived_id = elig_mt.id::text WHERE elig_mt.page_id = p.id) THEN 0 ELSE p.emotional_weight END DESC, inbound_count DESC, p.source_id COLLATE "C" ASC, p.slug COLLATE "C" ASC`,
+  'owner-contact': 'contact_score DESC, inbound_count DESC, p.source_id COLLATE "C" ASC, p.slug COLLATE "C" ASC',
 };
 
 /**
  * v0.29 — Anomaly detection: cohorts (tag, type) with unusually-high activity in a window.
  * Cohort baseline is computed over `lookback_days` excluding `since`; current count is
@@ -2384,10 +2384,22 @@ export interface EngineConfig {
   keyword_statement_timeout_ms?: number;
   /** PGLite `shared_buffers` for this open (e.g. '32MB'); unset keeps the data directory's setting. */
   pglite_shared_buffers?: string;
   /** Postgres: connections the module pool may open (a one-shot read: 2); unset keeps GBRAIN_POOL_SIZE or the default. */
   pool_max?: number;
+  /**
+   * Rust: false when this open must find the store already there (the CLI's connect to an existing brain,
+   * src/core/engine-connect.ts): owner election makes no folder and the store's open creates nothing. Unset (an embedded
+   * `openEngine`, a seed, a test) creates the store when it is missing, as before.
+   */
+  create_store?: boolean;
+  /**
+   * Rust: set by `toEngineConfig` for the brain the gbrain config names (every CLI command that opens it). With
+   * `create_store` unset, the open creates a missing store only for a brain that never had one, and refuses a moved or
+   * missing store with `brain_missing` (src/commands/doctor/missing-brain.ts `rustStoreGuard`).
+   */
+  guard_store?: boolean;
 }
 
 // Errors
 export class GBrainError extends Error {
   constructor(

```

### src/core/persistence/origin-guard.ts
```diff
diff --git a/src/core/persistence/origin-guard.ts b/src/core/persistence/origin-guard.ts
index 91079f9bdd..0f8e6f990b 100644
--- a/src/core/persistence/origin-guard.ts
+++ b/src/core/persistence/origin-guard.ts
@@ -32,12 +32,10 @@ export interface OriginTarget {
   revive?: boolean;
   /** The source's origin form when the caller has it; omitted, it is read from the source row; null skips the legacy spelling. */
   scope?: SyncOriginScope | null;
 }
 
-interface TargetRow { id: number; slug: string; source_path: string | null; deleted_at: unknown }
-
 /** The read-only preview of the origin-twin repair, which names the page that keeps the file. */
 export function originTwinsFix(sourceId: string) {
   return readFix(`Previews which page of source ${sourceId} keeps each shared origin; read-only.`, { argv: ['gbrain', 'repair', 'origin-twins', '--source', sourceId] });
 }
 
@@ -75,14 +73,15 @@ function gitRootOf(path: string): string | null {
     if (dirname(dir) === dir) return null;
   }
 }
 
 /** The origin form of a source pinned to source-root slugs at a subdirectory of its repository; undefined otherwise. */
-async function originScopeOf(tx: Exec, sourceId: string): Promise<SyncOriginScope | undefined> {
-  const [source] = await tx.executeRaw<{ local_path: string | null; mode: string | null }>(
-    "SELECT local_path, config->>'slug_root_mode' AS mode FROM sources WHERE id=$1", [sourceId]);
-  return sourceOriginScope(sourceId, source?.local_path ?? null, source?.mode ?? null);
+async function originScopeOf(tx: BrainEngine, sourceId: string): Promise<SyncOriginScope | undefined> {
+  const source = await tx.getSource(sourceId);
+  // `config->>'slug_root_mode'` of a config that is not an object (a jsonb scalar) is NULL.
+  const config = source?.config, mode = config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>).slug_root_mode : null;
+  return sourceOriginScope(sourceId, source?.local_path ?? null, typeof mode === 'string' ? mode : null);
 }
 
 /** `originScopeOf` from a source's `local_path` and `config.slug_root_mode`, for a caller that already has the source row. */
 export function sourceOriginScope(sourceId: string, localPath: string | null, slugRootMode: unknown): SyncOriginScope | undefined {
   if (!localPath || slugRootMode !== 'source-root' || !existsSync(localPath)) return undefined;
@@ -114,27 +113,20 @@ function sameOrigin(recorded: string, recordedSlug: string | undefined, origin:
  * caller's `engine.transaction()` and holds the origin's advisory lock until it ends, so two writers assigning one origin
  * to different pages serialize and the second sees the first.
  */
 export async function assertOriginUnclaimed(tx: BrainEngine, target: OriginTarget): Promise<void> {
   if (!(tx as { _heldPageKeys?: unknown })._heldPageKeys) throw new Error('assertOriginUnclaimed requires engine.transaction(): the origin lock and the write must commit together');
-  const [row] = target.pageId != null
-    ? await tx.executeRaw<TargetRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE id=$1 AND source_id=$2', [target.pageId, target.sourceId])
-    : target.slug ? await tx.executeRaw<TargetRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE source_id=$1 AND slug=$2', [target.sourceId, target.slug]) : [];
+  const row = await tx.readPageOrigin({ sourceId: target.sourceId, pageId: target.pageId, slug: target.slug });
   const origin = target.sourcePath ?? row?.source_path ?? null;
   if (!origin || row && row.deleted_at != null && !target.revive) return;
   const scope = target.scope === undefined ? await originScopeOf(tx, target.sourceId) : target.scope ?? undefined;
   const slug = row?.slug ?? target.slug;
   if (row && row.deleted_at == null && row.source_path != null && sameOrigin(row.source_path, row.slug, origin, slug, scope)) return;
   const prefix = scope?.slugMode === 'source-root' && scope.scope ? `${scope.scope}/` : null;
   const forms = [origin, ...(prefix ? [prefix + origin] : []), ...(prefix && origin.startsWith(prefix) ? [origin.slice(prefix.length)] : [])];
   const spellings = [...new Set(forms.map(originKey))].sort();
-  for (const key of [...new Set(forms.map(lockKey))].sort()) {
-    await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`gbrain:origin:${JSON.stringify([target.sourceId, key])}`]);
-  }
-  const pathSql = process.platform === 'win32' ? "lower(replace(source_path,chr(92),'/'))=ANY($2::text[])" : 'source_path=ANY($2::text[])';
-  const holders = (await tx.executeRaw<{ slug: string; source_path: string }>(
-    `SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND ${pathSql} AND id<>$3 ORDER BY slug`, [target.sourceId, spellings, row?.id ?? -1]))
+  const holders = (await tx.listOriginClaims(target.sourceId, spellings, { lockKeys: [...new Set(forms.map(lockKey))].sort(), excludePageId: row ? Number(row.id) : null }))
     .filter(holder => sameOrigin(holder.source_path, holder.slug, origin, slug, scope));
   if (holders.length) throw originAlreadyClaimed(target.sourceId, origin, holders.map(holder => holder.slug), slug);
 }
 
 /**
@@ -143,26 +135,21 @@ export async function assertOriginUnclaimed(tx: BrainEngine, target: OriginTarge
  * records the origin drops an `origin_twin` database-only marker (it gave an origin up to a twin and now has its own file
  * again). Returns the number of rows whose origin changed.
  */
 export async function bindOrigin(tx: BrainEngine, target: OriginTarget & { sourcePath: string; onlyIfUnset?: boolean; liveOnly?: boolean }): Promise<number> {
   await assertOriginUnclaimed(tx, target);
-  const by = target.pageId != null ? 'id=$2' : 'slug=$2';
-  const params = [target.sourceId, target.pageId ?? target.slug, target.sourcePath];
   try {
-    const changed = (await tx.executeRaw(`UPDATE pages SET source_path=$3 WHERE source_id=$1 AND ${by} AND ${target.onlyIfUnset ? 'source_path IS NULL' : 'source_path IS DISTINCT FROM $3'}`
-      + `${target.liveOnly ? ' AND deleted_at IS NULL' : ''} RETURNING id`, params)).length;
-    await tx.executeRaw(`UPDATE pages SET database_only_reason=NULL WHERE source_id=$1 AND ${by} AND source_path=$3 AND database_only_reason='origin_twin'`, params);
-    return changed;
+    return await tx.bindPageOrigin({ sourceId: target.sourceId, pageId: target.pageId, slug: target.slug, sourcePath: target.sourcePath,
+      onlyIfUnset: target.onlyIfUnset, liveOnly: target.liveOnly });
   } catch (error) {
     throw classifyOriginUniqueViolation(error, target) ?? error;
   }
 }
 
 /** Every soft-deleted page `restorePage(slug, opts)` would revive, guarded (a restore without a source revives the slug in every source). */
 export async function assertRevivalUnclaimed(tx: BrainEngine, slug: string, sourceId?: string): Promise<void> {
-  const rows = await tx.executeRaw<{ id: number; source_id: string }>(
-    'SELECT id, source_id FROM pages WHERE slug=$1 AND deleted_at IS NOT NULL AND ($2::text IS NULL OR source_id=$2) ORDER BY source_id', [slug, sourceId ?? null]);
+  const rows = await tx.listRevivalPages(slug, sourceId ?? null);
   for (const row of rows) await assertOriginUnclaimed(tx, { sourceId: row.source_id, pageId: Number(row.id), revive: true });
 }
 
 /**
  * Of the live pages recording one origin, the one a reader or a repair may act on: the only one, else the one whose slug
@@ -173,10 +160,12 @@ export function pickCanonicalOrigin<T extends { slug: string }>(pages: readonly
   const derived = resolveSlugForPath(sourcePath);
   const canonical = pages.filter(page => page.slug === derived);
   return canonical.length === 1 ? canonical[0]! : { ambiguous: pages.map(page => page.slug).sort() };
 }
 
-export async function canonicalOriginPage(engine: Exec, sourceId: string, sourcePath: string): Promise<{ id: number; slug: string } | { ambiguous: string[] } | null> {
-  const rows = await engine.executeRaw<{ id: number; slug: string }>(
-    'SELECT id, slug FROM pages WHERE source_id=$1 AND source_path=$2 AND deleted_at IS NULL ORDER BY slug', [sourceId, sourcePath]);
-  return pickCanonicalOrigin(rows.map(row => ({ id: Number(row.id), slug: row.slug })), sourcePath);
+export async function canonicalOriginPage(engine: Pick<BrainEngine, 'listLiveOriginPages' | 'listOriginClaimants'>, sourceId: string, sourcePath: string): Promise<{ id: number; slug: string } | { ambiguous: string[] } | null> {
+  // Typed reads (the live pages recording the origin, then their slugs); the slug order never reaches output: pickCanonicalOrigin sorts the ambiguous slugs itself and a single row has no order.
+  const live = await engine.listLiveOriginPages(sourceId, [sourcePath]);
+  if (!live.length) return null;
+  const claimants = await engine.listOriginClaimants(sourceId, live.map(page => page.id));
+  return pickCanonicalOrigin(claimants.map(row => ({ id: Number(row.id), slug: row.slug })).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)), sourcePath);
 }

```

### src/core/engine-sql/write-guards.ts
```diff
diff --git a/src/core/engine-sql/write-guards.ts b/src/core/engine-sql/write-guards.ts
index beba9fd834..22a641f010 100644
--- a/src/core/engine-sql/write-guards.ts
+++ b/src/core/engine-sql/write-guards.ts
@@ -15,10 +15,13 @@ import type { LegacyUnscopedRead } from './brands.ts';
 import type { PageKind } from '../types.ts';
 
 /** The page an origin check is about: its id, slug, recorded origin and tombstone time (null while live). */
 export interface PageOriginRow { id: number; slug: string; source_path: string | null; deleted_at: Date | string | null }
 
+/** A live page that records one of the origin spellings a check asked about. */
+export interface OriginClaimRow { slug: string; source_path: string }
+
 /** Which page: by id within the source when `pageId` is given, else by slug. */
 export interface PageOriginTarget { sourceId: string; pageId?: number | null; slug?: string | null }
 
 /** The page `target` names (live or a tombstone), or null when there is none or neither `pageId` nor `slug` is given. */
 export async function readPageOrigin(exec: LegacyUnscopedRead, target: PageOriginTarget): Promise<PageOriginRow | null> {
@@ -26,10 +29,66 @@ export async function readPageOrigin(exec: LegacyUnscopedRead, target: PageOrigi
     ? await exec.executeRaw<PageOriginRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE id=$1 AND source_id=$2', [target.pageId, target.sourceId])
     : target.slug ? await exec.executeRaw<PageOriginRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE source_id=$1 AND slug=$2', [target.sourceId, target.slug]) : [];
   return row ?? null;
 }
 
+/** A soft-deleted page a restore of its slug would revive. */
+export interface RevivalPageRow { id: number; source_id: string }
+
+// moved from persistence/origin-guard.ts assertRevivalUnclaimed unchanged
+const REVIVAL_PAGES_SQL = 'SELECT id, source_id FROM pages WHERE slug=$1 AND deleted_at IS NOT NULL AND ($2::text IS NULL OR source_id=$2) ORDER BY source_id COLLATE "C"';
+
+/** The soft-deleted pages with `slug` (of `sourceId` only, when given), by source id in byte order. */
+export async function listRevivalPages(exec: LegacyUnscopedRead, slug: string, sourceId: string | null): Promise<RevivalPageRow[]> {
+  return exec.executeRaw<RevivalPageRow>(REVIVAL_PAGES_SQL, [slug, sourceId]);
+}
+
+/**
+ * Takes the transaction advisory lock of each origin key in `lockKeys` (in the order given), then returns the live
+ * pages of `sourceId`, other than page `excludePageId`, whose origin is one of `spellings`, in slug order. On Windows
+ * a stored origin is compared with `\` read as `/` and case folded, as the caller folds `spellings`.
+ */
+const ORIGIN_CLAIMS_SQL = 'SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path=ANY($2::text[]) AND id<>$3 ORDER BY slug COLLATE "C"';
+const ORIGIN_CLAIMS_WIN32_SQL = "SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND lower(replace(source_path,chr(92),'/'))=ANY($2::text[]) AND id<>$3 ORDER BY slug COLLATE \"C\"";
+
+export async function listOriginClaims(exec: SqlExecutor, sourceId: string, spellings: readonly string[],
+  opts: { lockKeys: readonly string[]; excludePageId?: number | null }): Promise<OriginClaimRow[]> {
+  for (const key of opts.lockKeys) {
+    await exec.executeRaw('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`gbrain:origin:${JSON.stringify([sourceId, key])}`]);
+  }
+  return exec.executeRaw<OriginClaimRow>(process.platform === 'win32' ? ORIGIN_CLAIMS_WIN32_SQL : ORIGIN_CLAIMS_SQL,
+  [sourceId, [...spellings], opts.excludePageId ?? -1]);
+}
+
+/**
+ * Records `sourcePath` as the origin of the page `pageId` (else `slug`) names, and drops its `origin_twin`
+ * database-only marker once it records that origin. `onlyIfUnset` fills a missing origin only; `liveOnly` never
+ * touches a tombstone. Returns the number of pages whose origin changed. The caller holds the origin check
+ * (`assertOriginUnclaimed`) in the same transaction and maps a unique violation on `pages_live_origin_key`.
+ */
+export async function bindPageOrigin(exec: SqlExecutor, target: PageOriginTarget & { sourcePath: string; onlyIfUnset?: boolean; liveOnly?: boolean }): Promise<number> {
+  const page = target.pageId != null ? sqlFragment`id=${target.pageId}` : sqlFragment`slug=${target.slug}`;
+  const differs = target.onlyIfUnset ? sqlFragment`source_path IS NULL` : sqlFragment`source_path IS DISTINCT FROM ${target.sourcePath}`;
+  const live = trustedSql(target.liveOnly ? ' AND deleted_at IS NULL' : '');
+  // origin-guard-ok: persistence/origin-guard.ts bindOrigin is the only caller and runs assertOriginUnclaimed first
+  const changed = (await exec.run(sqlFragment`UPDATE pages SET source_path=${target.sourcePath} WHERE source_id=${target.sourceId} AND ${page} AND ${differs}${live} RETURNING id`)).rows.length;
+  await exec.run(sqlFragment`UPDATE pages SET database_only_reason=NULL WHERE source_id=${target.sourceId} AND ${page} AND source_path=${target.sourcePath} AND database_only_reason='origin_twin'`);
+  return changed;
+}
+
+/**
+ * Ingest provenance a write records on its page. `ingestedAt` is an ISO timestamp (or null). `keepIngestedAt`: the page
+ * already has an `ingested_at`, which stays exactly as the column holds it (microseconds; an ISO string keeps milliseconds).
+ */
+export interface PageIngestStamp { sourceId: string; sourceKind: string | null; ingestedVia: string | null; ingestedAt: string | null; keepIngestedAt?: boolean }
+
+/** Records where page `slug` of `stamp.sourceId` came from (`source_kind`, `ingested_via`, `ingested_at`). A missing page writes nothing. */
+export async function stampPageIngest(exec: SqlExecutor, slug: string, stamp: PageIngestStamp): Promise<void> {
+  await exec.executeRaw(`UPDATE pages SET source_kind=$3,ingested_via=$4,ingested_at=CASE WHEN $6::boolean THEN ingested_at ELSE $5::timestamptz END
+          WHERE source_id=$1 AND slug=$2`, [stamp.sourceId, slug, stamp.sourceKind, stamp.ingestedVia, stamp.ingestedAt, stamp.keepIngestedAt === true]);
+}
+
 /** The closing seal of a coordinated import (page-state/projections.ts `sealImportedPage`). */
 export interface ImportedPageSeal { sourceId: string; revision: string | null; timelineText: string; chunkerVersion: number }
 
 /**
  * Stamps `chunker_version` on page `slug` whatever its revision and, when its `knowledge_revision` is
@@ -49,10 +108,35 @@ export function sealImportedPageStatement(slug: string, seal: ImportedPageSeal):
     search_vector=CASE WHEN knowledge_revision=${seal.revision}::uuid THEN ${trustedSql(pageSearchVectorSql('title', 'v.seal_input'))} ELSE search_vector END
     FROM (SELECT ${seal.timelineText}::text AS seal_input) v
     WHERE pages.source_id=${seal.sourceId} AND pages.slug=${slug} RETURNING pages.id`;
 }
 
+/** What a write's valid-time advisory compares of a page: its frontmatter and stored body, or a segmented body's content hash. */
+export interface LivePageBodyRow { frontmatter: unknown; compiled_truth: string | null; timeline: string | null; body_storage: string | null; content_hash: string | null }
+
+/** The body columns of live page `slug` of `opts.sourceId` (persistence/valid-time-advisory.ts), or null when it is not live. */
+export async function readLivePageBody(exec: LegacyUnscopedRead, slug: string, opts: { sourceId: string }): Promise<LivePageBodyRow | null> {
+  const [row] = await exec.executeRaw<LivePageBodyRow>(`SELECT frontmatter, compiled_truth, timeline, body_storage, content_hash FROM pages
+      WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [opts.sourceId, slug]);
+  return row ?? null;
+}
+
+/** The body columns of a page, read raw (no withdrawal overlay): NULL on a segmented page. */
+export interface InlinePageRegionsRow { compiled_truth: string | null; timeline: string | null }
+
+/** The stored body columns of page `pageId`, live or a tombstone (page-body/tail-digest.ts inlineRegions), or null when no page has the id. */
+export async function readInlinePageRegions(exec: LegacyUnscopedRead, pageId: number): Promise<InlinePageRegionsRow | null> {
+  const [row] = await exec.executeRaw<InlinePageRegionsRow>('SELECT compiled_truth, timeline FROM pages WHERE id=$1', [pageId]);
+  return row ?? null;
+}
+
+/** The stored `trust_tier` of the page `slug` names in the source, live or a tombstone (trust/page-write.ts storedPageTier), or null without one. */
+export async function readStoredPageTier(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<string | null> {
+  const [row] = await exec.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
+  return row ? row.trust_tier : null;
+}
+
 /** The page row columns a text projection is keyed on (page-state/projections.ts indexingContext). */
 export interface PageIndexingState { chunker_version: number | null; corpus_generation: string | null; page_kind: PageKind }
 
 /**
  * `readPageIndexingState`: page `pageId`'s stored chunker version, corpus generation and page kind, live or a tombstone,
@@ -70,5 +154,38 @@ export async function readPageIndexingState(exec: LegacyUnscopedRead, pageId: nu
 export async function hasSegmentStorage(exec: LegacyUnscopedRead): Promise<boolean> {
   const [row] = await exec.executeRaw<{ present: boolean }>(
     'SELECT EXISTS (SELECT 1 FROM page_body_stagings) OR EXISTS (SELECT 1 FROM page_segment_texts) AS present');
   return row?.present === true;
 }
+
+/**
+ * Forgets the file page `pageId` records (`source_path` and `source_uri` set to NULL) and marks it database-only with
+ * `reason` (`detached`, `origin_twin`): the repair detach statement origin-twins.ts, persistence/twin-merge.ts and
+ * file-drift.ts sent. Live or a tombstone. The knowledge revision stays: neither column is part of it.
+ */
+export async function detachPageOrigin(exec: SqlExecutor, pageId: number, reason: string): Promise<void> {
+  await exec.run(sqlFragment`UPDATE pages SET source_path=NULL, source_uri=NULL, database_only_reason=${reason} WHERE id=${pageId}`);
+}
+
+/** The `database_only_reason` of the page `slug` names in the source, live or a tombstone, or null (also for no such page). */
+export async function readPageDatabaseOnlyReason(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<string | null> {
+  const [row] = await exec.executeRaw<{ database_only_reason: string | null }>('SELECT database_only_reason FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
+  return row?.database_only_reason ?? null;
+}
+
+/** Gives page `pageId` a new knowledge revision (live or a tombstone), which also clears its text projection seal. */
+export async function bumpPageKnowledgeRevision(exec: SqlExecutor, pageId: number): Promise<void> {
+  await exec.run(sqlFragment`UPDATE pages SET knowledge_revision=gen_random_uuid() WHERE id=${pageId}`);
+}
+
+/**
+ * Removes `keys` from the frontmatter of live page `pageId` of the source. A page that held one of them takes a new
+ * knowledge revision; a tombstone, another source's page or a page without the keys keeps its revision.
+ */
+export async function removePageFrontmatterKeys(exec: SqlExecutor, sourceId: string, pageId: number, keys: readonly string[]): Promise<void> {
+  await exec.run(sqlFragment`UPDATE pages SET frontmatter=frontmatter-${[...keys]}::text[] WHERE id=${pageId} AND source_id=${sourceId} AND deleted_at IS NULL`);
+}
+
+/** Sets the `type` of the page `slug` names in the source, live or a tombstone. A changed type takes a new knowledge revision. */
+export async function setPageType(exec: SqlExecutor, sourceId: string, slug: string, type: string): Promise<void> {
+  await exec.run(sqlFragment`UPDATE pages SET type=${type} WHERE source_id=${sourceId} AND slug=${slug}`);
+}

```

### src/core/facts/withdrawal-schema.ts
```diff
diff --git a/src/core/facts/withdrawal-schema.ts b/src/core/facts/withdrawal-schema.ts
index 61fd8b600f..73b4ad272d 100644
--- a/src/core/facts/withdrawal-schema.ts
+++ b/src/core/facts/withdrawal-schema.ts
@@ -15,28 +15,82 @@ export function normalizeLoweredClaim(claim: string): string {
   let out = '';
   for (const char of claim) out += FINGERPRINT_PUNCTUATION.includes(char) ? ' ' : char;
   return out.replace(/ +/g, ' ').replace(/\.(?=[. ]|$)/g, ' ').replace(/ +/g, ' ').replace(/^ | $/g, '');
 }
 
+/**
+ * Whitespace the fact fingerprint and the fence overlay fold, as an explicit regex class: the code points Rust
+ * `is_pg_space` (rust/crates/gbrain-store/src/cli_reads/pg_text.rs) and PGLite's `[[:space:]]` take. Postgres
+ * `[[:space:]]` follows the database locale (en_US.utf8 leaves out U+0085 and adds U+1680), so a locale class would
+ * give one claim two fingerprints across engines (v353).
+ */
+export const FACT_SPACE_CLASS = '[\\x09-\\x0d \\u0085\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]';
+
 // Built-ins are schema-qualified instead of pinning search_path on these SQL
 // functions, which must stay inlinable (an index expression uses them); the
 // results are byte-identical (test/fact-fingerprint-search-path.test.ts).
-const NORMALIZE_CLAIM_SQL = `pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}', '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' ')`;
+const normalizeClaimSql = (space: string) => `pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '${FINGERPRINT_PUNCTUATION.replace(/'/g, "''")}', '${' '.repeat([...FINGERPRINT_PUNCTUATION].length)}'), '${space}+', ' ', 'g'), '\\.(?=[. ]|$)', ' ', 'g'), ' +', ' ', 'g'), ' ')`;
+const NORMALIZE_CLAIM_SQL = normalizeClaimSql(FACT_SPACE_CLASS);
+const fingerprintBody = (space: string) => `pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(${normalizeClaimSql(space)}, 'UTF8')), 'hex')`;
+
+/** SQL: `claim` holds a FACT_SPACE_CLASS character the locale's `[[:space:]]` leaves out (U+0085 on en_US.utf8). */
+const keepsListSpaceSql = (claim: string) =>
+  `pg_catalog.regexp_replace(${claim}, '[[:space:]]', '', 'g') OPERATOR(pg_catalog.~) '${FACT_SPACE_CLASS}'`;
+/** SQL: `claim` holds a character the locale's `[[:space:]]` takes and FACT_SPACE_CLASS leaves out (U+1680 on en_US.utf8). */
+const localeOnlySpaceSql = (claim: string) =>
+  `pg_catalog.regexp_replace(${claim}, '${FACT_SPACE_CLASS}', '', 'g') OPERATOR(pg_catalog.~) '[[:space:]]'`;
+
+/**
+ * The v2 fingerprint (`gbrain_fact_fingerprint` before v353: whitespace by the locale's `[[:space:]]`) of SQL
+ * expression `claim`, spelled with built-ins only so a guard function can match a legacy ledger hash at any migration
+ * point, before v353 creates gbrain_fact_fingerprint_v2.
+ */
+export function factFingerprintV2Sql(claim: string): string {
+  return fingerprintBody('[[:space:]]').replace(/\bclaim\b/g, () => claim);
+}
+
+/**
+ * `factFingerprintV2Sql(claim)` where no current fingerprint can equal it, else NULL: the old fold left a character of
+ * FACT_SPACE_CLASS in place (U+0085 on en_US.utf8), which the current fold never leaves. Where the old fold folded a
+ * character the current one keeps (U+1680), the v2 hash is the current hash of another spelling, so a ledger row under it
+ * may be that spelling's and matching it would differ from PGLite and the Rust store; such a row matches that spelling only.
+ */
+export function legacyFingerprintV2Sql(claim: string): string {
+  return `CASE WHEN ${keepsListSpaceSql(claim)} THEN ${factFingerprintV2Sql(claim)} END`;
+}
+
+/** Every character either fold (the current class, any locale's `[[:space:]]`) may treat as space outside ASCII; a claim with none has one fingerprint. */
+const FOLDS_MAY_DIFFER = /[\u0085\u00a0\u1680\u180e\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]/;
+
+/** Whether `claim`'s v2 fingerprint may differ from its current one (no query is needed for any other claim). */
+export const mayHaveLegacyFingerprint = (claim: string): boolean => FOLDS_MAY_DIFFER.test(claim);
 
 /** The fingerprint SQL functions, also re-created on their own by the search_path migration. */
 export const FACT_FINGERPRINT_FUNCTION_STATEMENTS = [
+  // _v1 and _v2 fold whitespace by the locale's [[:space:]]. Where that folds a character the current fold keeps
+  // (U+1680 on en_US.utf8), the old hash is the current hash of another spelling ("X Y" for "X\u1680Y"), so matching it
+  // would let a withdrawal or purge of that spelling reach this claim on Postgres only; there each answers NULL, as
+  // legacyFingerprintV2Sql. PGLite's [[:space:]] is the explicit list, so there _v1 is unchanged and _v2 is NULL (it
+  // equals the current fingerprint).
   `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint_v1(claim TEXT) RETURNS TEXT
     LANGUAGE SQL IMMUTABLE STRICT AS $fn$
-      SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(claim)), '[[:space:]]+', ' ', 'g'), 'UTF8')), 'hex')
+      SELECT CASE WHEN ${keepsListSpaceSql('claim')} OR NOT ${localeOnlySpaceSql('claim')} THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(claim)), '[[:space:]]+', ' ', 'g'), 'UTF8')), 'hex') END
     $fn$`,
   `CREATE OR REPLACE FUNCTION gbrain_fact_normalize(claim TEXT) RETURNS TEXT
     LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT ${NORMALIZE_CLAIM_SQL} $fn$`,
   // Inlined rather than calling gbrain_fact_normalize: index builds resolve
   // functions with a restricted search_path, so the index expression must
   // reference only built-ins.
   `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(claim TEXT) RETURNS TEXT
-    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(${NORMALIZE_CLAIM_SQL}, 'UTF8')), 'hex') $fn$`,
+    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT ${fingerprintBody(FACT_SPACE_CLASS)} $fn$`,
+  // v353: the current fingerprint under its version name, and the locale-folded one every ledger hash Postgres
+  // stored before v353 carries (where no current fingerprint can equal it). A ledger hash matches a claim by any of
+  // fingerprint, _v2 and _v1.
+  `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint_v3(claim TEXT) RETURNS TEXT
+    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT ${fingerprintBody(FACT_SPACE_CLASS)} $fn$`,
+  `CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint_v2(claim TEXT) RETURNS TEXT
+    LANGUAGE SQL IMMUTABLE STRICT AS $fn$ SELECT ${legacyFingerprintV2Sql('claim')} $fn$`,
 ] as const;
 
 /**
  * Durable withdrawal survives deletion/recreation of the derived facts index.
  *
@@ -45,11 +99,12 @@ export const FACT_FINGERPRINT_FUNCTION_STATEMENTS = [
  * fact cannot say whom it was about, and rows recorded before subject scoping
  * keep their source-wide reach, so an upgrade never resurrects a forgotten
  * claim. A withdrawal matches a fact when `subject = '*' OR subject =
  * entity_slug`. Fingerprints fold case, whitespace and punctuation (v174);
  * ledger rows written earlier carry the exact v1 fingerprint and keep
- * matching through gbrain_fact_fingerprint_v1.
+ * matching through gbrain_fact_fingerprint_v1, and rows Postgres wrote before
+ * v353 folded whitespace by locale and keep matching through _v2.
  */
 /**
  * GBRA-574 A1: whether row `r`'s entity is unbacked, as SQL: a bare name key (no directory, the form conversation
  * extraction keeps for a full name with no page, entities/resolve-on-save.ts) with no live page at that slug in the
  * row's source (`source`, default `r.source_id`). Withdrawal and purge treat such a fact as subject '*': forgetting or
@@ -88,11 +143,11 @@ export const FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION
         PERFORM id FROM sources WHERE id = NEW.source_id FOR SHARE;
         SELECT min(withdrawn_at) INTO withdrawn FROM fact_withdrawals
           WHERE source_id = NEW.source_id AND visibility = NEW.visibility
             AND (CASE WHEN starts_with(COALESCE(NEW.source_markdown_slug, ''), 'memory/members/') THEN subject = NEW.source_markdown_slug
               ELSE subject = '*' OR subject = NEW.entity_slug OR (${unbackedEntitySql('NEW')} AND NOT ${ownedMemorySubjectSql('subject')}) END)
-            AND fact_hash IN (gbrain_fact_fingerprint(NEW.fact), gbrain_fact_fingerprint_v1(NEW.fact));
+            AND fact_hash IN (gbrain_fact_fingerprint(NEW.fact), ${legacyFingerprintV2Sql('NEW.fact')}, gbrain_fact_fingerprint_v1(NEW.fact));
         IF withdrawn IS NOT NULL THEN
           NEW.expired_at := withdrawn;
           NEW.valid_until := LEAST(COALESCE(NEW.valid_until, withdrawn), withdrawn);
         END IF;
       END IF;

```

### src/core/engine-sql/dialect-postgres.ts
```diff
(no diff)
```

### src/core/engine-sql/executor.ts
```diff
(no diff)
```

### test/helpers/sql-text-normalizer.ts
```diff
(no diff)
```

### src/core/postgres-engine.ts (complete relevant hunks only)
```diff
diff --git a/src/core/postgres-engine.ts b/src/core/postgres-engine.ts
index fcf95616ff..8282f2c9bc 100644
--- a/src/core/postgres-engine.ts
+++ b/src/core/postgres-engine.ts
@@ -1332,114 +2430,697 @@ export class PostgresEngine implements BrainEngine {
   listDecideResolvedModels(sinceHours: number) { return this.decideRead(exec => decideStoreImpl.listDecideResolvedModels(exec, sinceHours)); }
   listDecideMixedModelDecisions(sinceHours: number) { return this.decideRead(exec => decideStoreImpl.listDecideMixedModelDecisions(exec, sinceHours)); }
   insertDecideCalibration(row: decideStoreImpl.DecideCalibrationInsert) { return decideStoreImpl.insertDecideCalibration(this, row); }
   storeDecideQualification(id: number, q: decideStoreImpl.DecideQualification) { return decideStoreImpl.storeDecideQualification(this, id, q); }
   listDecideCalibrations(opts?: { slot?: string; includeRetired?: boolean }) { return this.decideRead(exec => decideStoreImpl.listDecideCalibrations(exec, opts)); }
   getDecideCalibration(id: number) { return decideStoreImpl.getDecideCalibration(this, id); }
   setDecideCalibrationRetired(id: number, retired: boolean) { return decideStoreImpl.setDecideCalibrationRetired(this, id, retired); }
   readLedgerSource(sourceId: string, opts?: { batch?: boolean }) { return this.preparationRead(exec => beliefImpl.readLedgerSource(unscopedExecutor(exec, 'belief: ledger source probe ran unscoped through executeRaw'), sourceId, opts), opts?.batch); }
-  insertBeliefEvents(rows: readonly beliefLedgerImpl.BeliefEventInsertRow[]) { return beliefLedgerImpl.insertBeliefEvents(refuseAborted(this.autocommitSql), rows); }
-  markBeliefCommits(publicationIds: readonly string[]) { return beliefLedgerImpl.markBeliefCommits(refuseAborted(this.autocommitSql), publicationIds); }
-  readOpenBeliefLifetimes(pairs: readonly { incarnation: string; slug: string }[]) { return beliefLedgerImpl.readOpenBeliefLifetimes(unscopedExecutor(refuseAborted(this.engineSql), 'belief: the ledger write path ran this read through executeRaw unscoped'), pairs); }
-  endBeliefLifetime(lifetime: string) { return beliefLedgerImpl.endBeliefLifetime(refuseAborted(this.autocommitSql), lifetime); }
-  readBeliefStateRows(input: beliefStateImpl.BeliefStateRowsInput) { return beliefStateImpl.readBeliefStateRows(unscopedExecutor(refuseAborted(this.engineSql), 'belief: the ledger state read ran this read through executeRaw unscoped'), input); }
-  readBeliefFactsById(ids: readonly number[]) { return beliefStateImpl.readBeliefFactsById(unscopedExecutor(refuseAborted(this.engineSql), 'belief: the ledger state read ran this read through executeRaw unscoped'), ids); }
-  bumpSourcePurgeEpoch(sourceId: string) { return beliefPurgeImpl.bumpSourcePurgeEpoch(refuseAborted(this.autocommitSql), sourceId); }
-  hasBeliefEvents(sourceId: string) { return beliefPurgeImpl.hasBeliefEvents(unscopedExecutor(refuseAborted(this.engineSql), 'belief: the purge ran this read through executeRaw unscoped'), sourceId); }
-  countSearchVectorRows() { return searchVectorImpl.countSearchVectorRows(this); }
-  private get chunkRead() { return unscopedExecutor(refuseAborted(this.engineSql), 'chunk reads: master engine.executeRaw, unscoped'); }
-  hasUnsealedPages(scope: UnsealedPageScope) { return chunkReadsImpl.hasUnsealedPages(this.chunkRead, scope); }
+  readBeliefTombstones(sourceId: string, factFps: readonly string[], takeFps: readonly string[]) { return beliefLedgerImpl.readBeliefTombstones(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, factFps, takeFps); }
+  readLegacyClaimFingerprints(sourceId: string, claims: readonly string[]) { return beliefLedgerImpl.readLegacyClaimFingerprints(unscopedExecutor(this.engineSql, 'belief: the pre-v353 fingerprint probe ran this read through executeRaw unscoped'), sourceId, claims); }
+  readLegacyBeliefTombstones(sourceId: string, probes: Parameters<typeof beliefLedgerImpl.readLegacyBeliefTombstones>[2]) { return beliefLedgerImpl.readLegacyBeliefTombstones(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, probes); }
+  readLatestBeliefCoverage(sourceId: string) { return beliefLedgerImpl.readLatestBeliefCoverage(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId); }
+  hasBeliefBaseline(sourceId: string, slug: string, runId: string) { return beliefLedgerImpl.hasBeliefBaseline(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, slug, runId); }
+  listBeliefBaselinePending(sourceId: string, runId: string, after: string, skip: readonly string[], limit: number) { return beliefLedgerImpl.listBeliefBaselinePending(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId, after, skip, limit); }
+  countBeliefBaselineSlugs(sourceId: string, runId: string) { return beliefLedgerImpl.countBeliefBaselineSlugs(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId); }
+  listBeliefDriftCandidates(sourceId: string, incarnation: string) { return beliefLedgerImpl.listBeliefDriftCandidates(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation); }
+  readNewestBeliefEvent(sourceId: string, incarnation: string, slug: string) { return beliefLedgerImpl.readNewestBeliefEvent(unscopedExecutor(this.engineSql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation, slug); }
+  readCycleListingInstant() { return cycleReadsImpl.readCycleListingInstant(this.executeRaw.bind(this)); }
+  listSourceChangedPagesAfter(sourceId: string, since: string | null, slug: string, limit: number) { return cycleReadsImpl.listSourceChangedPagesAfter(this.executeRaw.bind(this), sourceId, since, slug, limit); }
+  listOrphanLifetimes(sourceId: string, limit: number, deep: boolean) { return cycleReadsImpl.listOrphanLifetimes(this.executeRaw.bind(this), sourceId, limit, deep); }
+  readBeliefRedactions(sourceId: string, subjectKeys: readonly string[], fieldHashes: readonly string[]) { return beliefLedgerImpl.readBeliefRedactions(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, subjectKeys, fieldHashes); }
+  insertBeliefRedaction(row: beliefLedgerImpl.BeliefRedactionInsert) { return beliefLedgerImpl.insertBeliefRedaction(this.autocommitSql, row); }
+  releaseBeliefRedactions(ids: readonly number[], publicationId: string, releasedHash: string) { return beliefLedgerImpl.releaseBeliefRedactions(this.autocommitSql, ids, publicationId, releasedHash); }
+  insertBeliefEvents(rows: readonly beliefLedgerImpl.BeliefEventInsertRow[]) { return beliefLedgerImpl.insertBeliefEvents(this.autocommitSql, rows); }
+  markBeliefCommits(publicationIds: readonly string[]) { return beliefLedgerImpl.markBeliefCommits(this.autocommitSql, publicationIds); }
+  readOpenBeliefLifetimes(pairs: readonly { incarnation: string; slug: string }[]) { return beliefLedgerImpl.readOpenBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), pairs); }
+  endBeliefLifetime(lifetime: string) { return beliefLedgerImpl.endBeliefLifetime(this.autocommitSql, lifetime); }
+  mintBeliefLifetime(mint: beliefLedgerImpl.BeliefLifetimeMint) { return beliefLedgerImpl.mintBeliefLifetime(this.autocommitSql, mint); }
+  renameBeliefLifetime(lifetime: string, slug: string, pageId: number) { return beliefLedgerImpl.renameBeliefLifetime(this.autocommitSql, lifetime, slug, pageId); }
+  readMovedBeliefLifetimes(pageIds: readonly number[]) { return beliefLedgerImpl.readMovedBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), pageIds); }
+  readBeliefStateRows(input: beliefStateImpl.BeliefStateRowsInput) { return beliefStateImpl.readBeliefStateRows(unscopedExecutor(this.engineSql, 'belief: the ledger state read ran this read through executeRaw unscoped'), input); }
+  readBeliefFactsById(ids: readonly number[]) { return beliefStateImpl.readBeliefFactsById(unscopedExecutor(this.engineSql, 'belief: the ledger state read ran this read through executeRaw unscoped'), ids); }
+  bumpSourcePurgeEpoch(sourceId: string) { return beliefPurgeImpl.bumpSourcePurgeEpoch(this.autocommitSql, sourceId); }
+  hasBeliefEvents(sourceId: string) { return beliefPurgeImpl.hasBeliefEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId); }
+  registerPurgeRedaction(row: beliefPurgeImpl.PurgeRedactionInsert) { return beliefPurgeImpl.registerPurgeRedaction(this.autocommitSql, row); }
+  releasePurgeRedactionsForField(row: beliefPurgeImpl.PurgeRedactionRelease) { return beliefPurgeImpl.releasePurgeRedactionsForField(this.autocommitSql, row); }
+  replayPagePurges(row: beliefPurgeImpl.ReplayPagePurges) { return beliefPurgeImpl.replayPagePurges(this.autocommitSql, row); }
+  readPurgeReplaySchema(stores: readonly string[]) { return beliefPurgeImpl.readPurgeReplaySchema(unscopedExecutor(this.engineSql, 'belief: the purge replay ran these probes through executeRaw unscoped'), stores); }
+  listDerivedStreamSlugs(sourceId: string, factIds: readonly number[], takeIds: readonly number[], pageIds: readonly number[]) { return beliefPurgeLedgerImpl.listDerivedStreamSlugs(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, factIds, takeIds, pageIds); }
+  listMissingPreimages(pageIds: readonly number[], revisions: readonly string[]) { return beliefPurgeLedgerImpl.listMissingPreimages(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageIds, revisions); }
+  redactPurgedBeliefKeys(input: beliefPurgeLedgerImpl.RedactPurgedKeysInput) { return beliefPurgeLedgerImpl.redactPurgedBeliefKeys(this.autocommitSql, input); }
+  listBeliefCarrierEvents(sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefCarrierEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, after); }
+  readBeliefEventValue(sourceId: string, id: number) { return beliefPurgeLedgerImpl.readBeliefEventValue(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, id); }
+  rewriteBeliefEventFields(input: beliefPurgeLedgerImpl.BeliefEventRewrite) { return beliefPurgeLedgerImpl.rewriteBeliefEventFields(this.autocommitSql, input); }
+  rechainBeliefPriorHash(input: beliefPurgeLedgerImpl.BeliefPriorRechain) { return beliefPurgeLedgerImpl.rechainBeliefPriorHash(this.autocommitSql, input); }
+  listBeliefQuotingRows(kind: beliefPurgeLedgerImpl.BeliefQuotingKind, sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefQuotingRows(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), kind, sourceId, after); }
+  listPageBeliefLifetimes(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPageBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
+  listPagePurgeLiveClaims(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPagePurgeLiveClaims(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
+  listPageVersionFenceBodies(pageId: number, after: number) { return beliefPurgeLedgerImpl.listPageVersionFenceBodies(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageId, after); }
+  listLifetimeClaimEvents(sourceId: string, lifetimes: readonly string[], after: number) { return beliefPurgeLedgerImpl.listLifetimeClaimEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, lifetimes, after); }
+  listPurgeCarrierVersions(sourceId: string, versionIds: readonly number[]) { return beliefPurgeLedgerImpl.listPurgeCarrierVersions(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, versionIds); }
+  listKnownBeliefSubjectKeys(sourceId: string, keys: readonly string[]) { return beliefPurgeLedgerImpl.listKnownBeliefSubjectKeys(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, keys); }
   async listCoveredSources(subjectKey: string) { return this.engineRead(exec => beliefImpl.listCoveredSources(exec, subjectKey)); }
   isFolderRestricted(sourceId: string, slug: string, opts?: { timeoutMs?: number }) { return opts?.timeoutMs !== undefined ? accessControlImpl.isFolderRestrictedTimed(this, sourceId, slug, opts.timeoutMs) : this.preparationRead(exec => accessControlImpl.isFolderRestricted(unscopedExecutor(exec, 'access: folder rule read ran unscoped through executeRaw'), sourceId, slug)); }
   readIgnoredPrivacyLabelPages(sourceId: string, scope: { slugs: readonly string[] } | { since: string }, opts?: { limit?: number; timeoutMs?: number; honorAliases?: boolean }) { return entityReadsImpl.readIgnoredPrivacyLabelPages(this, sourceId, scope, opts); }
   readLivePageFrontmatter(sourceId: string, slug: string, opts?: { timeoutMs?: number }) { return entityReadsImpl.readLivePageFrontmatter(this, sourceId, slug, opts); }
   listLocalPathSources() { return this.ownRawRead(exec => sourcesImpl.listLocalPathSources(exec)); }
   listSourceRoutingRows() { return this.ownRawRead(exec => sourcesImpl.listSourceRoutingRows(exec)); }
   countDefaultSourceSplit() { return this.ownRawRead(exec => sourcesImpl.countDefaultSourceSplit(exec)); }
   listImportOriginDirs(excludeSourceId: string) { return this.ownRawRead(exec => sourcesImpl.listImportOriginDirs(exec, excludeSourceId)); }
   sampleImportedDirSlugs(sourceId: string, dirUris: string[]) { return this.ownRawRead(exec => sourcesImpl.sampleImportedDirSlugs(exec, sourceId, dirUris)); }
   sampleDefaultHashTwinSlugs(targetSourceId: string) { return this.ownRawRead(exec => sourcesImpl.sampleDefaultHashTwinSlugs(exec, targetSourceId)); }
   readSourceRow(sourceId: string) { return this.ownRawRead(exec => sourcesImpl.readSourceRow(exec, sourceId)); }
-  // autocommitSql keeps executeRaw's read-only-default retry (#7183); refuseAborted keeps executeRaw's refusal of a cancelled request, which sends no UPDATE.
-  markSourceSynced(sourceId: string) { return sourcesImpl.markSourceSynced(refuseAborted(this.autocommitSql), sourceId); }
   // The member lookup and the folder access read run through this engine's executeRaw, as access/caller.ts did; under a
   // preparer's read deadline they run as the other typed preparation reads do (preparationRead), ending at the deadline.
   readLiveMember(via: MemberBindingVia, key: string) { return this.ownRawRead(exec => accessControlImpl.readLiveMember(exec, via, key)); }
   readFolderAccess(readers: readonly string[]) { return this.ownRawRead(exec => accessControlImpl.readFolderAccess(exec, readers)); }
+  // Session state runs through this engine's executeRaw, as context/session-state.ts did (engine-sql/session-state.ts).
+  upsertSessionState(sourceId: string, clientId: string, sessionId: string, write: sessionStateImpl.SessionStateWrite) { return sessionStateImpl.upsertSessionState(this, sourceId, clientId, sessionId, write); }
+  readSessionCursor(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readSessionCursor(exec, sourceId, clientId, sessionId)); }
+  readDeltaSessionRow(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readDeltaSessionRow(exec, sourceId, clientId, sessionId)); }
+  readCheckpointManifestRow(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readCheckpointManifestRow(exec, sourceId, clientId, sessionId)); }
+  writeCheckpointManifest(sourceId: string, clientId: string, sessionId: string, manifest: readonly unknown[]) { return sessionStateImpl.writeCheckpointManifest(this, sourceId, clientId, sessionId, manifest); }
+  ageOutSessionState(olderThanDays: number) { return sessionStateImpl.ageOutSessionState(this, olderThanDays); }
+  capSessionStatePerClient(maxRowsPerClient: number) { return sessionStateImpl.capSessionStatePerClient(this, maxRowsPerClient); }
+  listAppliedPolicyRevisions() { return this.preparationRead(exec => accessControlImpl.listAppliedPolicyRevisions(unscopedExecutor(exec, 'access: applied revision read ran unscoped through executeRaw'))); }
+  listFactsFencePages(q: sweepReadsImpl.FactsFencePagesQuery) { return sweepReadsImpl.listFactsFencePages(this, q); }
+  listSweepStalePages(q: sweepReadsImpl.SweepStalePagesQuery) { return sweepReadsImpl.listSweepStalePages(this, q); }
+  listSweepDeferredPages(q: sweepReadsImpl.SweepDeferredPagesQuery) { return sweepReadsImpl.listSweepDeferredPages(this, q); }
+  listPageRefsForSlugs(slugs: readonly string[]) { return sweepReadsImpl.listPageRefsForSlugs(this, slugs); }
   readMayActFor(via: MayActForVia, key: string): Promise<string[] | string | null> { return this.ownRawRead(raw => accessControlImpl.readMayActFor(raw, via, key)); }
+  readJobPrincipal(principal: { kind: JobPrincipalKind; id: string }) { return this.ownRawRead(exec => accessControlImpl.readJobPrincipal(exec, principal)); }
   readAudiencePrincipals(memberIds: readonly string[], groupIds: readonly string[]): Promise<AudiencePrincipalRows> { return this.ownRawRead(raw => accessControlImpl.readAudiencePrincipals(raw, memberIds, groupIds)); }
+  // The folder-rule policy members (engine-sql/access-policy.ts), on this handle: a transaction's own clone inside one.
+  readAccessStoreConfig(sourceId: string) { return accessPolicyImpl.readAccessStoreConfig(this, sourceId); }
+  writeAccessStoreConfig(sourceId: string, store: string) { return accessPolicyImpl.writeAccessStoreConfig(this, sourceId, store); }
+  ensureAccessPolicyState(sourceId: string) { return accessPolicyImpl.ensureAccessPolicyState(this, sourceId); }
+  lockAccessPolicy(sourceId: string) { return accessPolicyImpl.lockAccessPolicy(this, sourceId); }
+  listAccessRules(sourceId: string) { return accessPolicyImpl.listAccessRules(this, sourceId); }
+  readAccessPolicyRevisions(query: accessPolicyImpl.AccessRevisionQuery) { return accessPolicyImpl.readAccessPolicyRevisions(this, query); }
+  listAccessCoverage(sourceId: string) { return accessPolicyImpl.listAccessCoverage(this, sourceId); }
+  readAccessStateUnreadable() { return accessPolicyImpl.readAccessStateUnreadable(this); }
+  applyAccessRuleChanges(sourceId: string, changes: accessPolicyImpl.AccessRuleChanges) { return accessPolicyImpl.applyAccessRuleChanges(this, sourceId, changes); }
+  restampAccessWindow(sourceId: string, after: number, batch: number) { return accessPolicyImpl.restampAccessWindow(this, sourceId, after, batch); }
+  finishAccessRestamp(sourceId: string) { return accessPolicyImpl.finishAccessRestamp(this, sourceId); }
+  countAccessFolderDrift(sourceId: string) { return accessPolicyImpl.countAccessFolderDrift(this, sourceId); }
+  insertAccessPolicyRevision(row: accessPolicyImpl.AccessRevisionInsert) { return accessPolicyImpl.insertAccessPolicyRevision(this, row); }
+  markAccessRevisionsApplied(sourceId: string, upTo?: number) { return accessPolicyImpl.markAccessRevisionsApplied(this, sourceId, upTo); }
+  approveAccessPolicyRevision(sourceId: string, revision: number, actor: string) { return accessPolicyImpl.approveAccessPolicyRevision(this, sourceId, revision, actor); }
+  hasAccessPolicyState(sourceId: string) { return accessPolicyImpl.hasAccessPolicyState(this, sourceId); }
+  listAccessPrefixSlugs(sourceId: string, prefixes: string | readonly string[]) { return accessPolicyImpl.listAccessPrefixSlugs(this, sourceId, prefixes); }
+  readAccessPolicyMarks(sourceId: string, operationId?: string) { return accessPolicyImpl.readAccessPolicyMarks(this, sourceId, operationId); }
+  replaceAccessInvalidCoverage(sourceId: string, prefixes: readonly string[], detail: unknown) { return accessPolicyImpl.replaceAccessInvalidCoverage(this, sourceId, prefixes, detail); }
+  // The access setup and policy-store members (engine-sql/access-setup.ts), on this handle: a transaction's own clone inside one.
+  listUnboundTokenNames() { return accessSetupImpl.listUnboundTokenNames(this); }
+  listUnboundClientIds() { return accessSetupImpl.listUnboundClientIds(this); }
+  readLiveAccessToken(name: string) { return accessSetupImpl.readLiveAccessToken(this, name); }
+  filterUnarchivedSourceIds(ids: readonly string[]) { return accessSetupImpl.filterUnarchivedSourceIds(this, ids); }
+  recordTokenSetupReads(name: string, reads: readonly string[]) { return accessSetupImpl.recordTokenSetupReads(this, name, reads); }
+  listKeysReadingSource(sourceId: string) { return accessSetupImpl.listKeysReadingSource(this, sourceId); }
+  countCompanyPages(sourceId: string) { return accessSetupImpl.countCompanyPages(this, sourceId); }
+  revokeAccessTokenById(id: string) { return accessSetupImpl.revokeAccessTokenById(this, id); }
+  readUnfinishedAccessMigration(sourceId: string) { return accessSetupImpl.readUnfinishedAccessMigration(this, sourceId); }
+  insertAccessMigration(id: string, sourceId: string, direction: string) { return accessSetupImpl.insertAccessMigration(this, id, sourceId, direction); }
+  recordAccessMigrationPhase(id: string, phase: string, receipts: Record<string, unknown>) { return accessSetupImpl.recordAccessMigrationPhase(this, id, phase, receipts); }
+  switchAccessMigration(id: string, receipts: Record<string, unknown>) { return accessSetupImpl.switchAccessMigration(this, id, receipts); }
+  listAccessPolicySources() { return accessSetupImpl.listAccessPolicySources(this); }
+  countPeopleFolderPages() { return accessSetupImpl.countPeopleFolderPages(this); }
+  countOpenPages(sources: readonly string[], exclude: readonly accessSetupImpl.OpenPageExclusion[]) { return accessSetupImpl.countOpenPages(this, sources, exclude); }
   readAccessMembers(by: AccessMemberLookup): Promise<AccessMemberRow[]> { return accessControlImpl.readAccessMembers(this, by); }
+  readAccessCredentials(by: AccessCredentialLookup): Promise<AccessCredentialRow[]> { return accessControlImpl.readAccessCredentials(this, by); }
+  listOwnerCredentialRows(memberId: string) { return accessControlImpl.listOwnerCredentialRows(this, memberId); }
+  insertPinnedQuestion(row: PinnedQuestionInsert) { return pinnedQuestionsImpl.insertPinnedQuestion(this, row); }
+  readPinnedQuestion(sourceId: string, slug: string) { return pinnedQuestionsImpl.readPinnedQuestion(this, sourceId, slug); }
+  listPinnedQuestions(filter: PinnedQuestionFilter) { return pinnedQuestionsImpl.listPinnedQuestions(this, filter); }
+  insertVolunteerEvents(rows: readonly VolunteerEventInsert[]) { return volunteerEventsImpl.insertVolunteerEvents(this, rows); }
+  readVolunteerUsage(sourceIds: readonly string[], days: number) { return volunteerEventsImpl.readVolunteerUsage(this, sourceIds, days); }
+  deleteVolunteerEventsOlderThan(ttlDays: number) { return volunteerEventsImpl.deleteVolunteerEventsOlderThan(this, ttlDays); }
+  insertRetrievalEvents(events: RetrievalEventInsert[]) { return retrievalFeedbackImpl.insertRetrievalEvents(this, events); }
+  readRetrievalEvent(id: string) { return retrievalFeedbackImpl.readRetrievalEvent(this, id); }
+  readPageFeedbackWeights(pageIds: readonly number[]) { return retrievalFeedbackImpl.readPageFeedbackWeights(this, pageIds); }
+  applyRetrievalRatings(args: RetrievalRatingBatch) { return retrievalFeedbackImpl.applyRetrievalRatings(this, args); }
+  readGitGapSourceRow(sourceId: string) { return gitGapCensusImpl.readGitGapSourceRow(this, sourceId); }
+  countGitGapLivePages(sourceId: string) { return gitGapCensusImpl.countGitGapLivePages(this, sourceId); }
+  markTransactionReadOnly() { return gitGapCensusImpl.markTransactionReadOnly(this); }
+  listGitGapNewestPages(sourceId: string, limit: number) { return gitGapCensusImpl.listGitGapNewestPages(this, sourceId, limit); }
+  countGitGapUnreadFacts(sourceId: string, pageIds: readonly string[]) { return gitGapCensusImpl.countGitGapUnreadFacts(this, sourceId, pageIds); }
+  readGitGapPageBatch(sourceId: string, batch: GitGapBatch) { return gitGapCensusImpl.readGitGapPageBatch(this, sourceId, batch); }
+  countGitGapFactsOnPages(sourceId: string, slugs: readonly string[]) { return gitGapCensusImpl.countGitGapFactsOnPages(this, sourceId, slugs); }
+  countGitGapTimelineOnPages(pageIds: readonly number[]) { return gitGapCensusImpl.countGitGapTimelineOnPages(this, pageIds); }
+  readGitGapSourceRows(sourceId: string, derivedLinkSources: readonly string[], holdOp: string) { return gitGapCensusImpl.readGitGapSourceRows(this, sourceId, derivedLinkSources, holdOp); }
+  revokeAccessTokensNamed(name: string) { return accessCredentials.revokeAccessTokensNamed(this, name); }
+  revokeAccessToken(id: string) { return accessCredentials.revokeAccessToken(this, id); }
+  deleteOAuthClient(clientId: string) { return accessCredentials.deleteOAuthClient(this, clientId); }
+  readActiveAccessTokenGrant(id: string, field: ActiveTokenGrantField) { return accessCredentials.readActiveAccessTokenGrant(this, id, field); }
+  accessTokenLive(id: string) { return accessCredentials.accessTokenLive(this, id); }
+  oauthClientLive(clientId: string) { return accessCredentials.oauthClientLive(this, clientId); }
+  readOauthClientColumns(probe: OauthClientProbe) { return accessCredentials.readOauthClientColumns(this, probe); }
+  setOauthClientTokenTtl(clientId: string, ttlSeconds: number) { return accessCredentials.setOauthClientTokenTtl(this, clientId, ttlSeconds); }
+  insertOauthClientGrant(row: OauthClientGrantInsert) { return accessCredentials.insertOauthClientGrant(this, row); }
+  readTokenLifetimeClampedClients() { return accessCredentials.readTokenLifetimeClampedClients(this); }
   readScopeSourceConfigs(ids: readonly string[], lock?: ScopeSourceLock) { return this.ownRawRead(raw => accessCredentials.readScopeSourceConfigs(raw, ids, lock)); }
+  readOauthClientForUpdate(clientId: string) { return clientGrants.readOauthClientForUpdate(this, clientId); }
+  readLiveOauthClients() { return clientGrants.readLiveOauthClients(this); }
+  listAccessTokenRows() { return clientGrants.listAccessTokenRows(this); }
+  lockOauthClientName(lockKey: string) { return clientGrants.lockOauthClientName(this, lockKey); }
+  readLiveAccessTokenRows() { return clientGrants.readLiveAccessTokenRows(this); }
+  oauthClientHoldsAuthorization(clientId: string) { return clientGrants.oauthClientHoldsAuthorization(this, clientId); }
+  readSourceArchivedForShare(id: string) { return clientGrants.readSourceArchivedForShare(this, id); }
+  readSourceAttestState(id: string) { return clientGrants.readSourceAttestState(this, id); }
+  replaceSourceConfig(id: string, config: Record<string, unknown>) { return clientGrants.replaceSourceConfig(this, id, config); }
+  persistOauthClientGrant(grant: OauthClientGrantPersist) { return clientGrants.persistOauthClientGrant(this, grant); }
+  readLatestCatalogProvenanceAudit(clientId: string) { return clientGrants.readLatestCatalogProvenanceAudit(this, clientId); }
+  listOauthGrantAudit(clientId: string) { return clientGrants.listOauthGrantAudit(this, clientId); }
+  deleteOauthTokenByHash(hash: string, clientId: string) { return oauthRevocation.deleteOauthTokenByHash(this, hash, clientId); }
+  softDeleteOauthClient(clientId: string) { return oauthRevocation.softDeleteOauthClient(this, clientId); }
+  deleteOauthClientTokens(clientId: string) { return oauthRevocation.deleteOauthClientTokens(this, clientId); }
+  deleteOauthClientCodes(clientId: string) { return oauthRevocation.deleteOauthClientCodes(this, clientId); }
+  deleteOauthClientRow(clientId: string) { return oauthRevocation.deleteOauthClientRow(this, clientId); }
+  setOauthClientRevision(clientId: string, revision: number, revoke: boolean) { return oauthRevocation.setOauthClientRevision(this, clientId, revision, revoke); }
+  setOauthClientReadSharedRevision(clientId: string, revision: number | null) { return oauthRevocation.setOauthClientReadSharedRevision(this, clientId, revision); }
+  readSharedSourceRows() { return readSharedSources.readSharedSourceRows(this); }
+  insertOauthGrantAudit(row: OauthGrantAuditInsert) { return oauthRevocation.insertOauthGrantAudit(this, row); }
+  readOauthAccessTokenRows(hash: string, rung: OauthTokenRung) { return accessCredentials.readOauthAccessTokenRows(this, hash, rung); }
+  lockActiveAccessTokens(target: ActiveTokenTarget) { return accessCredentials.lockActiveAccessTokens(this, target); }
+  writeAccessTokenGrant(id: string, write: AccessTokenGrantWrite) { return accessCredentials.writeAccessTokenGrant(this, id, write); }
+  setAccessTokenReadSharedRevision(id: string, revision: number | null) { return accessCredentials.setAccessTokenReadSharedRevision(this, id, revision); }
+  writeAccessTokenPrivateGrant(id: string, axis: AccessTokenPrivateAxis, value: string) { return accessCredentials.writeAccessTokenPrivateGrant(this, id, axis, value); }
+  lockLegacyAccessTokens() { return accessCredentials.lockLegacyAccessTokens(this); }
+  readActiveAccessTokenByHash(hash: string, caller: TokenByHashCaller) { return accessCredentials.readActiveAccessTokenByHash(this, hash, caller); }
+  touchAccessTokenLastUsed(id: string, unified: boolean) { return accessCredentials.touchAccessTokenLastUsed(this, id, unified); }
+  deleteExpiredOauthCredentials(nowEpochSeconds: number) { return accessCredentials.deleteExpiredOauthCredentials(this, nowEpochSeconds); }
+  expireAllOauthCredentials() { return accessCredentials.expireAllOauthCredentials(this); }
+  countOauthAccessTokens(from: number, to: number | null) { return accessCredentials.countOauthAccessTokens(this, from, to); }
+  convertLegacyAccessTokenGrant(id: string, columns: LegacyTokenGrantColumns) { return accessCredentials.convertLegacyAccessTokenGrant(this, id, columns); }
+  insertOauthToken(row: OauthTokenInsert) { return accessCredentials.insertOauthToken(this, row); }
+  insertOauthCode(row: OauthCodeInsert) { return accessCredentials.insertOauthCode(this, row); }
+  readOauthCodeForUpdate(codeHash: string, clientId: string) { return accessCredentials.readOauthCodeForUpdate(this, codeHash, clientId); }
+  deleteOauthCode(codeHash: string, clientId: string) { return accessCredentials.deleteOauthCode(this, codeHash, clientId); }
+  readOauthRefreshTokenForUpdate(tokenHash: string, clientId: string) { return accessCredentials.readOauthRefreshTokenForUpdate(this, tokenHash, clientId); }
+  deleteOauthRefreshToken(tokenHash: string, clientId: string) { return accessCredentials.deleteOauthRefreshToken(this, tokenHash, clientId); }
+  readOauthCodeChallenge(codeHash: string, clientId: string, nowEpochSeconds: number) { return accessCredentials.readOauthCodeChallenge(this, codeHash, clientId, nowEpochSeconds); }
+  issueOauthTokens(rows: readonly OauthTokenInsert[]) { return accessCredentials.issueOauthTokens(this, rows); }
+  listAudienceAccessMembers(): Promise<string[]> { return accessControlImpl.listAudienceAccessMembers(this); }
+  readAccessGroups(id: string | null): Promise<AccessGroupRow[]> { return accessControlImpl.readAccessGroups(this, id); }
+  listPagesNamingReader(principal: string, opts?: { live?: boolean }): Promise<PageNamingReaderRow[]> { return accessControlImpl.listPagesNamingReader(this, principal, opts); }
+  // Entity and mention reads the CLI made through executeRaw (engine-sql/entity-reads.ts).
+  readMentionLastPass(sourceId?: string | null) { return this.preparationRead(exec => entityReadsImpl.readMentionLastPass(unscopedExecutor(exec, 'entities: mention pass time ran unscoped through executeRaw'), sourceId)); }
+  readMentionIndexStatus(sourceIds: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.readMentionIndexStatus(unscopedExecutor(exec, 'entities: mention-index status ran unscoped through executeRaw'), sourceIds)); }
+  countLivePagesInSource(sourceId: string, opts?: entityReadsImpl.CoverageCountOpts) { return this.preparationRead(exec => entityReadsImpl.countLivePagesInSource(unscopedExecutor(exec, 'entities: live-page count ran unscoped through executeRaw'), sourceId, opts)); }
+  countMentionDueSince(sourceId: string, since: string, mentionVersion: number, opts?: entityReadsImpl.CoverageCountOpts) { return this.preparationRead(exec => entityReadsImpl.countMentionDueSince(unscopedExecutor(exec, 'entities: mention due-since count ran unscoped through executeRaw'), sourceId, since, mentionVersion, opts)); }
+  recountMentionIndexStatus(sourceId: string, recount: entityReadsImpl.MentionIndexRecount) { return entityReadsImpl.recountMentionIndexStatus(this.autocommitSql, sourceId, recount); }
+  readSegmentedPageSealed(sourceId: string, slug: string) { return segmentDeriveStoreImpl.readSegmentedPageSealed(this, sourceId, slug); }
   storeSegmentDerivationsIfLive(pageId: number, generation: number, rows: readonly segmentDeriveStoreImpl.SegmentDerivationStoreRow[]) { return segmentDeriveStoreImpl.storeSegmentDerivationsIfLive(this, pageId, generation, rows); }
+  listMentionSourceIds() { return mentionPassImpl.listMentionSourceIds(this); }
+  writeMentionIndexStatus(sourceId: string, patch: mentionPassImpl.MentionStatusPatch) { return mentionPassImpl.writeMentionIndexStatus(this, sourceId, patch); }
+  lockMentionSources(sourceIds: readonly string[], shared: boolean) { return mentionPassImpl.lockMentionSources(this, sourceIds, shared); }
+  listMentionLinkOrigins(sourceId: string) { return mentionPassImpl.listMentionLinkOrigins(this, sourceId); }
+  deleteSourceMentionLinks(sourceId: string, origins: readonly string[] | null) { return mentionPassImpl.deleteSourceMentionLinks(this, sourceId, origins); }
+  clearMentionSourceIndex(sourceId: string) { return mentionPassImpl.clearMentionSourceIndex(this, sourceId); }
+  listStaleDerivedAliasSlugs(sourceId: string, types: readonly string[]) { return mentionPassImpl.listStaleDerivedAliasSlugs(this, sourceId, types); }
+  deleteDerivedAliasesForSlugs(sourceId: string, slugs: readonly string[]) { return mentionPassImpl.deleteDerivedAliasesForSlugs(this, sourceId, slugs); }
+  listAliasDuePages(sourceId: string, types: readonly string[], after: number, version: number, limit: number) { return mentionPassImpl.listAliasDuePages(this, sourceId, types, after, version, limit); }
+  listDerivedAliasRows(sourceId: string, slugs: readonly string[]) { return mentionPassImpl.listDerivedAliasRows(this, sourceId, slugs); }
+  readMentionPageRevisions(ids: readonly number[], opts: { forShare: boolean }) { return mentionPassImpl.readMentionPageRevisions(this, ids, opts); }
+  insertDerivedAliasRows(sourceId: string, rows: readonly mentionPassImpl.DerivedAliasInsertRow[]) { return mentionPassImpl.insertDerivedAliasRows(this, sourceId, rows); }
+  upsertPageAliasState(sourceId: string, pages: ReadonlyArray<{ id: number; revision: string }>, version: number) { return mentionPassImpl.upsertPageAliasState(this, sourceId, pages, version); }
+  listMentionCandidatePages(sourceIds: readonly string[], after: number, limit: number, patterns: readonly string[] | null) { return mentionPassImpl.listMentionCandidatePages(this, sourceIds, after, limit, patterns); }
+  listGazetteerEntryKeys(sourceId: string) { return mentionPassImpl.listGazetteerEntryKeys(this, sourceId); }
+  listMentionLinkersOfTargets(sourceId: string, slugs: readonly string[]) { return mentionPassImpl.listMentionLinkersOfTargets(this, sourceId, slugs); }
+  lockMentionEntries(sourceId: string) { return mentionPassImpl.lockMentionEntries(this, sourceId); }
+  applyGazetteerEntryChanges(sourceId: string, removed: readonly mentionPassImpl.GazetteerEntryKeyRow[], added: readonly mentionPassImpl.GazetteerEntryKeyRow[]) { return mentionPassImpl.applyGazetteerEntryChanges(this, sourceId, removed, added); }
+  resetMentionRevisions(by: mentionPassImpl.MentionResetBy) { return mentionPassImpl.resetMentionRevisions(this, by); }
+  readMentionGenerations(sourceIds: readonly string[], lock: boolean) { return mentionPassImpl.readMentionGenerations(this, sourceIds, lock); }
+  listMentionDuePages(sourceId: string, version: number, after: number, limit: number) { return mentionPassImpl.listMentionDuePages(this, sourceId, version, after, limit); }
+  listPageOutLinks(ids: readonly number[]) { return mentionPassImpl.listPageOutLinks(this, ids); }
+  deleteLinksById(ids: readonly number[]) { return mentionPassImpl.deleteLinksById(this, ids); }
+  upsertPageMentionState(sourceId: string, pages: ReadonlyArray<{ id: number; revision: string }>, version: number, generation: string) { return mentionPassImpl.upsertPageMentionState(this, sourceId, pages, version, generation); }
+  readMentionStatusStates(sourceIds: readonly string[]) { return mentionPassImpl.readMentionStatusStates(this, sourceIds); }
+  readMentionPolicyFingerprints(sourceIds: readonly string[]) { return mentionPassImpl.readMentionPolicyFingerprints(this, sourceIds); }
+  resetSourceMentionIndexRevisions(sourceId: string) { return mentionPassImpl.resetSourceMentionIndexRevisions(this, sourceId); }
+  listLivePageSourceIds() { return mentionReadsImpl.listLivePageSourceIds(this); }
+  listGazetteerPages(types: readonly string[], handleKeys: readonly [string, string, string, string]) { return mentionReadsImpl.listGazetteerPages(this, types, handleKeys); }
+  listGazetteerAliases(types: readonly string[]) { return mentionReadsImpl.listGazetteerAliases(this, types); }
+  readPageStampTimes(slugs: readonly string[], sourceIds: readonly string[]) { return mentionReadsImpl.readPageStampTimes(this, slugs, sourceIds); }
+  readPageRevisionForShare(sourceId: string, slug: string) { return mentionReadsImpl.readPageRevisionForShare(this, sourceId, slug); }
+  readExplainPage(sourceId: string, slug: string) { return mentionReadsImpl.readExplainPage(this, sourceId, slug); }
+  readExplainScanPage(sourceId: string, slug: string, version: number) { return mentionReadsImpl.readExplainScanPage(this, sourceId, slug, version); }
+  countMentionLinksTo(pageId: number, sourceId: string, targets: readonly string[]) { return mentionReadsImpl.countMentionLinksTo(this, pageId, sourceId, targets); }
+  readPageNameText(sourceId: string, slug: string) { return mentionReadsImpl.readPageNameText(this, sourceId, slug); }
+  listFrontmatterAliasNorms(sourceId: string, slug: string) { return mentionReadsImpl.listFrontmatterAliasNorms(this, sourceId, slug); }
+  listRejectedDeclarationPages(sourceId: string, types: readonly string[], pattern: string) { return mentionReadsImpl.listRejectedDeclarationPages(this, sourceId, types, pattern); }
+  countPagesDueForMentions(q: entityReadsImpl.MentionDueQuery) { return this.preparationRead(exec => entityReadsImpl.countPagesDueForMentions(unscopedExecutor(exec, 'entities: mention-due count ran unscoped through executeRaw'), q)); }
+  countPagesDueForMentionsAt(q: entityReadsImpl.MentionDueQuery) { return this.preparationRead(exec => entityReadsImpl.countPagesDueForMentionsAt(unscopedExecutor(exec, 'entities: mention-due count ran unscoped through executeRaw'), q)); }
+  readIdentitySiblingCandidates(sourceId: string, q: entityReadsImpl.SiblingCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.readIdentitySiblingCandidates(unscopedExecutor(exec, 'entities: sibling candidates ran unscoped through executeRaw'), sourceId, q)); }
+  readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.readSiblingGroupRows(unscopedExecutor(exec, 'entities: sibling group rows ran unscoped through executeRaw'), sourceId, slugs, opts)); }
+  findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }) { return this.preparationRead(exec => entityReadsImpl.findExactSlug(unscopedExecutor(exec, 'entities: exact slug ran unscoped through executeRaw'), sourceId, slugs, opts)); }
+  readLiveSlugs(sourceId: string, slugs: readonly string[], opts?: { limit?: 2 }) { return this.preparationRead(exec => entityReadsImpl.readLiveSlugs(unscopedExecutor(exec, 'entities: live slug read ran unscoped through executeRaw'), sourceId, slugs, opts)); }
+  readLivePageTypes(sourceId: string, slugs: readonly string[], privacy: entityReadsImpl.ResolverPrivacy) { return this.preparationRead(exec => entityReadsImpl.readLivePageTypes(unscopedExecutor(exec, 'entities: live page type read ran unscoped through executeRaw'), sourceId, slugs, privacy)); }
+  readTrigramCandidates(sourceId: string, q: entityReadsImpl.TrigramCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.readTrigramCandidates(unscopedExecutor(exec, 'entities: trigram candidate read ran unscoped through executeRaw'), sourceId, q)); }
+  readPrefixCandidates(sourceId: string, q: entityReadsImpl.PrefixCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.readPrefixCandidates(unscopedExecutor(exec, 'entities: prefix candidate read ran unscoped through executeRaw'), sourceId, q)); }
+  readPrefixDirs(sourceId: string, patterns: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.readPrefixDirs(unscopedExecutor(exec, 'entities: prefix directory read ran unscoped through executeRaw'), sourceId, patterns)); }
+  readPrefixTitleMatches(sourceId: string, patterns: readonly string[], title: string) { return this.preparationRead(exec => entityReadsImpl.readPrefixTitleMatches(unscopedExecutor(exec, 'entities: prefix title read ran unscoped through executeRaw'), sourceId, patterns, title)); }
+  readNamedEntitySlugs(sourceId: string, slugs: readonly string[], privacy: entityReadsImpl.ResolverPrivacy) { return this.preparationRead(exec => entityReadsImpl.readNamedEntitySlugs(unscopedExecutor(exec, 'entities: named entity read ran unscoped through executeRaw'), sourceId, slugs, privacy)); }
+  findFuzzyEntityCandidates(sourceId: string, title: string, fragment: string) { return this.preparationRead(exec => entityReadsImpl.findFuzzyEntityCandidates(unscopedExecutor(exec, 'entities: fuzzy lookup ran unscoped through executeRaw'), sourceId, title, fragment)); }
+  findExactBasenameCandidates(sourceId: string, slugs: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.findExactBasenameCandidates(unscopedExecutor(exec, 'entities: exact basename ran unscoped through executeRaw'), sourceId, slugs)); }
+  readRetirementHop(sourceId: string, slug: string, privacy: entityReadsImpl.RetirementPrivacy) { return this.preparationRead(exec => entityReadsImpl.readRetirementHop(unscopedExecutor(exec, 'entities: retirement hop ran unscoped through executeRaw'), sourceId, slug, privacy)); }
+  readEntityCardRows(sourceId: string, match: entityReadsImpl.EntityCardMatch, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.readEntityCardRows(unscopedExecutor(exec, 'entities: entity card candidates ran unscoped through executeRaw'), sourceId, match, opts)); }
+  listUnretiredPagesBySlugPattern(sourceId: string, patterns: readonly string[], limit: number) { return this.preparationRead(exec => entityReadsImpl.listUnretiredPagesBySlugPattern(unscopedExecutor(exec, 'entities: slug pattern pages ran unscoped through executeRaw'), sourceId, patterns, limit)); }
+  listNameVariantCandidates(sourceId: string, q: entityReadsImpl.NameVariantCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.listNameVariantCandidates(unscopedExecutor(exec, 'entities: name variant candidates ran unscoped through executeRaw'), sourceId, q)); }
+  listVisibleNameVariantCandidates(sourceId: string, q: entityReadsImpl.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.listVisibleNameVariantCandidates(unscopedExecutor(exec, 'entities: visible name variant candidates ran unscoped through executeRaw'), sourceId, q, opts)); }
+  readVisibleVariantPages(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.readVisibleVariantPages(unscopedExecutor(exec, 'entities: visible variant pages ran unscoped through executeRaw'), sourceId, slugs, opts)); }
+  listNameVariantCardCandidates(sourceId: string, q: entityReadsImpl.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.listNameVariantCardCandidates(unscopedExecutor(exec, 'entities: name variant card candidates ran unscoped through executeRaw'), sourceId, q, opts)); }
+  countDistinctInboundLinkers(sourceIds: readonly string[], slugs: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.countDistinctInboundLinkers(unscopedExecutor(exec, 'entities: inbound linkers ran unscoped through executeRaw'), sourceIds, slugs)); }
+  readExtractionLagCounts(q: entityReadsImpl.ExtractionLagQuery) { return entityReadsImpl.readExtractionLagCounts(this, q); }
+  readEntityAnchoredPages(sourceId: string, entitySlug: string) { return entityReadsImpl.readEntityAnchoredPages(this, sourceId, entitySlug); }
+  readPageTitlesById(ids: readonly number[]) { return entityReadsImpl.readPageTitlesById(this, ids); }
+  readImageSealProbe(sourceId: string, slug: string) { return this.ownRawRead(exec => entityReadsImpl.readImageSealProbe(exec, sourceId, slug)); }
+  readPageChunkerVersion(pageId: number) { return this.ownRawRead(exec => entityReadsImpl.readPageChunkerVersion(exec, pageId)); }
+  readPrefixAnchoredPages(sourceId: string, prefix: string) { return this.ownRawRead(exec => entityReadsImpl.readPrefixAnchoredPages(exec, sourceId, prefix)); }
+  readPrivateOnlySlugs(slugs: readonly string[], scope?: pageVisibilityImpl.PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }) { return this.ownRawRead(exec => pageVisibilityImpl.readPrivateOnlySlugs(exec, slugs, scope, opts)); }
+  readTextMentionPages(sourceIds: readonly string[], slugs: readonly string[]) { return entityReadsImpl.readTextMentionPages(this, sourceIds, slugs); }
+  listSourcePathRows() { return sourcesImpl.listSourcePathRows(unscopedExecutor(this.engineSql, 'sources: sources add read it unscoped through executeRaw')); }
+  readPlainSyncSource(sourceId: string) { return sourcesImpl.readPlainSyncSource(unscopedExecutor(this.engineSql, 'sources: plain-directory sync read it unscoped through executeRaw'), sourceId); }
   readOwnerOnlySourcesPresent() { return this.preparationRead(exec => sourcesImpl.readOwnerOnlySourcesPresent(unscopedExecutor(refuseAborted(exec), 'sources: the owner-only check read it unscoped through executeRaw'), ownerOnlyLineageReadable(this))); }
   readOwnerOnlySourceConfig(sourceId: string) { return this.preparationRead(exec => sourcesImpl.readOwnerOnlySourceConfig(unscopedExecutor(refuseAborted(exec), 'sources: the owner-only check read it unscoped through executeRaw'), sourceId)); }
-  lockSourceRow(sourceId: string) { return sourcesImpl.lockSourceRow(refuseAborted(this.autocommitSql), sourceId); }
+  listStaleSyncSourceIds() { return sourcesImpl.listStaleSyncSourceIds(unscopedExecutor(this.engineSql, 'sources: the advisor read it unscoped through executeRaw')); }
+  listSourceIds() { return this.engineSqlRead(exec => sourcesImpl.listSourceIds(unscopedExecutor(exec, 'sources: get_backlinks read it unscoped through executeRaw'))); }
+  readSoleSourceId() { return this.engineSqlRead(exec => sourcesImpl.readSoleSourceId(unscopedExecutor(exec, 'sources: the corpus source check read it unscoped through executeRaw'))); }
+  readFirstSourceId() { return this.engineSqlRead(exec => sourcesImpl.readFirstSourceId(unscopedExecutor(exec, 'sources: doctor origin_twins read it unscoped through executeRaw'))); }
+  lockAllSourceRows(mode: 'update' | 'share') { return sourcesImpl.lockAllSourceRows(this.autocommitSql, mode); }
+  readLiveSlugAliases(sourceId: string, targets: readonly string[]) { return this.engineSqlRead(exec => linkSlugReadsImpl.readLiveSlugAliases(unscopedExecutor(exec, 'link preparation: the live alias targets read unscoped through executeRaw'), sourceId, targets)); }
+  readSourceSlugProbe(sourceId: string, afterId: number) { return this.engineSqlRead(exec => linkSlugReadsImpl.readSourceSlugProbe(unscopedExecutor(exec, 'link preparation: the source slug fingerprint read unscoped through executeRaw'), sourceId, afterId)); }
+  readStoredSlugSpellings(key: string, scope: slugSpellingsImpl.StoredSpellingScope, after: string, keys?: readonly string[] | null) { return this.engineSqlRead(exec => slugSpellingsImpl.readStoredSlugSpellings(unscopedExecutor(exec, 'slug params: the stored-spelling scan read unscoped through executeRaw'), key, scope, after, keys)); }
+  readRowSecurityTables(tables: readonly string[]) { return this.engineSqlRead(exec => slugSpellingRepairImpl.readRowSecurityTables(unscopedExecutor(exec, 'slug spelling: the row-security table read unscoped through executeRaw'), tables)); }
+  listSlugSpellingCandidates(afterId: number) { return this.engineSqlRead(exec => slugSpellingRepairImpl.listSlugSpellingCandidates(unscopedExecutor(exec, 'slug spelling: the candidate page scan unscoped through executeRaw'), afterId)); }
+  readServerEncoding() { return this.engineSqlRead(exec => slugSpellingRepairImpl.readServerEncoding(unscopedExecutor(exec, 'slug spelling: the server encoding read unscoped through executeRaw'))); }
+  readRowSecurityBrainTables() { return this.engineSqlRead(exec => slugSpellingRepairImpl.readRowSecurityBrainTables(unscopedExecutor(exec, 'slug spelling: the row-security brain table read unscoped through executeRaw'))); }
+  readSlugRepairSource(sourceId: string) { return this.engineSqlRead(exec => slugSpellingRepairImpl.readSlugRepairSource(unscopedExecutor(exec, 'slug spelling: the source row read unscoped through executeRaw'), sourceId)); }
+  listSourceSlugSpellingCandidates(sourceId: string, afterId: number) { return this.engineSqlRead(exec => slugSpellingRepairImpl.listSourceSlugSpellingCandidates(unscopedExecutor(exec, 'slug spelling: the source candidate scan unscoped through executeRaw'), sourceId, afterId)); }
+  readSpellingKeyPages(sourceId: string, keys: readonly string[] | null, scanKey: string, excludeId: number) { return this.engineSqlRead(exec => slugSpellingRepairImpl.readSpellingKeyPages(unscopedExecutor(exec, 'slug spelling: the same-printed-name read unscoped through executeRaw'), sourceId, keys, scanKey, excludeId)); }
+  readPageSlugInSource(pageId: number, sourceId: string) { return this.engineSqlRead(exec => slugSpellingRepairImpl.readPageSlugInSource(unscopedExecutor(exec, 'slug spelling: the page slug re-check unscoped through executeRaw'), pageId, sourceId)); }
+  readSlugRepairPage(pageId: number, sourceId: string) { return this.engineSqlRead(exec => slugSpellingRepairImpl.readSlugRepairPage(unscopedExecutor(exec, 'slug spelling: the page re-read unscoped through executeRaw'), pageId, sourceId)); }
+  lockSourceRow(sourceId: string) { return sourcesImpl.lockSourceRow(this.autocommitSql, sourceId); }
+  lockSourceForUpdate(sourceId: string) { return sourcesImpl.lockSourceForUpdate(this.autocommitSql, sourceId); }
+  isSourceClaimed(sourceId: string) { return sourcesImpl.isSourceClaimed(unscopedExecutor(this.engineSql, 'sources: sync-authority read the claim unscoped through executeRaw'), sourceId); }
+  readSourceChunkerVersion(sourceId: string) { return sourcesImpl.readSourceChunkerVersion(unscopedExecutor(this.engineSql, 'sources: sync preflight read it unscoped through executeRaw'), sourceId); }
+  setSourceChunkerVersion(sourceId: string, version: string) { return sourcesImpl.setSourceChunkerVersion(this.autocommitSql, sourceId, version); }
+  advanceSyncCheckpoint(input: sourcesImpl.SyncCheckpointAdvance) { return sourcesImpl.advanceSyncCheckpoint(this.autocommitSql, input); }
+  renameSource(sourceId: string, name: string) { return sourcesImpl.renameSource(this.autocommitSql, sourceId, name); }
+  readFederationExposedPages(sourceId: string, hidePrivate: boolean) { return federationExposureImpl.readFederationExposedPages(unscopedExecutor(this.engineSql, 'federation warning: the exposed pages read unscoped through executeRaw'), sourceId, hidePrivate); }
+  countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }) { return sourcesImpl.countSourcePages(unscopedExecutor(this.engineSql, 'sources: source commands counted pages unscoped through executeRaw'), sourceId, opts); }
+  readSourcesNotReadable(readable: readonly string[], opts: sourcesImpl.SourcesNotReadableOpts) { return sourcesImpl.readSourcesNotReadable(unscopedExecutor(this.engineSql, 'sources: unscoped remote reads checked other sources through executeRaw'), readable, opts); }
+  insertSource(row: sourcesImpl.SourceInsert) { return sourcesImpl.insertSource(this.autocommitSql, row); }
+  deleteSourceRecord(sourceId: string, opts?: { expiredArchiveOnly?: boolean }) { return sourcesImpl.deleteSourceRecord(this.autocommitSql, sourceId, opts); }
+  readSourceDeleteImpact(sourceId: string) { return sourcesImpl.readSourceDeleteImpact(unscopedExecutor(this.engineSql, 'sources: the source delete preview counted rows unscoped through executeRaw'), sourceId); }
+  readPageSizeRows(sourceId: string, maxBytes: number, slugs: readonly string[] | null) { return sourcesImpl.readPageSizeRows(unscopedExecutor(this.engineSql, 'sources: the sync size-state read ran it unscoped through executeRaw'), sourceId, maxBytes, slugs); }
+  holdPageEmbedding(pageId: number, reason: string) { return sourcesImpl.holdPageEmbedding(this.autocommitSql, pageId, reason); }
+  readReasonPurgeTombstones(sourceId: string, pair?: sourcesImpl.ReasonPurgeTombstone) { return sourcesImpl.readReasonPurgeTombstones(unscopedExecutor(this.engineSql, 'sources: the purged change-reason reads ran it unscoped through executeRaw'), sourceId, pair); }
+  writeReasonPurgeTombstones(sourceId: string, pairs: readonly sourcesImpl.ReasonPurgeTombstone[]) { return sourcesImpl.writeReasonPurgeTombstones(this.autocommitSql, sourceId, pairs); }
+  insertReasonPurgeTombstones(sourceId: string, commits: string[], paths: string[]) { return this.writeReasonPurgeTombstones(sourceId, commits.map((commit_sha, i) => ({ commit_sha, path: paths[i]! }))); }
+  listSourcePathPages(sourceId: string) { return sourcesImpl.listSourcePathPages(unscopedExecutor(this.engineSql, 'sources: full sync read it unscoped through executeRaw'), sourceId); }
+  listQuarantinedSlugs(sourceId: string) { return sourcesImpl.listQuarantinedSlugs(unscopedExecutor(this.engineSql, 'sources: extraction read it unscoped through executeRaw'), sourceId); }
+  readRenameIdentityRows(sourceId: string, paths: readonly string[], slugs: readonly string[]) { return sourcesImpl.readRenameIdentityRows(unscopedExecutor(this.engineSql, 'sources: the rename identity check read it unscoped through executeRaw'), sourceId, paths, slugs); }
+  readLiveIdentityHolders(sourceId: string, ids: readonly string[], titles: readonly string[]) { return sourcesImpl.readLiveIdentityHolders(unscopedExecutor(this.engineSql, 'sources: the rename identity check read it unscoped through executeRaw'), sourceId, ids, titles); }
+  writeSourceSyncHeartbeat(sourceId: string) { return sourcesImpl.writeSourceSyncHeartbeat(this.autocommitSql, sourceId); }
+  writeSourceUpstreamObservation(sourceId: string, observed: sourcesImpl.SourceUpstreamObservation) { return sourcesImpl.writeSourceUpstreamObservation(this.autocommitSql, sourceId, observed); }
+  readPageIdentity(pageId: number) { return sourcesImpl.readPageIdentity(unscopedExecutor(this.engineSql, 'sources: the held-rename redecision read a page identity unscoped through executeRaw'), pageId); }
+  readSourceLastCommit(sourceId: string) { return sourcesImpl.readSourceLastCommit(unscopedExecutor(this.engineSql, 'sources: the resident notifier read the last commit unscoped through executeRaw'), sourceId); }
+  advanceSourcePurgeEpoch(sourceId: string) { return sourcesImpl.advanceSourcePurgeEpoch(this.autocommitSql, sourceId); }
+  advanceSourceCommit(sourceId: string, commit: string, newestContentAt?: string | null) { return sourcesImpl.advanceSourceCommit(this.autocommitSql, sourceId, commit, newestContentAt); }
+  async countRepoBoundSources(): Promise<number> {
+    return this.preparationRead(exec => sourcesImpl.countRepoBoundSources(unscopedExecutor(exec, 'sources: unscoped on master (the readiness sync probe read it through executeRaw)')));
+  }
+
+  async claimNotifierLease(l: notifierImpl.NotifierLeaseClaimInput): Promise<notifierImpl.NotifierLeaseClaim> {
+    return notifierImpl.claimNotifierLease(this.autocommitSql, l);
+  }
+
+  async readNotifierLease(hostId: string): Promise<notifierImpl.NotifierLeaseHolder | null> {
+    return notifierImpl.readNotifierLease(this.autocommitSql, hostId);
+  }
+
+  async holdsNotifierLease(hostId: string, ownerId: string, fence: number): Promise<boolean> {
+    return notifierImpl.holdsNotifierLease(this.autocommitSql, hostId, ownerId, fence);
+  }
+
+  async releaseNotifierLease(hostId: string, ownerId: string): Promise<void> {
+    return notifierImpl.releaseNotifierLease(this.autocommitSql, hostId, ownerId);
+  }
+
+  async listNotifierHostSourceRows(): Promise<notifierImpl.NotifierHostSourceRow[]> {
+    return this.preparationRead(exec => notifierImpl.listNotifierHostSourceRows(unscopedExecutor(exec, 'notifier: unscoped on master (the resident read its host sources through executeRaw)')));
+  }
+
+  async readNotifierSources(sourceIds: string[] | null): Promise<notifierImpl.NotifierSourceRow[]> {
+    return notifierImpl.readNotifierSources(this.autocommitSql, sourceIds);
+  }
+
+  async writeNotifierState(sourceId: string, patch: notifierImpl.StatePatch): Promise<void> {
+    return notifierImpl.writeNotifierState(this.autocommitSql, sourceId, patch);
+  }
+
+  async writeNotifierCoverage(sourceId: string, coverage: notifierImpl.Coverage): Promise<void> {
+    return notifierImpl.writeNotifierCoverage(this.autocommitSql, sourceId, coverage);
+  }
+
+  async recordNotifierSyncerHost(sourceId: string, hostId: string): Promise<void> {
+    return notifierImpl.recordNotifierSyncerHost(this.autocommitSql, sourceId, hostId);
+  }
 
   async readNotifierStatusRows(sourceIds: string[] | null): Promise<notifierImpl.NotifierStatusRow[]> {
     return this.preparationRead(exec => notifierImpl.readNotifierStatusRows(unscopedExecutor(exec, 'notifier: unscoped on master (the freshness notice read its status rows through executeRaw)'), sourceIds));
   }
 
   async hasNotifierCoverage(): Promise<boolean> {
     return whenNotAborted(() => this.preparationRead(exec => notifierImpl.hasNotifierCoverage(exec)));
   }
 
+  async upsertWantedMarker(marker: notifierImpl.WantedMarkerInput): Promise<notifierImpl.WantedMarker | null> {
+    return notifierImpl.upsertWantedMarker(this.autocommitSql, marker);
+  }
+
+  async attachWantedMarkerJob(sourceId: string, intent: notifierImpl.MarkerIntent, generation: number, jobId: number | null): Promise<void> {
+    return notifierImpl.attachWantedMarkerJob(this.autocommitSql, sourceId, intent, generation, jobId);
+  }
+
+  async readWantedMarkers(sourceIds: string[] | null): Promise<notifierImpl.WantedMarker[]> {
+    return notifierImpl.readWantedMarkers(this.autocommitSql, sourceIds);
+  }
+
+  async readDueWantedMarkers(sourceIds: string[] | null): Promise<notifierImpl.WantedMarker[]> {
+    return notifierImpl.readDueWantedMarkers(this.autocommitSql, sourceIds);
+  }
+
+  async pruneSatisfiedWantedMarkers(sourceIds: string[]): Promise<void> {
+    return notifierImpl.pruneSatisfiedWantedMarkers(this.autocommitSql, sourceIds);
+  }
+
+  async clearWantedMarker(sourceId: string, intent: notifierImpl.MarkerIntent, generation: number): Promise<boolean> {
+    return notifierImpl.clearWantedMarker(this.autocommitSql, sourceId, intent, generation);
+  }
+
+  async settleFreshnessMarker(sourceId: string, generation: number, checkoutHead: string | null): Promise<void> {
+    return notifierImpl.settleFreshnessMarker(this.autocommitSql, sourceId, generation, checkoutHead);
+  }
+
+  async listSourceWantedMarkers(sourceId: string): Promise<notifierImpl.PendingWantedMarker[]> {
+    return notifierImpl.listSourceWantedMarkers(this.autocommitSql, sourceId);
+  }
+  async readFirstDue(sourceIds: string[]): Promise<notifierImpl.FirstDueRow[]> { return notifierImpl.readFirstDue(this.autocommitSql, sourceIds); }
+
+  async readSourceSyncShape(sourceId: string): Promise<notifierImpl.SourceSyncShapeRow | null> {
+    return notifierImpl.readSourceSyncShape(this.autocommitSql, sourceId);
+  }
+
+  readDrainHolderProgress(sourceId: string, since: string) { return persistenceJournalImpl.readDrainHolderProgress(unscopedExecutor(this.engineSql, 'drain lease: the lease reading read the holder progress unscoped through executeRaw'), sourceId, since); }
+  async readNotifierFirstDue(sourceIds: string[]): Promise<notifierImpl.NotifierFirstDueRow[]> {
+    return notifierImpl.readNotifierFirstDue(this.autocommitSql, sourceIds);
+  }
+
   async listSourceLocalPaths(): Promise<string[]> {
     return this.preparationRead(exec => sourcesImpl.listSourceLocalPaths(unscopedExecutor(exec, 'sources: unscoped on master (the filesystem lock read it through executeRaw)')));
   }
   // Each fallback shape is its own bounded read: under a read deadline a shared transaction would stay failed after the first missing-column error (25P02).
   listSourceRecords() { return cliReadsImpl.listSourceRecords(this, run => this.ownRawRead(run)); }
   listActiveSourceConfigs() { return this.ownRawRead(exec => sourcesImpl.listActiveSourceConfigs(exec)); }
+  markSourceSynced(sourceId: string, opts?: sourcesImpl.SourceSyncStampOptions) { return sourcesImpl.markSourceSynced(this.autocommitSql, sourceId, opts); } // autocommitSql: keeps executeRaw's read-only-default retry (#7183)
   readSourceIncarnation(sourceId: string) { return this.ownRawRead(exec => cliReadsImpl.readSourceIncarnation(exec, sourceId)); }
   hasCompanyBrainReceipt(sourceId: string) { return this.ownRawRead(exec => cliReadsImpl.hasCompanyBrainReceipt(exec, sourceId)); }
   readGuestSourceRow(sourceId: string) { return this.ownRawRead(exec => cliReadsImpl.readGuestSourceRow(exec, sourceId)); }
 
   // The CLI import and extract reads that ran unscoped through executeRaw (engine-sql/cli-reads-import.ts), on the current connection.
-  private get cliReads() { return unscopedExecutor(refuseWrites(refuseAborted(this.engineSql)), 'cli reads: the import and extract paths ran these unscoped through executeRaw'); }
+  private get cliReads() { return unscopedExecutor(refuseWrites(this.engineSql), 'cli reads: the import and extract paths ran these unscoped through executeRaw'); }
+  readSyncDispatchRow(sourceId: string) { return syncDispatchImpl.readSyncDispatchRow(this, sourceId); }
+  readRetainedSources(sourceIds: readonly string[]) { return this.engineSqlRead(exec => cliReadsImpl.readRetainedSources(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'), sourceIds)); }
+  listLiveSlugSourceIds(slug: string) { return listReadsImpl.listLiveSlugSourceIds(this.executeRaw.bind(this), slug); }
+  resolveChainAnchorRows(slug: string, policy: PageReadPolicy) { return listReadsImpl.resolveChainAnchorRows(this.executeRaw.bind(this), slug, policy); }
+  probeTargetRows(slug: string, policy: PageReadPolicy, chunkManifest?: boolean) { return listReadsImpl.probeTargetRows(this.executeRaw.bind(this), slug, policy, chunkManifest); }
+  readCompanyBrainEvidenceRows(sourceId: string) { return listReadsImpl.readCompanyBrainEvidenceRows(this.executeRaw.bind(this), sourceId); }
+  listCardRows(query: listReadsImpl.CardListQuery) { return listReadsImpl.listCardRows(this.executeRaw.bind(this), query); }
+  readShelfPageRows(sourceId: string) { return listReadsImpl.readShelfPageRows(this.executeRaw.bind(this), sourceId); }
+  findCardRows(q: listReadsImpl.CardFindQuery) { return listReadsImpl.findCardRows(this.executeRaw.bind(this), q); }
+  readFirstLiveSlugAtPath(path: string) { return listReadsImpl.readFirstLiveSlugAtPath(this.executeRaw.bind(this), path); }
+  listPathTwinSlugs(sourceId: string, paths: readonly string[]) { return listReadsImpl.listPathTwinSlugs(this.executeRaw.bind(this), sourceId, paths); }
+  listLiveSlugOrigins(slugs: readonly string[], sourceId?: string) { return listReadsImpl.listLiveSlugOrigins(this.executeRaw.bind(this), slugs, sourceId); }
+  probeRetypeRows(query: listReadsImpl.RetypeProbeQuery) { return listReadsImpl.probeRetypeRows(this.executeRaw.bind(this), query); }
+  listAliasCandidatePages(type: string, sourceId: string, limit: number) { return listReadsImpl.listAliasCandidatePages(this.executeRaw.bind(this), type, sourceId, limit); }
+  listLinkCandidatePages(type: string, sourceId: string | undefined, limit: number) { return listReadsImpl.listLinkCandidatePages(this.executeRaw.bind(this), type, sourceId, limit); }
+  countLivePagesByType(scope: listReadsImpl.SourceIdScope) { return listReadsImpl.countLivePagesByType(this.executeRaw.bind(this), scope); }
+  listTypeOrphanRows(scope: listReadsImpl.SourceIdScope, undeclared: readonly string[], limit: number) { return listReadsImpl.listTypeOrphanRows(this.executeRaw.bind(this), scope, undeclared, limit); }
+  readStaleMentionScan(limit: number) { return listReadsImpl.readStaleMentionScan(this.executeRaw.bind(this), limit); }
+  readClockMillisText() { return listReadsImpl.readClockMillisText(this.executeRaw.bind(this)); }
+  listLiveSourceIncarnations(ids: readonly string[]) { return listReadsImpl.listLiveSourceIncarnations(this.executeRaw.bind(this), ids); }
+  readAttendanceWindow(sourceId: string, afterSlug: string, limit: number) { return listReadsImpl.readAttendanceWindow(this.executeRaw.bind(this), sourceId, afterSlug, limit); }
+  listEmailAliasPages(aliasNorm: string, sourceId: string) { return listReadsImpl.listEmailAliasPages(this.executeRaw.bind(this), aliasNorm, sourceId); }
+  readUploadSessionByRequest(principalKind: string, principalId: string, clientRequestId: string) { return listReadsImpl.readUploadSessionByRequest(this.executeRaw.bind(this), principalKind, principalId, clientRequestId); }
+  readSourceIncarnationArchived(sourceId: string) { return listReadsImpl.readSourceIncarnationArchived(this.executeRaw.bind(this), sourceId); }
+  listEnabledLabelledOnlyMemberIds() { return listReadsImpl.listEnabledLabelledOnlyMemberIds(this.executeRaw.bind(this)); }
+  readChatCensusRows(sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean) { return listReadsImpl.readChatCensusRows(this.executeRaw.bind(this), sourceIds, chatTypes, dmTypes, hidePrivate); }
+  readWhoCanReadRows(slug: string, sourceId: string | undefined, form: 'closed' | 'fn' | 'mode') { return listReadsImpl.readWhoCanReadRows(this.executeRaw.bind(this), slug, sourceId, form); }
+  readPageAccessAllowed(sourceId: string, slug: string, identity: readonly string[]) { return listReadsImpl.readPageAccessAllowed(this.executeRaw.bind(this), sourceId, slug, identity); }
+  readPageFolderRulesAllowed(sourceId: string, slug: string, satisfied: readonly string[]) { return listReadsImpl.readPageFolderRulesAllowed(this.executeRaw.bind(this), sourceId, slug, satisfied); }
+  countLineageClosingRules(ruleIds: readonly string[], sourceId: string) { return listReadsImpl.countLineageClosingRules(this.executeRaw.bind(this), ruleIds, sourceId); }
+  readOpCheckpointCompletedKeys(op: string, fingerprint: string) { return listReadsImpl.readOpCheckpointCompletedKeys(this.executeRaw.bind(this), op, fingerprint); }
+  readForecastPredictions(q: listReadsImpl.PredictionQuery) { return listReadsImpl.readForecastPredictions(this.executeRaw.bind(this), q); }
+  readPredictionLedgerEvents(sourceIds: readonly string[], slugs: readonly string[]) { return listReadsImpl.readPredictionLedgerEvents(this.executeRaw.bind(this), sourceIds, slugs); }
+  readTakeHorizonRows(takeIds: readonly number[] | null) { return listReadsImpl.readTakeHorizonRows(this.executeRaw.bind(this), takeIds); }
+  readLatestTakeGrades(takeIds: readonly number[]) { return listReadsImpl.readLatestTakeGrades(this.executeRaw.bind(this), takeIds); }
+  readBeliefCoverageEvents(sourceId: string) { return beliefLedgerImpl.readBeliefCoverageEvents(this, sourceId); }
+  hasGuestSourceRow(sourceId: string) { return this.preparationRead(exec => cliReadsImpl.hasGuestSourceRow(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'), sourceId)); }
+  upsertGuestSource(sourceId: string, writers: readonly string[], trustCeiling: string) { return collateGuestSourcesImpl.upsertGuestSource(this.executeRaw.bind(this), sourceId, writers, trustCeiling); }
+  listGuestNotes(slug: string, guestSource?: string) { return collateGuestSourcesImpl.listGuestNotes(this.executeRaw.bind(this), slug, guestSource); }
+  claimGuestNotePublication(sourceId: string, requestId: string) { return guestNotesImpl.claimGuestNotePublication(this.executeRaw.bind(this), sourceId, requestId); }
+  insertGuestMark(mark: guestNotesImpl.GuestMarkInsert) { return guestNotesImpl.insertGuestMark(this.executeRaw.bind(this), mark); }
+  readGuestMarks(pageIds: readonly number[]) { return guestNotesImpl.readGuestMarks(this.executeRaw.bind(this), pageIds); }
+  readGuestPromotionKept(guestPageId: number, targetSource: string, targetSlug: string) { return guestNotesImpl.readGuestPromotionKept(this.executeRaw.bind(this), guestPageId, targetSource, targetSlug); }
+  linkGuestPromotion(link: guestNotesImpl.GuestPromotionLink) { return guestNotesImpl.linkGuestPromotion(this.executeRaw.bind(this), link); }
+  readGuestDeleteCheck(sourceId: string, slug: string) { return guestNotesImpl.readGuestDeleteCheck(this.executeRaw.bind(this), sourceId, slug); }
+  readGuestRefPages(ids: readonly number[], keys: ReadonlyArray<{ source_id: string; slug: string }>, excludePrivate: boolean) { return guestNotesImpl.readGuestRefPages(this.executeRaw.bind(this), ids, keys, excludePrivate); }
   listGuestSourceIds(sourceIds: readonly string[]) { return this.preparationRead(exec => cliReadsImpl.listGuestSourceIds(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'), sourceIds)); }
+  hasGuestSource() { return cliReadsImpl.hasGuestSource(this.cliReads); }
   readPageTrustRows(lookup: PageTrustLookup) { return cliReadsImpl.readPageTrustRows(this.cliReads, lookup); }
   readRowTrustRows(lookup: RowTrustLookup) { return cliReadsImpl.readRowTrustRows(this.cliReads, lookup); }
+  readDatabaseClock() { return this.preparationRead(exec => cliReadsImpl.readDatabaseClock(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'))); }
   /** Page-write reads (engine-sql/write-misc.ts); a preparation read ends at its deadline, a locked read runs in the caller's transaction. */
-  private get writeMiscReads() { return refuseWrites(refuseAborted(unscopedExecutor(this.engineSql, 'write misc: page writes ran these unscoped through executeRaw'))); }
+  private get writeMiscReads() { return refuseWrites(unscopedExecutor(this.engineSql, 'write misc: page writes ran these unscoped through executeRaw')); }
   private writeMiscRead<T>(fn: (exec: ReturnType<typeof unscopedExecutor>) => Promise<T>) {
     return this.preparationRead(exec => fn(unscopedExecutor(exec, 'write misc: page writes ran these unscoped through executeRaw')));
   }
   readSourceState(sourceId: string, opts?: writeMiscImpl.SourceStateOptions) {
     return opts?.lock === 'share' ? writeMiscImpl.readSourceState(this.writeMiscReads, sourceId, opts) : this.writeMiscRead(exec => writeMiscImpl.readSourceState(exec, sourceId, opts));
   }
   readAdmissionSource(sourceId: string) { return this.writeMiscRead(exec => writeMiscImpl.readAdmissionSource(exec, sourceId)); }
   sharedSkillPackTablePresent() { return this.writeMiscRead(exec => writeMiscImpl.sharedSkillPackTablePresent(exec)); }
   listSharedSkillPackRoots(hostId: string) { return this.writeMiscRead(exec => writeMiscImpl.listSharedSkillPackRoots(exec, hostId)); }
+  hasSharedSkillPack(sourceId: string, incarnation: string) { return this.writeMiscRead(exec => writeMiscImpl.hasSharedSkillPack(exec, sourceId, incarnation)); }
+  isSharedSkillPackMember(sourceId: string, incarnation: string, paths: string[]) { return this.writeMiscRead(exec => writeMiscImpl.isSharedSkillPackMember(exec, sourceId, incarnation, paths)); }
+  readPageFileAliases(sourceId: string, slug: string) { return this.writeMiscRead(exec => writeMiscImpl.readPageFileAliases(exec, sourceId, slug)); }
+  readPageTombstoneSourcePath(sourceId: string, slug: string) { return this.writeMiscRead(exec => writeMiscImpl.readPageTombstoneSourcePath(exec, sourceId, slug)); }
   getWorktreeBinding(sourceId: string, hostId: string | null) { return this.writeMiscRead(exec => writeMiscImpl.getWorktreeBinding(exec, sourceId, hostId)); }
+  listHostTopologyRows(hostId: string) { return this.writeMiscRead(exec => writeMiscImpl.listHostTopologyRows(exec, hostId)); }
+  listHostRepositoryRoots(hostId: string) { return this.writeMiscRead(exec => writeMiscImpl.listHostRepositoryRoots(exec, hostId)); }
+  listPendingGitEffectPaths(hostId: string | null) { return this.writeMiscRead(exec => writeMiscImpl.listPendingGitEffectPaths(exec, hostId)); }
+  listWorktreeMembers(worktreeId: string) { return this.writeMiscRead(exec => writeMiscImpl.listWorktreeMembers(exec, worktreeId)); }
   worktreeClaimStore(): Promise<WorktreeClaimStore> { return worktreeClaimImpl.worktreeClaimStore(this); }
   readWriterAdminState(opts?: WriterAdminStateOptions): Promise<string> { return writerAdminImpl.readWriterAdminState(this, opts); }
   readWorktreeManifest(worktreeId: string): Promise<StoredWorktreeManifest | null> { return writerAdminImpl.readWorktreeManifest(this, worktreeId); }
+  readWriterDiagnosticRows(abandonedCutoff: string | null, excludedOrigins: readonly string[]) { return writerStatusImpl.readWriterDiagnosticRows(this, abandonedCutoff, excludedOrigins); }
+  readWriterStatusRows(hostId: string | null, sourceId: string | null) { return writerStatusImpl.readWriterStatusRows(this, hostId, sourceId); }
+  listOnboardingSources(sourceId: string | null) { return writerStatusImpl.listOnboardingSources(this, sourceId); }
+  listBlockingEffectRows(sourceId: string | null, limit: number, recoveringOnly: boolean) { return writerStatusImpl.listBlockingEffectRows(this, sourceId, limit, recoveringOnly); }
+  listActiveWorktreeRefreshRows(sourceId: string | null) { return writerStatusImpl.listActiveWorktreeRefreshRows(this, sourceId); }
+  readHeadBlockerRows(ids: readonly string[], hostId: string | null, opts?: headBlockerImpl.HeadBlockerReadOpts) { return headBlockerImpl.readHeadBlockerRows(this, ids, hostId, opts); }
+  readRecoveringHeadRow(id: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) { return headBlockerImpl.readRecoveringHeadRow(this, id, opts); }
+  readIncompleteSyncReceipt(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceipt(this, spec); }
+  readOpenPassWork(spec: checkpointValidationImpl.OpenPassWorkSpec) { return checkpointValidationImpl.readOpenPassWork(this, spec); }
+  readIncompleteSyncReceiptRows(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceiptRows(this, spec); }
+  readPrivacyOrigin(sourceId: string, slug: string) { return labelDoorImpl.readPrivacyOrigin(this, sourceId, slug); }
+  listOriginDependents(origins: readonly labelDoorImpl.OriginRefInput[]) { return labelDoorImpl.listOriginDependents(this, origins); }
+  listCheckoutFiles(pageIds: readonly number[]) { return labelDoorImpl.listCheckoutFiles(this, pageIds); }
+  readPageLabelRow(sourceId: string, slug: string) { return labelDoorImpl.readPageLabelRow(this, sourceId, slug); }
+  readLabelGuardTiers(pageId: number) { return labelDoorImpl.readLabelGuardTiers(this, pageId); }
+  writePageLabelGuard(pageId: number, tier: import('./trust/tier.ts').TrustTier | null) { return labelDoorImpl.writePageLabelGuard(this, pageId, tier); }
   writerAdminStore(): Promise<WriterAdminStore> { return writerAdminImpl.writerAdminStore(this); }
+  writerReleaseStore(): Promise<WriterReleaseStore> { return writerReleaseImpl.writerReleaseStore(this); }
   publicationJournalStore() { return publicationJournalImpl.publicationJournalStore(this); }
+  persistenceUpkeepStore() { return persistenceUpkeepImpl.persistenceUpkeepStore(this, { executeRaw: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => this.executeRawDirect<T>(sql, params) }); }
+  gitDurabilityStore() { return gitDurabilityImpl.gitDurabilityStore(this); }
+  gitEffectStore() { return gitEffectsImpl.gitEffectStore(this); }
+  topologyStore() { return topologyStoreImpl.topologyStore(this); }
+  refreshStore() { return refreshStoreImpl.refreshStore(this); }
+  groupPublishStore() { return groupPublishStoreImpl.groupPublishStore(this); }
+  manualLinkStore() { return manualLinksImpl.manualLinkStore(this); }
+  runSyncStatement<R = Record<string, unknown>>(name: managedSyncStoreImpl.SyncStatementName, params?: readonly unknown[], opts?: managedSyncStoreImpl.SyncStatementOptions) { return managedSyncStoreImpl.runSyncStatement<R>(this, name, params, opts); }
+  chronicleStore() { return chronicleExecutorImpl.chronicleStore(this); }
   addPersistenceCounters(key: string, delta: Partial<Record<CounterColumn, number>>): Promise<void> { return writerReleaseImpl.addPersistenceCounters(this, key, delta); }
   hasExtractedEvents(sourceId: string, pageId: number) { return whenNotAborted(() => writeMiscImpl.hasExtractedEvents(this.writeMiscReads, sourceId, pageId)); }
-  listActiveAccessMembers() { return whenNotAborted(() => writeMiscImpl.listActiveAccessMembers(this.writeMiscReads)); }
+  async upsertChronicleRow(w: chronicleLedger.ChronicleRowUpsert) { return chronicleLedger.upsertChronicleRow(this, w); }
+  async readChronicleRow(key: chronicleLedger.ChronicleRowKey) { return chronicleLedger.readChronicleRow(this, key); }
+  async hasPendingAutoChronicleRow(sourceId: string, pageId: number, extractorVersion: number) { return chronicleLedger.hasPendingAutoChronicleRow(this, sourceId, pageId, extractorVersion); }
+  async countRecentChronicleReservations() { return chronicleLedger.countRecentChronicleReservations(this); }
+  async reserveChronicleJudgeSlot(limit: number, key: chronicleLedger.ChronicleJudgeKey) { return chronicleLedger.reserveChronicleJudgeSlot(this, limit, key); }
+  async pruneChronicleReservations() { return chronicleLedger.pruneChronicleReservations(this); }
+  async insertConfigIfAbsent(key: string, value: string) { return chronicleLedger.insertConfigIfAbsent(this, key, value); }
+  async readPageTruthLead(pageId: number) { return chronicleLedger.readPageTruthLead(this, pageId); }
+  async readWindowChunk(chunkId: number, pageId: number) { return pageWindowChunks.readWindowChunk(this, chunkId, pageId, await chunkManifestReads(this)); }
+  async countPageChunks(pageId: number) { return pageWindowChunks.countPageChunks(this, pageId, await chunkManifestReads(this)); }
+  listActiveAccessMembers() { return this.writeMiscRead(exec => writeMiscImpl.listActiveAccessMembers(exec)); }
   hasNonOwnerAccessHolder(ownerMemberId: string) { return whenNotAborted(() => writeMiscImpl.hasNonOwnerAccessHolder(this.writeMiscReads, ownerMemberId)); }
   hasLabelledOnlyMember() { return whenNotAborted(() => this.engineSqlRead(exec => writeMiscImpl.hasLabelledOnlyMember(unscopedExecutor(exec, 'write misc: page writes ran these unscoped through executeRaw')))); }
-  // Every column of every token, as `gbrain auth list` selected it (master's SELECT * rows).
-  listAccessTokens() { return whenNotAborted(() => writeMiscImpl.listAccessTokens(this.writeMiscReads)); }
+  hasLabelledOnlyMemberAmong(memberIds: readonly string[]) { return whenNotAborted(() => this.engineSqlRead(exec => writeMiscImpl.hasLabelledOnlyMemberAmong(unscopedExecutor(exec, 'write misc: page writes ran these unscoped through executeRaw'), memberIds))); }
+  listAccessTokens() { return whenNotAborted(() => accessCredentials.listAccessTokens(this)); }
   readOpCheckpointKeys(op: string, fingerprint: string) { return whenNotAborted(() => this.engineSqlRead(exec => writeMiscImpl.readOpCheckpointKeys(unscopedExecutor(exec, 'write misc: page writes ran these unscoped through executeRaw'), op, fingerprint))); }
+  async readStoredPageHead(sourceId: string, slug: string) { return pageMutationReads.readStoredPageHead(this, sourceId, slug); }
+  async readStoredPageLabels(sourceId: string, slug: string) { return pageMutationReads.readStoredPageLabels(this, sourceId, slug); }
+  async readMemberPageReadable(sourceId: string, slug: string, identity: readonly string[], satisfied: readonly string[], labelled: boolean) { return pageMutationReads.readMemberPageReadable(this, sourceId, slug, identity, satisfied, labelled); }
+  async readSlugFolderRules(sourceId: string, slug: string) { return this.ownRawRead(exec => pageMutationReads.readSlugFolderRules(exec, sourceId, slug)); }
+  async readHiddenPageSlugs(slugs: readonly string[], hiddenSources: readonly string[]) { return pageMutationReads.readHiddenPageSlugs(this, slugs, hiddenSources); }
+  async readVersionSourcePath(versionId: number, pageId: number) { return pageMutationReads.readVersionSourcePath(this, versionId, pageId); }
+  // Resumable-op checkpoint writes (engine-sql/op-checkpoint.ts) run on executeRawDirect and the purge on executeRaw, as op-checkpoint.ts ran them.
+  writeOpCheckpointKeys(op: string, fingerprint: string, keys: string[]) { return opCheckpointImpl.writeOpCheckpointKeys(this, op, fingerprint, keys); }
+  appendOpCheckpointPaths(op: string, fingerprint: string, paths: string[]) { return opCheckpointImpl.appendOpCheckpointPaths(this, op, fingerprint, paths); }
   deleteOpCheckpoint(op: string, fingerprint: string) { return opCheckpointImpl.deleteOpCheckpoint(this, op, fingerprint); }
+  deleteOpCheckpointPaths(op: string, fingerprint: string) { return opCheckpointImpl.deleteOpCheckpointPaths(this, op, fingerprint); }
+  readOpCheckpointRecords(op: string, fingerprints: readonly string[]) { return opCheckpointImpl.readOpCheckpointRecords(this, op, fingerprints); }
+  listPreviewHashCheckpoints(op: string, previewHash: string) { return opCheckpointImpl.listPreviewHashCheckpoints(this, op, previewHash); }
+  listGraduationPendingRequests() { return graduationDrainImpl.listGraduationPendingRequests(this.executeRaw.bind(this)); }
+  listGraduationTopologyRecoveries() { return graduationDrainImpl.listGraduationTopologyRecoveries(this.executeRaw.bind(this)); }
+  listGraduationEffectRecoveries() { return graduationDrainImpl.listGraduationEffectRecoveries(this.executeRaw.bind(this)); }
+  listForeignHostBindings(hostId: string) { return graduationDrainImpl.listForeignHostBindings(this.executeRaw.bind(this), hostId); }
+  hasOAuthBoundSourceColumn() { return graduationDrainImpl.hasOAuthBoundSourceColumn(this.executeRaw.bind(this)); }
+  listDanglingOAuthClients() { return graduationDrainImpl.listDanglingOAuthClients(this.executeRaw.bind(this)); }
+  writeOpCheckpointRecords(op: string, rows: ReadonlyArray<{ fingerprint: string; record: unknown }>) { return opCheckpointImpl.writeOpCheckpointRecords(this, op, rows); }
+  readAtomGeneration(pageId: number, contentHash: string) { return atomGenerationImpl.readAtomGeneration(this, pageId, contentHash); }
+  recordAtomGenerationBump(sourceId: string, incarnation: string, pageId: number, keepContentHash: string | null, keepGeneration: number | null) { return atomGenerationImpl.recordAtomGenerationBump(this, sourceId, incarnation, pageId, keepContentHash, keepGeneration); }
+  readSyncImportPageRows(q: SyncImportPageQuery, window: SyncImportPageWindow) { return syncPassPagesImpl.readSyncImportPageRows(this, q, window); }
+  declareSyncImportPageCursor(q: SyncImportPageQuery) { return syncPassPagesImpl.declareSyncImportPageCursor(this, q); }
+  fetchSyncImportPageCursor(rows: number) { return syncPassPagesImpl.fetchSyncImportPageCursor(this, rows); }
+  readAdmittedWriteRequests(principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean) { return syncRunReadsImpl.readAdmittedWriteRequests(this, principalKind, principalId, requestIds, committedOnly); }
+  readPageRevisionWriter(pageId: number, sourceId: string) { return syncRunReadsImpl.readPageRevisionWriter(this, pageId, sourceId); }
+  readRevisionWriterRequest(id: string) { return syncRunReadsImpl.readRevisionWriterRequest(this, id); }
+  writeSyncAdmissionStamp(op: string, fingerprint: string, value: string) { return syncAdmissionImpl.writeSyncAdmissionStamp(this, op, fingerprint, value); }
+  readSyncAdmissionEffects(input: SyncAdmissionEffectsInput) { return syncAdmissionImpl.readSyncAdmissionEffects(this, input); }
+  readOpCheckpointRecord(op: string, fingerprint: string, opts?: { freshWithinDays?: number }) { return writeMiscImpl.readOpCheckpointRecord(this.writeMiscReads, op, fingerprint, opts); }
+  writeOpCheckpointRecord(op: string, fingerprint: string, completedKeys: readonly unknown[] | null) { return opCheckpointImpl.writeOpCheckpointRecord(this, op, fingerprint, completedKeys); }
+  listSourceIncarnations(sourceIds: readonly string[]) { return sourcesImpl.listSourceIncarnations(unscopedExecutor(this.engineSql, 'sources: repair preview hashes read it unscoped through executeRaw'), sourceIds); }
+  /** Repair bookkeeping (engine-sql/repair-bookkeeping.ts): reads unscoped as before; writes and locked reads keep executeRaw's read-only retry (#7183). */
+  private get repairBookkeepingReads() { return unscopedExecutor(this.engineSql, 'repair bookkeeping: the repair kinds and doctor checks ran these unscoped through executeRaw'); }
+  listOrphanBindings(opts?: { limit?: number }) { return repairBookkeepingImpl.listOrphanBindings(this.repairBookkeepingReads, opts); }
+  deleteOrphanBinding(binding: Pick<repairBookkeepingImpl.OrphanBinding, 'source_id' | 'source_incarnation'>) { return repairBookkeepingImpl.deleteOrphanBinding(this.autocommitSql, binding); }
+  readLoopFactState(loopId: number, opts?: { lock?: boolean }) { return repairBookkeepingImpl.readLoopFactState(this.autocommitSql, loopId, opts); }
+  expireSourceFactNow(factId: number, sourceId: string) { return repairBookkeepingImpl.expireSourceFactNow(this.autocommitSql, factId, sourceId); }
+  listConnectorSources(opts?: { lock?: boolean }) { return repairBookkeepingImpl.listConnectorSources(this.autocommitSql, opts); }
+  listOrphanConnectorCheckpoints(loadable: readonly string[], bounds: repairBookkeepingImpl.OrphanCheckpointBounds, limit: number) { return repairBookkeepingImpl.listOrphanConnectorCheckpoints(this.repairBookkeepingReads, loadable, bounds, limit); }
+  countConnectorCheckpointsKeyed(keys: readonly string[]) { return repairBookkeepingImpl.countConnectorCheckpointsKeyed(this.repairBookkeepingReads, keys); }
+  deleteOrphanConnectorCheckpoint(row: repairBookkeepingImpl.OrphanCheckpointRow, loadable: readonly string[], bounds: repairBookkeepingImpl.OrphanCheckpointBounds) {
+    return repairBookkeepingImpl.deleteOrphanConnectorCheckpoint(this.autocommitSql, row, loadable, bounds);
+  }
+  listManagedSyncOrphanRows(sourceIds: readonly string[] | null) { return managedSyncOrphansImpl.listManagedSyncOrphanRows(this.repairBookkeepingReads, sourceIds); }
+  listArchivedSourceIds() { return managedSyncOrphansImpl.listArchivedSourceIds(this.repairBookkeepingReads); }
+  listManagedSyncFailureKeys(keys: readonly string[]) { return managedSyncOrphansImpl.listManagedSyncFailureKeys(this.repairBookkeepingReads, keys); }
+  applyManagedSyncRetireLimits() { return managedSyncOrphansImpl.applyManagedSyncRetireLimits(this.autocommitSql); }
+  retireManagedSyncPassSlugMode(target: managedSyncOrphansImpl.ManagedSyncRetireTarget, lockId: string) { return managedSyncOrphansImpl.retireManagedSyncPassSlugMode(this.autocommitSql, target, lockId); }
+  retireManagedSyncCursor(target: managedSyncOrphansImpl.ManagedSyncRetireTarget, mode: managedSyncOrphansImpl.ManagedSyncRetireMode) { return managedSyncOrphansImpl.retireManagedSyncCursor(this.autocommitSql, target, mode); }
+  deleteManagedSyncFailureRow(key: string, retired: boolean) { return managedSyncOrphansImpl.deleteManagedSyncFailureRow(this.autocommitSql, key, retired); }
+  deleteManagedSyncManifest(runId: string) { return managedSyncOrphansImpl.deleteManagedSyncManifest(this.autocommitSql, runId); }
+  listSourceManagedSyncFailures<F = Record<string, unknown>>(sourceId: string) { return managedSyncOrphansImpl.listSourceManagedSyncFailures<F>(this.repairBookkeepingReads, sourceId); }
+  deleteManagedSyncFailureObservation(key: string, observationId: string) { return managedSyncOrphansImpl.deleteManagedSyncFailureObservation(this.autocommitSql, key, observationId); }
+  listOwnedContentRows(sourceIds: readonly string[] | null, inheritsPersistence: boolean) { return ownedContentImpl.listOwnedContentRows(this.repairBookkeepingReads, sourceIds, inheritsPersistence); }
+  readContentReceiptBinding(sourceId: string) { return ownedContentImpl.readContentReceiptBinding(this.repairBookkeepingReads, sourceId); }
+  readConfigForUpdate(key: string) { return ownedContentImpl.readConfigForUpdate(this.autocommitSql, key); }
+  /** Page repair reads (engine-sql/repair-page-reads.ts): reads unscoped as before; writes on the engine's own executor. */
+  countPageChildOrphans(target: { table: string; col: string }) { return this.engineSqlRead(exec => repairPageReadsImpl.countPageChildOrphans(unscopedExecutor(exec, 'repair bookkeeping: the repair kinds and doctor checks ran these unscoped through executeRaw'), target)); }
+  clearPageChildOrphans(target: { table: string; col: string }) { return repairPageReadsImpl.clearPageChildOrphans(this.autocommitSql, target); }
+  probeTornPages() { return repairPageReadsImpl.probeTornPages(this.repairBookkeepingReads); }
+  listAccessReaderDrift(sourceIds: readonly string[], afterId: number) { return repairPageReadsImpl.listAccessReaderDrift(this.repairBookkeepingReads, sourceIds, afterId); }
+  countAccessReaderDrift() { return repairPageReadsImpl.countAccessReaderDrift(this.repairBookkeepingReads); }
+  deriveAccessReaders(pageId: number) { return repairPageReadsImpl.deriveAccessReaders(this.autocommitSql, pageId); }
+  readOriginIndexState() { return repairPageReadsImpl.readOriginIndexState(this.repairBookkeepingReads); }
+  listOriginTwinCounts(limit: number) { return repairPageReadsImpl.listOriginTwinCounts(this.repairBookkeepingReads, limit); }
+  /** Alias targets (engine-sql/alias-orphans.ts): read unscoped as before; the delete on the engine's own executor. */
+  listAliasTargets(sourceIds: readonly string[] | null) { return aliasOrphansImpl.listAliasTargets(this.repairBookkeepingReads, sourceIds); }
+  deleteOrphanedAliases(sourceId: string, slug: string) { return aliasOrphansImpl.deleteOrphanedAliases(this.autocommitSql, sourceId, slug); }
+  listSafeChunksPending(sourceIds: readonly string[]) { return repairPageScansImpl.listSafeChunksPending(this.repairBookkeepingReads, sourceIds); }
+  listOriginTwinGroups(sourceId: string, limit: number) { return repairPageScansImpl.listOriginTwinGroups(this.repairBookkeepingReads, sourceId, limit); }
+  listLegacyOriginPairs(sourceId: string, prefix: string, limit: number) { return repairPageScansImpl.listLegacyOriginPairs(this.repairBookkeepingReads, sourceId, prefix, limit); }
+  listLiveOriginPages(sourceId: string, paths: readonly string[]) { return repairPageScansImpl.listLiveOriginPages(this.repairBookkeepingReads, sourceId, paths); }
+  listOriginClaimants(sourceId: string, ids: readonly number[]) { return repairPageScansImpl.listOriginClaimants(this.repairBookkeepingReads, sourceId, ids); }
+  countLiveFileBackedPages(sourceId: string, opts?: { nonBlank?: boolean }) { return repairPageScansImpl.countLiveFileBackedPages(this.repairBookkeepingReads, sourceId, opts); }
+  listRepairScanPages(sourceId: string, q: repairPageScansImpl.RepairScanQuery) { return repairPageScansImpl.listRepairScanPages(this.repairBookkeepingReads, sourceId, q); }
+  listFileTombstones(sourceId: string, q: repairPageScansImpl.FileTombstoneQuery) { return repairPageScansImpl.listFileTombstones(this.repairBookkeepingReads, sourceId, q); }
+  listUnreviewedSyncTombstones(olderThanHours: number) { return repairPageScansImpl.listUnreviewedSyncTombstones(this.repairBookkeepingReads, olderThanHours); }
+  listTwinMergeLosers(survivorId: number, twinId: number) { return repairPageScansImpl.listTwinMergeLosers(this.repairBookkeepingReads, survivorId, twinId); }
+  listPagesByOriginPath(sourceId: string) { return repairPlanScansImpl.listPagesByOriginPath(this.repairBookkeepingReads, sourceId); }
+  countSegmentedOriginPages(sourceIds: readonly string[]) { return repairPlanScansImpl.countSegmentedOriginPages(this.repairBookkeepingReads, sourceIds); }
+  listSegmentedPageSlugs(sourceId: string) { return repairPlanScansImpl.listSegmentedPageSlugs(this.repairBookkeepingReads, sourceId); }
+  listProvenAttributionTargets(table: AttributionTable, sourceIds: readonly string[]) { return repairPlanScansImpl.listProvenAttributionTargets(this.repairBookkeepingReads, table, sourceIds); }
+  countUnfilledAttribution(table: AttributionTable, sourceIds: readonly string[]) { return repairPlanScansImpl.countUnfilledAttribution(this.repairBookkeepingReads, table, sourceIds); }
+  listFailedWriteRequests(sourceIds: readonly string[], query: repairPlanScansImpl.FailedWriteQuery) { return repairPlanScansImpl.listFailedWriteRequests(this.repairBookkeepingReads, sourceIds, query); }
+  readDriftConflictBounds(sourceId: string) { return repairPlanScansImpl.readDriftConflictBounds(this.repairBookkeepingReads, sourceId); }
+  listDriftConflictGroups(sourceId: string, query: repairPlanScansImpl.DriftConflictQuery) { return repairPlanScansImpl.listDriftConflictGroups(this.repairBookkeepingReads, sourceId, query); }
+  readDriftConflictDetails(sourceId: string, slugs: readonly string[], opts: { paths: boolean }) { return repairPlanScansImpl.readDriftConflictDetails(this.repairBookkeepingReads, sourceId, slugs, opts); }
+  listUntiledSegmentedPages(opts?: repairPlanScansImpl.UntiledPageQuery) { return repairPlanScansImpl.listUntiledSegmentedPages(this.repairBookkeepingReads, opts); }
+  listSourceHoldRecords(op: string, opts?: repairPlanScansImpl.SourceHoldQuery) { return repairPlanScansImpl.listSourceHoldRecords(this.repairBookkeepingReads, op, opts); }
+  requestGitHoldRetry(sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string) { return gitHoldsImpl.requestGitHoldRetry(this, sourceId, incarnation, paths, requestedAt); }
+  purgeStaleCheckpoints(ttlDays: number) { return opCheckpointImpl.purgeStaleCheckpoints(this, ttlDays); }
+  purgeStaleAppliedCaptures(ttlDays: number) { return opCheckpointImpl.purgeStaleAppliedCaptures(this, ttlDays); }
+  /** Write attribution reads (engine-sql/write-attribution.ts). */
+  private get attributionReads() { return unscopedExecutor(this.engineSql, 'write attribution: get_write_attribution ran these unscoped through executeRaw'); }
+  readWriteAttributionNames(ids: WriteAttributionNameIds) { return writeAttributionImpl.readWriteAttributionNames(this.attributionReads, ids); }
+  readPageRevisionAttribution(pageId: number) { return writeAttributionImpl.readPageRevisionAttribution(this.attributionReads, pageId); }
+  readVersionAttributions(versions: VersionRef[]) { return writeAttributionImpl.readVersionAttributions(this.attributionReads, versions); }
+  readOldestVersionAttribution(pageId: number) { return writeAttributionImpl.readOldestVersionAttribution(this.attributionReads, pageId); }
+  readRowAttribution(target: RowAttributionTarget) { return writeAttributionImpl.readRowAttribution(this.attributionReads, target); }
   readHealthMemoClock() { return whenNotAborted(() => writeMiscImpl.readHealthMemoClock(this.writeMiscReads)); }
   listSynopsisSourceIds() { return whenNotAborted(() => writeMiscImpl.listSynopsisSourceIds(this.writeMiscReads)); }
+  readSynopsisTierSources(skipFrontmatter: boolean) { return synopsisTierImpl.readSynopsisTierSources(this, skipFrontmatter); }
+  setSourceContextualMode(sourceId: string, mode: string | null) { return sourceCrModeImpl.setSourceContextualMode(this, sourceId, mode); }
+  hasSynopsisFrontmatterOverride() { return writeMiscImpl.hasSynopsisFrontmatterOverride(this.writeMiscReads); }
+  insertAccessMember(spec: AccessMembersSql.AccessMemberInsert) { return accessMembersImpl.insertAccessMember(this.autocommitSql, spec); }
+  setAccessMemberDisabled(id: string, disabled: boolean) { return accessMembersImpl.setAccessMemberDisabled(this.autocommitSql, id, disabled); }
+  setAccessMemberEmail(id: string, email: string | null) { return accessMembersImpl.setAccessMemberEmail(this.autocommitSql, id, email); }
+  setAccessMemberKind(id: string, kind: AccessMembersSql.AccessMemberKind) { return accessMembersImpl.setAccessMemberKind(this.autocommitSql, id, kind); }
+  setAccessMemberLabelledOnly(id: string, labelledOnly: boolean) { return accessMembersImpl.setAccessMemberLabelledOnly(this.autocommitSql, id, labelledOnly); }
+  tombstoneAccessMember(id: string) { return accessMembersImpl.tombstoneAccessMember(this.autocommitSql, id); }
+  addAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.addAccessGroupMembers(this.autocommitSql, groupId, memberIds); }
+  removeAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.removeAccessGroupMembers(this.autocommitSql, groupId, memberIds); }
+  deleteAccessGroup(id: string) { return accessMembersImpl.deleteAccessGroup(this.autocommitSql, id); }
+  readAccessMemberLink(system: string, externalId: string) { return accessMembersImpl.readAccessMemberLink(this.engineSql, system, externalId); }
+  insertAccessMemberLink(system: string, externalId: string, memberId: string) { return accessMembersImpl.insertAccessMemberLink(this.autocommitSql, system, externalId, memberId); }
+  deleteAccessMemberLink(system: string, externalId: string) { return accessMembersImpl.deleteAccessMemberLink(this.autocommitSql, system, externalId); }
+  listAccessMemberLinks(memberId: string | null) { return accessMembersImpl.listAccessMemberLinks(this.engineSql, memberId); }
+  readCredentialBindingForUpdate(target: AccessMembersSql.CredentialTarget, opts: { readsUnscoped: boolean }) { return accessMembersImpl.readCredentialBindingForUpdate(this.engineSql, target, opts); }
+  /** A preparation read (page-visibility.ts defaultSourceMemberWriter): master sent it through executeRaw, so it ends at a read deadline. */
+  readCredentialMemberId(target: AccessMembersSql.CredentialTarget) { return this.ownRawRead(exec => accessMembersImpl.readCredentialMemberId(exec, target)); }
+  listCredentialMemberBindings(names: readonly string[]) { return this.ownRawRead(exec => accessMembersImpl.listCredentialMemberBindings(exec, names)); }
+  readAccessTokenAttest(id: string) { return this.ownRawRead(exec => accessMembersImpl.readAccessTokenAttest(exec, id)); }
+  readOauthClientAttest(clientId: string, opts?: { lock?: boolean }) {
+    return opts?.lock ? accessMembersImpl.readOauthClientAttest(this.engineSql, clientId, opts) : this.ownRawRead(exec => accessMembersImpl.readOauthClientAttest(exec, clientId));
+  }
   /** The attested-actor link read (access/actor.ts linkedMember): master sent it through executeRaw, so it ends at a read deadline. */
   readLinkedMember(system: string, externalId: string) { return this.ownRawRead(exec => accessMembersImpl.readLinkedMember(exec, system, externalId)); }
-  expireMemoryProposals(reason: string) { return whenNotAborted(() => writeMiscImpl.expireMemoryProposals(refuseAborted(this.autocommitSql), reason)); }
+  writeCredentialBinding(target: AccessMembersSql.CredentialTarget, binding: AccessMembersSql.CredentialBinding) { return accessMembersImpl.writeCredentialBinding(this.autocommitSql, target, binding); }
+  writeCredentialReadsUnscoped(target: AccessMembersSql.CredentialTarget, readsUnscoped: boolean) { return accessMembersImpl.writeCredentialReadsUnscoped(this.autocommitSql, target, readsUnscoped); }
+  expireMemoryProposals(reason: string) { return whenNotAborted(() => writeMiscImpl.expireMemoryProposals(this.autocommitSql, reason)); }
   listAwaitingMemoryProposals(limit: number) { return whenNotAborted(() => writeMiscImpl.listAwaitingMemoryProposals(this.writeMiscReads, limit)); }
   readMemoryProposal(principalKind: string, principalId: string, requestId: string) { return whenNotAborted(() => writeMiscImpl.readMemoryProposal(this.writeMiscReads, principalKind, principalId, requestId)); }
-  purgeMemoryProposals(retentionDays: number) { return whenNotAborted(() => writeMiscImpl.purgeMemoryProposals(refuseAborted(this.autocommitSql), retentionDays)); }
+  purgeMemoryProposals(retentionDays: number) { return whenNotAborted(() => writeMiscImpl.purgeMemoryProposals(this.autocommitSql, retentionDays)); }
   readPendingProposalSummary() { return whenNotAborted(() => writeMiscImpl.readPendingProposalSummary(this.writeMiscReads)); }
   listMemoryProposalRows(query: writeMiscImpl.ProposalListQuery) { return whenNotAborted(() => writeMiscImpl.listMemoryProposalRows(this.writeMiscReads, query)); }
   listOwnerProposalRows(requestId: string) { return whenNotAborted(() => writeMiscImpl.listOwnerProposalRows(this.writeMiscReads, requestId)); }
-  attachSourcePath(sourceId: string, localPath: string, opts?: writeMiscImpl.AttachSourcePathOptions) { return whenNotAborted(() => writeMiscImpl.attachSourcePath(refuseAborted(this.autocommitSql), sourceId, localPath, opts)); }
+  attachSourcePath(sourceId: string, localPath: string, opts?: writeMiscImpl.AttachSourcePathOptions) { return whenNotAborted(() => writeMiscImpl.attachSourcePath(this.autocommitSql, sourceId, localPath, opts)); }
+  listLinkPageMetadata(sourceId?: string) { return cliReadsImpl.listLinkPageMetadata(this.cliReads, sourceId); }
+  listLinkPageMetadataForSlugs(sourceId: string, slugs: readonly string[]) { return cliReadsImpl.listLinkPageMetadataForSlugs(this.cliReads, sourceId, slugs); }
+  listAttendedOriginSlugs(sourceId: string, slugs?: readonly string[]) { return cliReadsImpl.listAttendedOriginSlugs(this.cliReads, sourceId, slugs); }
+  listStoredTimelineRows(sourceId: string, slug: string) { return cliReadsImpl.listStoredTimelineRows(this.cliReads, sourceId, slug); }
+  filterPagesAtRevision(refs: readonly PageAtRevisionRef[]) { return cliReadsImpl.filterPagesAtRevision(this.cliReads, refs); }
+
   // v0.37.0 — domain-bank engine methods (D14 + D5 + D10).
   //
   // `listPrefixSampledPages`: one page per prefix, tiebroken by inbound-link
   // count (connection_count via LEFT JOIN to page_links). Stale-bias optional
   // for LSD mode (D5). Source-scoped (D5). Excludes close-set slugs.
   //
   // Ranking inside each prefix partition:
   //   1. stale_score DESC (when staleBias) — never-retrieved beats >90d-stale beats fresh
@@ -2521,44 +4323,51 @@ export class PostgresEngine implements BrainEngine {
     const asof = opts?.asof ?? null;
     const scope = opts?.sourceIds && opts.sourceIds.length
       ? sql`AND source_id = ANY(${opts.sourceIds})`
       : sql`AND (${opts?.sourceId ?? null}::text IS NULL OR source_id = ${opts?.sourceId ?? null})`;
     // Provenance/entity page gates and the deleted-page hide, BEFORE DISTINCT ON: the caller gets the newest value they may see.
     const privacy = sql.unsafe(`AND ${deletedPageProjectionHiddenSql('facts', 'facts')} AND ${rederiveHiddenSql('facts', 'facts')}${opts?.excludePrivate ? ` AND ${privateFactFilterForReader('facts')}` : ''}${opts?.excludeDiary ? ` AND NOT starts_with(COALESCE(source_markdown_slug, ''), 'life/diary/')` : ''}`);
     const visibility = opts?.visibility ? sql`AND visibility = ANY(${opts.visibility})` : sql``;
     const rows = await sql<OntologyValue[]>`
-      SELECT DISTINCT ON (dimension)
+      SELECT DISTINCT ON (dimension COLLATE "C")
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
-      ORDER BY dimension, valid_from DESC NULLS LAST, confidence DESC, id DESC`;
+      ORDER BY dimension COLLATE "C", valid_from DESC NULLS LAST, confidence DESC, id DESC`;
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
-      GROUP BY dimension ORDER BY entities DESC, dimension`;
+      GROUP BY dimension ORDER BY entities DESC, dimension COLLATE "C"`;
     return rows.map((r) => ({ dimension: r.dimension, entities: Number(r.entities), observations: Number(r.observations) }));
   }
 
+  // The ontology re-key and repair statements (engine-sql/ontology-repair.ts).
+  listRekeyLosers(sourceId: string, move: ontologyRepairImpl.RekeyMove) { return ontologyRepairImpl.listRekeyLosers(this.executeRaw.bind(this), sourceId, move); }
+  repointSupersededToKept(ids: number[], keeps: number[]) { return ontologyRepairImpl.repointSupersededToKept(this.executeRaw.bind(this), ids, keeps); }
+  clearOntologySlots(ids: number[]) { return ontologyRepairImpl.clearOntologySlots(this.executeRaw.bind(this), ids); }
+  deleteRekeyLosers(ids: number[]) { return ontologyRepairImpl.deleteRekeyLosers(this.executeRaw.bind(this), ids); }
+  restoreOntologyFact(row: ontologyRepairImpl.OntologyFactRestore) { return ontologyRepairImpl.restoreOntologyFact(this.executeRaw.bind(this), row); }
+
   async findOntologyConflicts(opts?: PageReadScope & Pick<OntologyReadOpts, 'minConfidence' | 'visibility' | 'excludeDiary'>): Promise<OntologyConflict[]> {
     const sql = this.sql;
     const minConf = opts?.minConfidence ?? 0;
     const scope = opts?.sourceIds && opts.sourceIds.length
       ? sql`AND source_id = ANY(${opts.sourceIds})`
       : sql`AND (${opts?.sourceId ?? null}::text IS NULL OR source_id = ${opts?.sourceId ?? null})`;
     // Same page gates as getOntology, inside the CTE so a conflict
     // that only exists because of a hidden provenance is never reported.
@@ -2572,17 +4381,17 @@ export class PostgresEngine implements BrainEngine {
           AND (dim_status IS NULL OR dim_status = 'active')
           AND confidence >= ${minConf} ${scope} ${privacy} ${visibility}
       )
       SELECT entity_slug, dimension,
              json_agg(json_build_object('value', value, 'source', source, 'confidence', confidence, 'fact_id', fact_id) ORDER BY fact_id) AS values
       FROM cur
       GROUP BY entity_slug, dimension
       HAVING count(DISTINCT value) >= 2 AND count(DISTINCT source) >= 2
-      ORDER BY entity_slug, dimension`;
+      ORDER BY entity_slug COLLATE "C", dimension COLLATE "C"`;
     return rows.map((r) => ({ entity_slug: r.entity_slug, dimension: r.dimension, values: r.values }));
   }
 
   // Raw data
   async putRawData(
     slug: string,
     source: string,
     data: object,
@@ -3356,30 +5337,30 @@ export class PostgresEngine implements BrainEngine {
     });
   }
 
   async listConfigKeys(prefix: string): Promise<string[]> {
     // LIKE-escape literal % and _ so a config key with those chars resolves
     // correctly. Pure string work — stays outside the retried thunk.
     const escaped = prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
     const pattern = `${escaped}%`;
-    return this.connRetry(async () => {
-      const rows = await this.sql<{ key: string }[]>`
-        SELECT key FROM config WHERE key LIKE ${pattern} ESCAPE '\\' ORDER BY key
+    return this.configRead(async sql => {
+      const rows = await sql<{ key: string }[]>`
+        SELECT key FROM config WHERE key LIKE ${pattern} ESCAPE '\\' ORDER BY key COLLATE "C"
       `;
       return rows.map(r => r.key);
     });
   }
 
   async getAllConfig(): Promise<Record<string, string>> {
     const held = await requestConfigRows(this);
     if (held) return held;
-    return this.connRetry(async () => {
-      const rows = await this.sql<{ key: string; value: string }[]>`
-        SELECT key, value FROM config WHERE ${this.sql.unsafe(BULK_CONFIG_EXCLUDED_WHERE)}
+    return this.configRead(async sql => {
+      const rows = await sql<{ key: string; value: string }[]>`
+        SELECT key, value FROM config WHERE ${sql.unsafe(BULK_CONFIG_EXCLUDED_WHERE)}
       `;
       const out: Record<string, string> = {};
       for (const row of rows) out[row.key] = row.value;
       return out;
     });
   }
 
   // Migration support
@@ -3699,16 +5937,20 @@ export class PostgresEngine implements BrainEngine {
   async addCodeEdges(edges: import('./types.ts').CodeEdgeInput[]): Promise<number> {
     return codeEdgesImpl.addCodeEdges(this.engineSql, edges);
   }
 
   async deleteCodeEdgesForChunks(chunkIds: number[]): Promise<void> {
     return codeEdgesImpl.deleteCodeEdgesForChunks(this.engineSql, chunkIds);
   }
 
+  async clearCodeEdgesLeavingChunks(chunkIds: number[]): Promise<void> {
+    return codeEdgesImpl.clearCodeEdgesLeavingChunks(this.autocommitSql, chunkIds);
+  }
+
   async getCallersOf(
     qualifiedName: string,
     opts?: { sourceId?: string; allSources?: boolean; limit?: number; chunkId?: number },
   ): Promise<import('./types.ts').CodeEdgeResult[]> {
     return codeEdgesImpl.getCallersOf(unscopedExecutor(this.engineSql, 'code-edges: unscoped on master (EO4 inventory)'), qualifiedName, opts);
   }
 
   async getCalleesOf(

```

### test/helpers/postgres-engine-sql-cases.ts (complete classification/source/code-edge relevant hunks)
```diff
diff --git a/test/helpers/postgres-engine-sql-cases.ts b/test/helpers/postgres-engine-sql-cases.ts
index adb79919d1..19f6015269 100644
--- a/test/helpers/postgres-engine-sql-cases.ts
+++ b/test/helpers/postgres-engine-sql-cases.ts
@@ -15,10 +15,11 @@ import { PostgresEngine } from '../../src/core/postgres-engine.ts';
 import { valueHash } from '../../src/core/chronicle/ontology.ts';
 import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
 import { resetFtsLanguageCache } from '../../src/core/fts-language.ts';
 import { makeFakeSql, type FakeSql, type RecordedStatement, type Responder } from './fake-postgres-sql.ts';
 import { withEnv } from './with-env.ts';
+import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
 import { LEGACY_EMBEDDING_CONFIG } from './legacy-embedding-config.ts';
 
 export const W1_DOMAINS = [
   'pages', 'links', 'tags', 'timeline', 'sources', 'files',
   'chunks', 'facts', 'takes', 'salience', 'code-edges', 'cjk-search',
@@ -29,10 +30,12 @@ export type W1Domain = typeof W1_DOMAINS[number];
  * Out-of-scope buckets (not converted in W1). Values are `out-of-scope:<why>`.
  * searchKeyword / searchKeywordChunks are split: their CJK branch is the
  * `cjk-search` domain (cases tagged `#cjk`), the FTS branch is `search`.
  */
 const OOS = {
+  evalHarness: 'out-of-scope:eval-harness (born in engine-sql/eval-harness-reads.ts; pinned by test/eval-harness-sql-pin.test.ts and test/engine-parity/eval-harness-reads.test.ts)',
+  listReads: 'out-of-scope:list-reads (born in engine-sql/list-reads.ts; pinned by test/list-reads-sql-pin.test.ts and the engine-parity collate files)',
   lifecycle: 'out-of-scope:lifecycle (connection, pool, transaction, raw seams)',
   helper: 'out-of-scope:internal-helper (private; exercised through public callers)',
   search: 'out-of-scope:search (FTS/vector hot paths, dialect-specific, not a W1 domain)',
   enrichment: 'out-of-scope:shared-read-enrichment (already one SQL copy in search/read-enrichment.ts)',
   stats: 'out-of-scope:stats-health (brain-wide aggregates)',
@@ -44,404 +47,1023 @@ const OOS = {
   stub: 'out-of-scope:no-sql-stub',
   entityReads: 'out-of-scope:entity-reads (born in engine-sql/entity-reads.ts; pinned by test/engine-parity/entity-reads.test.ts)',
   importGuards: 'out-of-scope:import-guards (born in engine-sql/persistence-state.ts, transaction-settings.ts, belief.ts, access-control.ts; pinned by test/engine-parity/import-path.test.ts)',
   searchReads: 'out-of-scope:search-reads (born in engine-sql/search-reads.ts; pinned by test/engine-parity/search-reads.test.ts)',
   importWrites: 'out-of-scope:import-writes (born in engine-sql/chunks.ts, tags.ts, pages.ts; pinned by test/engine-parity/import-writes.test.ts)',
-  largePage: 'out-of-scope:large-page (born in engine-sql/large-page.ts; pinned by test/engine-parity/large-page.test.ts and test/large-page-sql-pin.test.ts)',
-  pageBody: 'out-of-scope:page-body (Wave B segmented storage, born in engine-sql/page-body.ts; pinned by test/engine-sql-page-body.test.ts)',
-  cycleLocks: 'out-of-scope:cycle-locks (gbrain_cycle_locks leases, born in engine-sql/cycle-locks.ts; pinned by test/engine-parity/cycle-locks.test.ts)',
-  withdrawalFence: 'out-of-scope:withdrawal-fence (born in engine-sql/withdrawal-fence.ts; pinned by test/withdrawal-fence-sql-pin.test.ts)',
-  withdrawalPages: 'out-of-scope:withdrawal-pages (born in engine-sql/withdrawal-pages.ts; pinned by test/withdrawal-pages-sql-pin.test.ts)',
-  fieldUsage: 'out-of-scope:field-usage (born in engine-sql/field-usage.ts; pinned by test/engine-parity/field-usage.test.ts and test/schema-field-usage-typed-members.test.ts)',
-  identityDecisions: 'out-of-scope:identity-decisions (duplicate people PR 2, born in engine-sql/identity-decisions.ts; pinned by test/engine-parity/pages.test.ts and test/entity-dedupe-decisions.test.ts)',
-  decideProposals: 'out-of-scope:decide-proposals (born in engine-sql/decide-proposals.ts; pinned by test/engine-parity/decide-proposals.test.ts)',
-  decideStore: 'out-of-scope:decide-store (born in engine-sql/decide-store.ts; pinned by test/engine-parity/decide-store.test.ts)',
-  openLoops: 'out-of-scope:open-loops (born in engine-sql/open-loops.ts; pinned by test/engine-parity/open-loops.test.ts)',
-  timelineReads: 'out-of-scope:timeline-reads (born in engine-sql/timeline-reads.ts; pinned by test/engine-parity/timeline-reads.test.ts)',
-  writeMisc: 'out-of-scope:write-misc (born in engine-sql/write-misc.ts; pinned by test/write-misc-sql-pin.test.ts)',
-  ownerOnly: 'out-of-scope:owner-only-marks (catalog and trigger DDL, born in engine-sql/owner-only-marks.ts; pinned by test/engine-parity/owner-only-marks.test.ts)',
-  wantedLinks: 'out-of-scope:wanted-links (born in engine-sql/wanted-links.ts; pinned by test/engine-parity/wanted-links.test.ts)',
-  pageWriteRows: 'out-of-scope:page-write-rows (born in engine-sql/timeline.ts and takes.ts; pinned by test/engine-parity/timeline.test.ts and takes.test.ts)',
-  aliasFanoutReads: 'out-of-scope:alias-fanout-reads (born in engine-sql/alias-fanout-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  cliReadsExport: 'out-of-scope:cli-export-reads (born in engine-sql/export-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  extractTakes: 'out-of-scope:extract-takes (born in engine-sql/belief.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  linkTemporal: 'out-of-scope:search-vector (born in engine-sql/search-vector.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  minionJobsHealth: 'out-of-scope:minion-jobs-health (born in engine-sql/jobs-health.ts; master text pinned by test/n3-sql-move-parity.test.ts, answers compared across engines by test/engine-parity/jobs-health.test.ts)',
-  trustTierReads: 'out-of-scope:trust-tier-reads (born in engine-sql/trust-tier-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  withdrawalDiscovery: 'out-of-scope:withdrawal-discovery (born in engine-sql/withdrawal-discovery.ts; master text pinned by test/n3-sql-move-parity.test.ts)',
-  callerRawSql: 'out-of-scope:caller-raw-sql (statements callers ran through executeRaw, now typed members; pinned byte-identical by test/engine-sql-caller-raw-sql-pins.test.ts)',
-  factsPurge: 'out-of-scope:facts-purge (born in engine-sql/facts-purge.ts; pinned by test/engine-parity/facts-purge.test.ts)',
-  factPurgeSites: 'out-of-scope:fact-purge-sites (the fact purge plan, transaction and segment-storage statements of engine-sql/facts-purge.ts; pinned by test/fact-purge-sites-sql-pin.test.ts and test/engine-parity/fact-purge-sites.test.ts)',
-  factsPurgePlan: 'out-of-scope:facts-purge-plan (born in engine-sql/facts-purge-plan.ts; pinned by test/engine-parity/purge-plan.test.ts and test/purge-plan-sql-pin.test.ts)',
-  factsPurgeSites: 'out-of-scope:facts-purge-sites (the purge, held-move and receipt statements of engine-sql/facts-purge.ts; pinned by test/facts-purge-sites-sql-pin.test.ts and test/engine-parity/facts-purge-sites.test.ts)',
-  factsRecallSites: 'out-of-scope:facts-recall-sites (recall pool statements, born in engine-sql/facts-recall.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
-  persistenceDeclaration: 'out-of-scope:persistence-declaration (born in engine-sql/persistence-declaration.ts; pinned by test/engine-parity/persistence-declaration.test.ts and, for requireSynchronousCommit, test/engine-parity/persistence.test.ts)',
-  journal: 'out-of-scope:persistence-journal (born in engine-sql/persistence-journal.ts, persistence-claims.ts and persistence-housekeeping.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
-  effectScans: 'out-of-scope:persistence-effect-scans (born in engine-sql/persistence-effect-scans.ts; pinned by test/engine-parity/effect-scans.test.ts)',
-  effectWorker: 'out-of-scope:persistence-effect-worker (born in engine-sql/persistence-effect-worker.ts; pinned by test/engine-parity/persistence.test.ts)',
-  writerVersions: 'out-of-scope:writer-versions (born in engine-sql/writer-versions.ts; pinned by test/engine-parity/writer-versions.test.ts)',
-  beliefLedger: 'out-of-scope:belief-ledger (born in engine-sql/belief-ledger.ts; pinned by test/engine-parity/belief-ledger.test.ts)',
-  cliReadsImport: 'out-of-scope:cli-import-reads (born in engine-sql/cli-reads-import.ts; pinned by test/engine-parity/cli-reads-import.test.ts)',
+  surfacedReads: 'out-of-scope:surfaced-reads (reads that once swallowed engine refusals, born in engine-sql/schema-detect.ts, query-cache-invalidate.ts, access-read-log.ts and write-misc.ts; pinned by test/surfaced-reads-sql-pin.test.ts and test/engine-parity/surfaced-reads.test.ts)',
+  handoverReads: 'out-of-scope:handover-reads (the member handover preview and --status reads, born in engine-sql/handover-reads.ts; pinned by test/handover-reads-sql-pin.test.ts and test/engine-parity/handover-reads.test.ts)',
+  writeMisc: 'out-of-scope:write-misc (born in engine-sql/write-misc.ts; pinned by test/engine-parity/write-misc.test.ts)',
+  synopsisTier: 'out-of-scope:synopsis-tier (born in engine-sql/synopsis-tier.ts; pinned by test/engine-parity/write-misc.test.ts)',
+  sourceCrMode: 'out-of-scope:source-cr-mode (born in engine-sql/source-cr-mode.ts; pinned by test/engine-parity/write-misc.test.ts)',
   worktreeClaim: 'out-of-scope:worktree-claim (born in engine-sql/worktree-claim.ts; pinned by test/engine-parity/write-misc.test.ts)',
   writerAdmin: 'out-of-scope:writer-admin (born in engine-sql/writer-admin.ts; pinned by test/engine-parity/writer-admin.test.ts)',
-  writeGuards: 'out-of-scope:write-guards (born in engine-sql/write-guards.ts; pinned by test/engine-parity/write-guards.test.ts and test/fold-hook-noop-6712.test.ts)',
+  accessGrants: 'out-of-scope:access-grants (born in engine-sql/access-grants.ts; pinned by test/engine-parity/access-grants.test.ts)',
+  writerRelease: 'out-of-scope:writer-release (born in engine-sql/writer-release.ts; pinned by test/engine-parity/writer-release.test.ts)',
+  publicationJournal: 'out-of-scope:publication-journal (born in engine-sql/publication-journal.ts; pinned by test/engine-parity/bound-write.test.ts)',
+  managedOnRust: 'out-of-scope:managed-on-rust (engine-sql/git-durability.ts, git-effects.ts, topology-store.ts, managed-sync-store.ts; pinned by test/engine-parity/managed-on-rust.test.ts and managed-sync-on-rust.test.ts)',
+  labelDoor: 'out-of-scope:label-door (born in engine-sql/label-door.ts; pinned by test/engine-parity/delete-page.test.ts)',
+  pagePurge: 'out-of-scope:page-purge (born in engine-sql/page-purge.ts; pinned by test/engine-parity/page-purge-reads.test.ts)',
+  pagePurgeSweep: 'out-of-scope:page-purge-sweep (born in engine-sql/page-purge-sweep.ts; pinned by test/engine-parity/page-purge-sweep.test.ts)',
+  pagePurgeJournal: 'out-of-scope:page-purge-journal (born in engine-sql/page-purge-journal.ts; pinned by test/engine-parity/page-purge-journal.test.ts)',
+  pagePurgeHolds: 'out-of-scope:page-purge-holds (born in engine-sql/origin-holds.ts; pinned by test/engine-parity/page-purge-holds.test.ts)',
+  pagePurgeScrubs: 'out-of-scope:page-purge-scrubs (born in engine-sql/purge-stores.ts; pinned by test/engine-parity/page-purge-scrubs.test.ts)',
+  purgeReceipt: 'out-of-scope:purge-receipt (born in engine-sql/purge-receipt.ts; pinned by test/engine-parity/purge-receipt-members.test.ts)',
+  headBlocker: 'out-of-scope:head-blocker (born in engine-sql/head-blocker.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
+  checkpointValidation: 'out-of-scope:checkpoint-validation (born in engine-sql/checkpoint-validation.ts; pinned by test/engine-parity/checkpoint-validation.test.ts and test/persistence-sync-checkpoint-validation.test.ts)',
+  writerStatus: 'out-of-scope:writer-status (born in engine-sql/writer-status.ts; pinned by test/engine-parity/writer-status.test.ts)',
+  contentSetup: 'out-of-scope:content-setup (born in engine-sql/content-setup.ts; pinned by test/engine-parity/content-setup.test.ts and test/rust-init-db-only.serial.test.ts)',
+  writeAttribution: 'out-of-scope:write-attribution (born in engine-sql/write-attribution.ts; pinned by test/engine-parity/write-attribution.test.ts)',
+  fileClaims: 'out-of-scope:file-claims (born in engine-sql/file-claims.ts; pinned by test/engine-parity/file-claims.test.ts and test/file-claims-win32-6659.serial.test.ts)',
+  accessMembers: 'out-of-scope:access-members (born in engine-sql/access-members.ts; pinned by test/engine-parity/access-members.test.ts)',
+  sharedSkillMembers: 'out-of-scope:shared-skill-members (born in engine-sql/shared-skill-members.ts; pinned by test/engine-parity/shared-skill-members.test.ts)',
+  journal: 'out-of-scope:persistence-journal (born in engine-sql/persistence-journal.ts, persistence-claims.ts and persistence-housekeeping.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
   pageEmbeddingBudget: 'out-of-scope:page-embedding-budget (born in engine-sql/page-embedding-budget.ts; pinned by test/engine-parity/page-embedding-budget.test.ts and test/page-embedding-budget.test.ts)',
+  pageExtractionState: 'out-of-scope:page-extraction-state (born in engine-sql/page-extraction-state.ts; pinned by test/engine-parity/page-extraction-state.test.ts and test/extraction-watermark.test.ts)',
+  dreamCycle: 'out-of-scope:dream-cycle (born in engine-sql/dream-cycle.ts; pinned by test/engine-parity/dream-cycle-sites.test.ts and test/dream-cycle-sites-sql-pin.test.ts)',
   embeddingInstall: 'out-of-scope:embedding-install (born in engine-sql/embedding-install.ts; pinned by test/engine-parity/embedding-install.test.ts and test/persistence-embedding-effects.test.ts)',
+  writeGuards: 'out-of-scope:write-guards (born in engine-sql/write-guards.ts; pinned by test/engine-parity/write-guards.test.ts and test/fold-hook-noop-6712.test.ts)',
   pageVisibility: 'out-of-scope:page-visibility (born in engine-sql/page-visibility.ts; pinned by test/engine-parity/page-visibility.test.ts and test/page-visibility-sql-pin.test.ts)',
   remoteLinks: 'out-of-scope:remote-links (born in engine-sql/remote-links.ts; pinned by test/engine-parity/remote-links.test.ts)',
+  factsBackstop: 'out-of-scope:facts-backstop (born in engine-sql/facts-backstop.ts; texts moved verbatim from persistence/effect-facts.ts, pinned by test/persistence-facts-backstop.test.ts)',
+  largePage: 'out-of-scope:large-page (born in engine-sql/large-page.ts; pinned by test/engine-parity/large-page.test.ts and test/large-page-sql-pin.test.ts)',
+  relationalReads: 'out-of-scope:relational-reads (born in engine-sql/relational-reads.ts; pinned by test/engine-parity/relational-reads.test.ts and test/relational-reads-sql-pin.test.ts)',
+  effectScans: 'out-of-scope:persistence-effect-scans (born in engine-sql/persistence-effect-scans.ts; pinned by test/engine-parity/effect-scans.test.ts)',
+  ownerScans: 'out-of-scope:persistence-owner-scans (born in engine-sql/persistence-owner-scans.ts; pinned by test/engine-parity/owner-recovery-scans.test.ts)',
+  effectWorker: 'out-of-scope:persistence-effect-worker (born in engine-sql/persistence-effect-worker.ts; pinned by test/engine-parity/persistence.test.ts)',
+  noopSettle: 'out-of-scope:persistence-embedding-noop-settle (born in engine-sql/persistence-embedding-noop-settle.ts; pinned by test/engine-parity/persistence.test.ts and test/persistence-journal-statements.test.ts)',
+  writerVersions: 'out-of-scope:writer-versions (born in engine-sql/writer-versions.ts; pinned by test/engine-parity/writer-versions.test.ts)',
+  persistenceDeclaration: 'out-of-scope:persistence-declaration (born in engine-sql/persistence-declaration.ts; pinned by test/engine-parity/persistence-declaration.test.ts and, for requireSynchronousCommit, test/engine-parity/persistence.test.ts)',
+  pageWriteRows: 'out-of-scope:page-write-rows (born in engine-sql/timeline.ts and takes.ts; pinned by test/engine-parity/timeline.test.ts, takes.test.ts and test/fold-hook-noop-6712.test.ts)',
+  trustFence: 'out-of-scope:trust-fence (born in engine-sql/facts.ts and engine-sql/trust-fence.ts; pinned by test/engine-parity/facts.test.ts, test/engine-parity/trust-fence.test.ts, test/engine-parity/timeline-held-rows.test.ts, test/engine-parity/take-held-rows.test.ts, test/engine-sql-held-take-rows-golden.test.ts and test/fold-hook-noop-6712.test.ts)',
   trustProposals: 'out-of-scope:trust-proposals (born in engine-sql/trust-proposals.ts; pinned by test/engine-parity/trust-proposals.test.ts and test/engine-parity/trust-fence.test.ts)',
-  minionJobs: 'out-of-scope:minion-jobs (born in engine-sql/jobs.ts and engine-sql/jobs-queue.ts; pinned by test/engine-parity/jobs.test.ts and jobs-queue.test.ts)',
-  calibrationProfiles: 'out-of-scope:calibration-profiles (decide family group B, born in engine-sql/calibration-profiles.ts; pinned by test/engine-parity/calibration-profiles.test.ts)',
-  trustWithdrawals: 'out-of-scope:trust-withdrawals (born in engine-sql/trust-withdrawals.ts; pinned by test/engine-parity/trust-withdrawals.test.ts and test/engine-parity/fact-purge-ledger.test.ts)',
-  trustWriteGate: 'out-of-scope:trust-write-gate (born in engine-sql/trust-write-gate.ts; pinned by test/engine-parity/trust-write-gate.test.ts)',
+  connectGate: 'out-of-scope:connect-gate (born in engine-sql/connect-gate.ts; pinned by test/engine-parity/connect-gate.test.ts and test/cold-read-folded-statements.test.ts)',
+  segmentedWrites: 'out-of-scope:segmented-writes (moved from the segmented-replace callers into engine-sql/segmented-writes.ts; pinned by test/engine-sql-segmented-writes.test.ts)',
+  pageBody: 'out-of-scope:page-body (Wave B segmented storage, born in engine-sql/page-body.ts; pinned by test/engine-sql-page-body.test.ts)',
+  cycleLocks: 'out-of-scope:cycle-locks (gbrain_cycle_locks leases, born in engine-sql/cycle-locks.ts; pinned by test/engine-parity/cycle-locks.test.ts)',
+  chronicleExecutor: 'out-of-scope:chronicle-executor (statements chronicle callers ran through executeRaw, moved into engine-sql/chronicle-executor.ts; pinned byte-identical by test/chronicle-executor-sql-pin.test.ts)',
+  enforcedMemberReads: 'out-of-scope:enforced-member-reads (born from the executeRaw reads of src/cli/enforced-member.ts, in engine-sql/page-mutation-reads.ts; pinned by test/engine-parity/enforced-member-reads.test.ts)',
+  callerRawSql: 'out-of-scope:caller-raw-sql (statements callers ran through executeRaw, now typed members; pinned byte-identical by test/engine-sql-caller-raw-sql-pins.test.ts)',
+  linkReads: 'out-of-scope:link-reads (born in engine-sql/link-reads.ts; pinned by test/engine-parity/link-reads.test.ts)',
+  linkTemporal: 'out-of-scope:link-temporal (born in engine-sql/link-temporal.ts, search-vector.ts, retrieval-coverage.ts; pinned by test/engine-parity/link-temporal.test.ts)',
+  chunkReads: 'out-of-scope:chunk-reads (born in engine-sql/chunk-reads.ts; pinned by test/engine-parity/chunk-reads.test.ts)',
+  timelineReads: 'out-of-scope:timeline-reads (born in engine-sql/timeline-reads.ts; pinned by test/engine-parity/timeline-reads.test.ts)',
+  telemetry: 'out-of-scope:telemetry (born in engine-sql/telemetry.ts; pinned by test/engine-parity/telemetry.test.ts)',
+  chatUsage: 'out-of-scope:telemetry (born in engine-sql/chat-usage.ts; pinned by test/engine-parity/telemetry.test.ts and test/chat-usage-typed-members.test.ts)',
+  fieldUsage: 'out-of-scope:field-usage (born in engine-sql/field-usage.ts; pinned by test/engine-parity/field-usage.test.ts and test/schema-field-usage-typed-members.test.ts)',
+  aliasFanoutReads: 'out-of-scope:alias-fanout-reads (born in engine-sql/alias-fanout-reads.ts; pinned by test/engine-parity/alias-fanout-reads.test.ts)',
   cliReadsOps: 'out-of-scope:cli-reads (born in engine-sql/cli-reads-ops.ts; pinned by test/engine-parity/cli-reads-ops.test.ts)',
+  cliReadsExport: 'out-of-scope:cli-export-reads (born in engine-sql/export-reads.ts; pinned by test/engine-parity/cli-reads-export.test.ts)',
+  cliReadsImport: 'out-of-scope:cli-import-reads (born in engine-sql/cli-reads-import.ts; pinned by test/engine-parity/cli-reads-import.test.ts)',
+  wantedLinks: 'out-of-scope:wanted-links (born in engine-sql/wanted-links.ts; pinned by test/engine-parity/wanted-links.test.ts)',
+  factsDoctor: 'out-of-scope:facts-doctor (born in engine-sql/facts-doctor.ts; pinned by test/engine-parity/facts-doctor.test.ts)',
+  takesPrepare: 'out-of-scope:takes-prepare (born in engine-sql/takes-reads.ts; pinned by test/engine-sql-caller-raw-sql-pins.test.ts and test/engine-parity/takes-prepare.test.ts)',
+  embeddingCatalog: 'out-of-scope:embedding-catalog (born in engine-sql/embedding-catalog.ts; pinned by test/engine-parity/embedding-catalog.test.ts)',
+  doctorSources: 'out-of-scope:doctor-sources (born in engine-sql/doctor-sources.ts; pinned by test/engine-parity/doctor-sources.test.ts)',
+  doctorReads: 'out-of-scope:doctor-reads (born in engine-sql/doctor-reads.ts; pinned by test/engine-parity/doctor-reads.test.ts)',
+  doctorDerived: 'out-of-scope:doctor-derived (born in engine-sql/doctor-derived.ts; pinned by test/engine-parity/doctor-derived.test.ts and test/doctor-derived-sql.test.ts)',
+  doctorPersistence: 'out-of-scope:doctor-persistence (born in engine-sql/doctor-persistence.ts; pinned by test/engine-parity/doctor-persistence.test.ts)',
+  doctorPages: 'out-of-scope:doctor-pages (born in engine-sql/doctor-pages.ts; pinned by test/engine-parity/doctor-pages.test.ts)',
+  doctorSearch: 'out-of-scope:doctor-search (born in engine-sql/doctor-search.ts; pinned by test/engine-parity/doctor-search.test.ts and test/doctor-search-sql.test.ts)',
+  doctorAcc: 'out-of-scope:doctor-acc (born in engine-sql/doctor-acc.ts; pinned by test/engine-parity/doctor-acc.test.ts and test/doctor-acc-sql.test.ts)',
+  doctorSync: 'out-of-scope:doctor-sync (born in engine-sql/doctor-sync.ts; pinned by test/engine-parity/doctor-sync.test.ts)',
+  doctorBrain: 'out-of-scope:doctor-brain (born in engine-sql/doctor-brain.ts; pinned by test/engine-parity/doctor-brain.test.ts)',
+  doctorTerminal: 'out-of-scope:doctor-terminal (born in engine-sql/doctor-terminal.ts; pinned by test/engine-parity/doctor-terminal.test.ts)',
+  doctorCheckpoints: 'out-of-scope:doctor-checkpoints (born in engine-sql/doctor-checkpoints.ts; pinned by test/engine-parity/doctor-checkpoints.test.ts)',
+  doctorFenceCensus: 'out-of-scope:doctor-fence-census (born in engine-sql/fence-census.ts; pinned by test/engine-parity/doctor-fence-census.test.ts)',
+  doctorFactsTrust: 'out-of-scope:doctor-facts-trust (born in engine-sql/doctor-facts-trust.ts; pinned by test/engine-parity/doctor-facts-trust.test.ts)',
+  factsCycle: 'out-of-scope:facts-cycle (born in engine-sql/facts-cycle.ts; pinned by test/engine-parity/facts-cycle.test.ts)',
   factsCycleSites: 'out-of-scope:facts-cycle-sites (born in engine-sql/facts-cycle.ts; pinned by test/engine-parity/facts-cycle-sites.test.ts and test/facts-cycle-sites-sql-pin.test.ts)',
-  factsRestSites: 'out-of-scope:facts-rest-sites (write-path statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
+  factRelinkAttempts: 'out-of-scope:fact-relink-attempts (born in engine-sql/fact-relink-attempts.ts; pinned by test/engine-parity/fact-relink-attempts.test.ts)',
+  factRelinkWrites: 'out-of-scope:fact-relink-writes (born in engine-sql/fact-relink-writes.ts; pinned by test/engine-parity/fact-relink-writes.test.ts)',
+  factsPurge: 'out-of-scope:facts-purge (born in engine-sql/facts-purge.ts; pinned by test/engine-parity/facts-purge.test.ts)',
+  factsPurgePlan: 'out-of-scope:facts-purge-plan (born in engine-sql/facts-purge-plan.ts; pinned by test/engine-parity/purge-plan.test.ts and test/purge-plan-sql-pin.test.ts)',
   projectionRebuild: 'out-of-scope:projection-rebuild (born in engine-sql/projection-rebuild.ts; pinned by test/engine-parity/forget-rebuild.test.ts, test/engine-parity/projection-rebuild-steps.test.ts and test/projection-rebuild-sql-pin.test.ts)',
-  connectGate: 'out-of-scope:connect-gate (born in engine-sql/connect-gate.ts; pinned by test/engine-parity/connect-gate.test.ts and test/cold-read-folded-statements.test.ts)',
+  factsPurgeSites: 'out-of-scope:facts-purge-sites (the purge, held-move and receipt statements of engine-sql/facts-purge.ts; pinned by test/facts-purge-sites-sql-pin.test.ts and test/engine-parity/facts-purge-sites.test.ts)',
+  factPurgeSites: 'out-of-scope:fact-purge-sites (the fact purge plan, transaction and segment-storage statements of engine-sql/facts-purge.ts; pinned by test/fact-purge-sites-sql-pin.test.ts and test/engine-parity/fact-purge-sites.test.ts)',
+  factsRepair: 'out-of-scope:facts-repair (born in engine-sql/facts-repair.ts; pinned by test/engine-parity/facts-repair.test.ts)',
+  filesOps: 'out-of-scope:files-ops (born in engine-sql/files-ops.ts; pinned by test/engine-parity/files-ops-sites.test.ts and test/files-ops-sites-sql-pin.test.ts)',
+  contradictionsCycle: 'out-of-scope:contradictions-cycle (born in engine-sql/contradictions-cycle.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
+  ontologyRepair: 'out-of-scope:ontology-repair (born in engine-sql/ontology-repair.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
+  adminReads: 'out-of-scope:admin-reads (born in engine-sql/admin-reads.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
+  schemaDetect: 'out-of-scope:schema-detect (the schema detect page-shape reads, born in engine-sql/schema-detect.ts; pinned by test/schema-detect-sql-pin.test.ts and test/engine-parity/schema-detect.test.ts)',
+  factsTrust: 'out-of-scope:facts-trust (born in engine-sql/facts-trust.ts; pinned by test/engine-parity/facts-trust.test.ts)',
+  cycleReads: 'out-of-scope:cycle-reads (born in engine-sql/cycle-reads.ts; pinned by test/engine-parity/collate-belief-cycle-walks.test.ts and tie-break-stale-orphan-edge-downgrade.test.ts)',
+  beliefLedger: 'out-of-scope:belief-ledger (born in engine-sql/belief-ledger.ts; pinned by test/engine-parity/belief-ledger.test.ts)',
   beliefPurge: 'out-of-scope:belief-purge (born in engine-sql/belief-purge.ts; pinned by test/engine-parity/belief-purge-probes.test.ts)',
-  chunkReads: 'out-of-scope:chunk-reads (born in engine-sql/chunk-reads.ts; pinned by test/engine-parity/chunk-reads.test.ts)',
-  notifier: 'out-of-scope:notifier (born in engine-sql/notifier.ts; pinned by test/engine-parity/notifier.test.ts and test/engine-sql-caller-raw-sql-pins.test.ts)',
-  publicationJournal: 'out-of-scope:publication-journal (born in engine-sql/publication-journal.ts; pinned by test/engine-parity/bound-write.test.ts)',
-  writerRelease: 'out-of-scope:writer-release (born in engine-sql/writer-release.ts; pinned by test/engine-parity/writer-release.test.ts)',
-  linkReads: 'out-of-scope:link-reads (born in engine-sql/link-reads.ts; pinned by test/engine-parity/link-reads.test.ts)',
+  beliefPurgeLedger: 'out-of-scope:belief-purge-ledger (born in engine-sql/belief-purge-ledger.ts; pinned by test/belief-purge-ledger-sql-pin.test.ts and test/engine-parity/belief-purge-ledger.test.ts)',
+  factsRepairSites: 'out-of-scope:facts-repair-sites (repair command statements, born in engine-sql/facts-repair.ts; pinned byte-identical by test/facts-repair-sites-sql-pin.test.ts and test/engine-parity/facts-repair-sites.test.ts)',
+  factsDoctorSites: 'out-of-scope:facts-doctor-sites (doctor check statements, born in engine-sql/facts-doctor.ts; pinned byte-identical by test/facts-repair-sites-sql-pin.test.ts and test/engine-parity/facts-repair-sites.test.ts)',
+  factsTrustSites: 'out-of-scope:facts-trust-sites (write-path and capture statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-repair-sites-sql-pin.test.ts and test/engine-parity/facts-repair-sites.test.ts)',
+  factsRestSites: 'out-of-scope:facts-rest-sites (write-path statements, born in engine-sql/facts-trust.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
+  factsRecallSites: 'out-of-scope:facts-recall-sites (recall pool statements, born in engine-sql/facts-recall.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-rest-sites.test.ts)',
+  factsQuotedReads: 'out-of-scope:facts-quoted-reads (quote and slot-history reads, born in engine-sql/facts-recall.ts; pinned byte-identical by test/facts-rest-sites-sql-pin.test.ts and test/engine-parity/facts-quoted.test.ts)',
+  trustWithdrawals: 'out-of-scope:trust-withdrawals (born in engine-sql/trust-withdrawals.ts; pinned by test/engine-parity/trust-withdrawals.test.ts and test/engine-parity/fact-purge-ledger.test.ts)',
+  trustWriteGate: 'out-of-scope:trust-write-gate (born in engine-sql/trust-write-gate.ts; pinned by test/engine-parity/trust-write-gate.test.ts)',
+  versionReasons: 'out-of-scope:version-reasons (born in engine-sql/version-reasons.ts; pinned by test/engine-parity/versions-raw.test.ts)',
+  versionPrune: 'out-of-scope:version-prune (born in engine-sql/version-prune.ts; pinned by test/engine-parity/versions-raw.test.ts)',
+  pageViewDigests: 'out-of-scope:page-view-digests (born in engine-sql/page-view-digests.ts; the statements are the page-window cache\'s text, byte for byte, and test/engine-parity/refusal-blocker-sites.test.ts runs them on every arm)',
   segmentedPurgeWrites: 'out-of-scope:segmented-purge-writes (born in engine-sql/segmented-purge-writes.ts; pinned byte-identical by test/segmented-purge-writes-sql-pin.test.ts and test/engine-parity/segmented-purge-writes.test.ts)',
-  contradictionsCycle: 'out-of-scope:contradictions-cycle (born in engine-sql/contradictions-cycle.ts; pinned byte-identical by test/family-tail-sites-sql-pin.test.ts and test/engine-parity/family-tail-sites.test.ts)',
+  pageRetrievals: 'out-of-scope:page-retrievals (born in engine-sql/pages.ts; pinned by test/engine-parity/pages.test.ts)',
+  trustTierReads: 'out-of-scope:trust-tier-reads (born in engine-sql/trust-tier-reads.ts; pinned by test/engine-parity/trust-tier-reads.test.ts)',
   trustScan: 'out-of-scope:trust-scan (born in engine-sql/trust-scan.ts; pinned by test/engine-parity/trust-tier-reads.test.ts)',
+  openLoops: 'out-of-scope:open-loops (born in engine-sql/open-loops.ts; pinned by test/engine-parity/open-loops.test.ts)',
+  loopMutes: 'out-of-scope:loop-mutes (born in engine-sql/loop-mutes.ts; pinned by test/engine-parity/loop-mutes.test.ts)',
+  sourceArchive: 'out-of-scope:source-archive (born in engine-sql/source-archive.ts; pinned by test/engine-parity/source-archive.test.ts)',
+  decideStore: 'out-of-scope:decide-store (born in engine-sql/decide-store.ts; pinned by test/engine-parity/decide-store.test.ts)',
+  minionJobs: 'out-of-scope:minion-jobs (born in engine-sql/jobs.ts and engine-sql/jobs-queue.ts; pinned by test/engine-parity/jobs.test.ts and jobs-queue.test.ts)',
+  notifier: 'out-of-scope:notifier (born in engine-sql/notifier.ts; pinned by test/engine-parity/notifier.test.ts and test/engine-sql-caller-raw-sql-pins.test.ts)',
+  decideProposals: 'out-of-scope:decide-proposals (born in engine-sql/decide-proposals.ts; pinned by test/engine-parity/decide-proposals.test.ts)',
+  extractTakes: 'out-of-scope:extract-takes (born in engine-sql/takes-reads.ts, engine-sql/trust-fence.ts and engine-sql/belief.ts; the Postgres text is pinned by test/extract-takes-sql-pin.test.ts, the answers by test/engine-parity/extract-takes-reads.test.ts)',
+  refusalSwallowSites: 'out-of-scope:refusal-swallow-sites (born in engine-sql/chunk-reads.ts and remediation-records.ts; pinned by test/refusal-swallow-sites-sql-pin.test.ts and test/engine-parity/refusal-swallow-health.test.ts)',
+  takesReads: 'out-of-scope:takes-reads (born in engine-sql/takes-reads.ts; pinned by test/engine-parity/takes.test.ts, code-eval-salience.test.ts and test/engine-sql-takes-reads.test.ts)',
+  identityDecisions: 'out-of-scope:identity-decisions (duplicate people PR 2, born in engine-sql/identity-decisions.ts; pinned by test/engine-parity/pages.test.ts and test/entity-dedupe-decisions.test.ts)',
+  ownerOnly: 'out-of-scope:owner-only-marks (catalog and trigger DDL, born in engine-sql/owner-only-marks.ts; pinned by test/engine-parity/owner-only-marks.test.ts)',
+  takeProposals: 'out-of-scope:take-proposals (born in engine-sql/take-proposals.ts; pinned by test/engine-parity/take-proposals.test.ts and the propose_takes / takes propose tests)',
+  conceptRebuild: 'out-of-scope:concept-rebuild (born in engine-sql/concept-rebuild.ts; pinned by test/engine-parity/concept-rebuild.test.ts and test/concept-rebuild-*-9653.test.ts)',
+  graduationCatalog: 'out-of-scope:graduation-catalog (catalog reads, born in engine-sql/graduation-catalog.ts; pinned by test/engine-parity/graduation-catalog.test.ts and test/graduation-inventory.test.ts)',
+  purgeSlugStores: 'out-of-scope:purge-slug-stores (born in engine-sql/purge-slug-stores.ts; pinned by test/engine-parity/purge-slug-stores.test.ts and the page purge tests)',
+  extractBookkeeping: 'out-of-scope:extract-bookkeeping (born in engine-sql/extract-bookkeeping.ts; pinned by test/engine-parity/extract-bookkeeping.test.ts and the extract receipt / rollup tests)',
+  calibrationProfiles: 'out-of-scope:calibration-profiles (decide family group B, born in engine-sql/calibration-profiles.ts; pinned by test/engine-parity/calibration-profiles.test.ts)',
+  repairBookkeeping: 'out-of-scope:repair-bookkeeping (statements the repair kinds and doctor checks ran unscoped through executeRaw, born in engine-sql/repair-bookkeeping.ts, managed-sync-orphans.ts, owned-content.ts, op-checkpoint.ts, write-misc.ts, repair-page-reads.ts, alias-orphans.ts, repair-page-scans.ts and repair-plan-scans.ts; pinned by test/engine-parity/repair-bookkeeping.test.ts, repair-runner.test.ts, repair-source-reads.test.ts, repair-page-reads.test.ts, repair-aliases.test.ts, repair-page-scans.test.ts and repair-plan-scans.test.ts)',
+  repairTakesTimeline: 'out-of-scope:repair-takes-timeline (the take-supersession, timeline-family and conversation-labels repair reads, born in engine-sql/takes-reads.ts, engine-sql/timeline-repair-reads.ts and engine-sql/label-repair-reads.ts; pinned by test/engine-parity/repair-takes-timeline.test.ts)',
+  repairHistoryKinds: 'out-of-scope:repair-history-kinds (the batch 6a history repair reads and writes, born in engine-sql/version-reasons.ts, overwrite-reads.ts, takes-reads.ts, fact-text-repair.ts, atom-restore-reads.ts and moved-page-reads.ts; pinned by test/engine-parity/repair-history-kinds.test.ts)',
+  twinMergeMoves: 'out-of-scope:twin-merge-moves (the batch 6b twin-merge moves, born in engine-sql/twin-merge-moves.ts, and the rename alias, born in engine-sql/rename-alias-rows.ts; pinned by test/engine-parity/repair-twin-merge.test.ts)',
+  secretStore: 'out-of-scope:secret-store (the batch 6c secret store and secret-spans page-store statements, born in engine-sql/secret-store.ts, secret-spans-rows.ts and page-projection-queue.ts; pinned by test/engine-parity/repair-secret-spans.test.ts and test/secret-store*.test.ts)',
+  embedStale: 'out-of-scope:embed-stale (the embedStalePages and provenance stamp reads, born in engine-sql/page-spend.ts and engine-sql/embedding-provenance.ts; pinned by test/embed-stale-sql-pin.test.ts and test/engine-parity/repair-secret-spans.test.ts)',
+  budgetLedgerWrites: 'out-of-scope:budget-ledger-writes (the batch 9 daily budget ledger writes, born in engine-sql/budget-ledger-writes.ts; pinned by test/engine-parity/budget-ledger-writes.test.ts)',
+  soakCounters: 'out-of-scope:soak-counters (the soak counters write moved from persistence/soak-counters.ts, born in engine-sql/soak-counters.ts; pinned by test/engine-sql-caller-raw-sql-pins.test.ts and test/engine-parity/soak-counter-writes.test.ts)',
+  fenceRepairRecords: 'out-of-scope:fence-repair-records (the batch 9 fence repair bookkeeping, born in engine-sql/fence-repair-records.ts; pinned by test/engine-parity/repair-fence-records.test.ts and jobs-status.test.ts)',
+  segmentedMirrorEffects: 'out-of-scope:segmented-mirror-effects (the batch 9 segmented-mirror statements, born in engine-sql/segmented-mirror-effects.ts; pinned by test/engine-parity/segmented-mirror-effects.test.ts)',
+  repairGenerationKinds: 'out-of-scope:repair-generation-kinds (the batch 7 generation repair reads, born in engine-sql/lost-fence-reads.ts and stale-atom-reads.ts; pinned by test/engine-parity/repair-generation-kinds.test.ts)',
+  pageFenceWrites: 'out-of-scope:page-fence-writes (a page publication\'s fence projection and fence guard, tier-only row changes and the unwithdrawn-facts page body read, born in engine-sql/fence-projection.ts, trust-fence.ts, row-tier.ts and unwithdrawn-restore.ts; pinned by test/engine-parity/page-fence-writes.test.ts)',
+  embedStaleWork: 'out-of-scope:embed-stale-work (born in engine-sql/embed-stale-work.ts and engine-sql/embedding-provenance.ts; pinned by test/engine-parity/embed-stale-work.test.ts)',
+  doctorTallies: 'out-of-scope:doctor-tallies (counts doctor checks ran through executeRaw inside a catch that hid a Rust refusal, born in engine-sql/doctor-tallies.ts; pinned by test/engine-parity/refusal-swallow-sites.test.ts)',
+  engineMigration: 'out-of-scope:engine-migration (the reads gbrain migrate --engine copies a brain with, born in engine-sql/engine-migration.ts; pinned by test/engine-parity/migrate-engine-source.test.ts)',
+  factsConversation: 'out-of-scope:facts-conversation (born in engine-sql/facts-conversation.ts; pinned by test/engine-parity/facts-conversation-sites.test.ts and test/facts-conversation-sites-sql-pin.test.ts)',
+  memoryMutationReads: 'out-of-scope:memory-mutation-reads (born in engine-sql/memory-mutation-reads.ts; pinned by test/engine-parity/memory-mutation-reads.test.ts and test/memory-mutation-reads-sql-pin.test.ts)',
+  withdrawalDiscovery: 'out-of-scope:withdrawal-discovery (born in engine-sql/withdrawal-discovery.ts; pinned by test/engine-parity/withdrawal-discovery-reads.test.ts and test/withdrawal-discovery-reads-sql-pin.test.ts)',
+  withdrawalPages: 'out-of-scope:withdrawal-pages (born in engine-sql/withdrawal-pages.ts; pinned by test/engine-parity/withdrawal-forget.test.ts and test/withdrawal-pages-sql-pin.test.ts)',
+  withdrawalFence: 'out-of-scope:withdrawal-fence (born in engine-sql/withdrawal-fence.ts; pinned by test/engine-parity/withdrawal-fence.test.ts and test/withdrawal-fence-sql-pin.test.ts)',
+  questionReads: 'out-of-scope:question-reads (the pinned-question reads, born in engine-sql/question-reads.ts; pinned by test/question-reads-sql-pin.test.ts and test/engine-parity/question-reads.test.ts)',
 } as const;
 
 export const DOMAIN_OF: Record<string, string> = {
-  'abortPurgedStagings': OOS.factPurgeSites,
-  'addPersistenceCounters': OOS.writerRelease,
-  'bumpSourcePurgeEpoch': OOS.beliefPurge,
-  'chunkRead': OOS.helper,
-  'clearChunkVectors': OOS.projectionRebuild,
-  'clearUnkeptChunkVectors': OOS.projectionRebuild,
-  'countFactFingerprintLeftovers': OOS.factsPurge,
-  'countLegacyDerivedPages': OOS.factsPurgeSites,
-  'countPendingTextChunks': OOS.projectionRebuild,
-  'countPurgeFingerprintResidue': OOS.factsPurgeSites,
-  'countPurgeReviewRows': OOS.factPurgeSites,
-  'countPurgeVersionsCarryingClaim': OOS.factPurgeSites,
+  'listGraduationPendingRequests': OOS.callerRawSql,
+  'listGraduationTopologyRecoveries': OOS.callerRawSql,
+  'listGraduationEffectRecoveries': OOS.callerRawSql,
+  'listForeignHostBindings': OOS.callerRawSql,
+  'hasOAuthBoundSourceColumn': OOS.callerRawSql,
+  'listDanglingOAuthClients': OOS.callerRawSql,
+  'listPreviewHashCheckpoints': OOS.callerRawSql,
+  'readSourcePurgeEpoch': OOS.callerRawSql,
+  'listCorePageRows': OOS.trustTierReads,
+  'listPendingCoreEditNotices': OOS.trustTierReads,
+  'listTrustScanRows': OOS.trustTierReads,
   'countUnscannedTrustRows': OOS.trustTierReads,
-  'deactivateDerivedTakes': OOS.factsRestSites,
-  'deletePageViewDigests': OOS.factPurgeSites,
-  'deleteProjectionJob': OOS.journal,
-  'deletePurgeTakeProposals': OOS.factPurgeSites,
-  'deletePurgedStagingParts': OOS.factPurgeSites,
-  'deleteRewrittenSegmentDerivations': OOS.segmentedPurgeWrites,
-  'deleteUnkeptChunks': OOS.projectionRebuild,
-  'deleteUnreferencedPurgedTexts': OOS.factPurgeSites,
-  'endBeliefLifetime': OOS.beliefLedger,
-  'expireDerivedFacts': OOS.factsRestSites,
-  'findPurgeBlockedPublication': OOS.factPurgeSites,
-  'findTopologyChanges': OOS.journal,
-  'hasBeliefEvents': OOS.beliefPurge,
-  'hasCompanyBrainReceipt': OOS.cliReadsImport,
-  'hasDrainableProjectionJob': OOS.projectionRebuild,
-  'hasNotifierCoverage': OOS.notifier,
-  'hasPersistenceTable': OOS.connectGate,
-  'hasUnsealedPages': OOS.chunkReads,
-  'insertBeliefEvents': OOS.beliefLedger,
-  'insertFactWithdrawal': OOS.trustWithdrawals,
-  'insertHoldingPagePurges': OOS.factPurgeSites,
-  'insertPurgeEffects': OOS.factPurgeSites,
-  'isDeferredReplacementHeld': OOS.projectionRebuild,
-  'linkRead': OOS.helper,
-  'listAmendmentsNotApplied': OOS.trustTierReads,
-  'listBeliefEventsForPurgeProbe': OOS.factsPurgeSites,
+  'readTrustScanCursor': OOS.trustScan,
+  'writeTrustScanCursor': OOS.trustScan,
   'listClaimPendingSourceIds': OOS.trustScan,
-  'listCorePageRows': OOS.trustTierReads,
-  'listDerivedRows': OOS.factsRestSites,
-  'listFactContextsForPurgeProbe': OOS.factsPurgeSites,
-  'listHeldFenceCells': OOS.cliReadsOps,
-  'listLiveChunksByIds': OOS.contradictionsCycle,
-  'listLiveTakesByIds': OOS.contradictionsCycle,
-  'listManagedRootBindings': OOS.connectGate,
-  'listNearestFactsForPurge': OOS.factsPurgeSites,
-  'listPageChangeReasons': OOS.factsPurgeSites,
-  'listPageGitEffectsForStrip': OOS.factsPurgeSites,
-  'listPageProseHits': OOS.factsPurgeSites,
+  'readTrustScanCeilings': OOS.trustScan,
+  'readBeliefHistoryRows': OOS.trustTierReads,
+  'listVisibleBeliefLifetimes': OOS.trustTierReads,
+  'listVersionTrustTiers': OOS.trustTierReads,
+  'listVersionReasonWriters': OOS.trustTierReads,
   'listPageRefsByIds': OOS.trustTierReads,
-  'listPageSourcePathsForPurge': OOS.factsPurgeSites,
+  'listPageQuoteTiers': OOS.trustTierReads,
   'listPageTrustTiersByKey': OOS.trustTierReads,
-  'listPurgeStreamSlugs': OOS.factPurgeSites,
-  'listPurgedPageRevisions': OOS.factPurgeSites,
-  'listPurgedTakeRows': OOS.trustWithdrawals,
-  'listRequestsHoldingStagings': OOS.factsPurgePlan,
-  'listRequestsRecordingReasons': OOS.factsPurgeSites,
-  'listSegmentedPageBodies': OOS.factsPurgeSites,
-  'listSegmentedVersionBodies': OOS.factsPurgeSites,
-  'listSegmentedVersionsForPurge': OOS.factPurgeSites,
-  'listStaleChunkVectors': OOS.projectionRebuild,
-  'listTrustScanRows': OOS.trustTierReads,
-  'listValidTimeIdentities': OOS.trustTierReads,
-  'listVisibleBeliefLifetimes': OOS.trustTierReads,
   'lockLivePagesByKey': OOS.trustTierReads,
-  'markNeedsRederive': OOS.factsRestSites,
-  'pageAwaitsRederive': OOS.trustTierReads,
+  'listValidTimeIdentities': OOS.trustTierReads,
   'pickValidTimeEdition': OOS.trustTierReads,
-  'publicationJournalStore': OOS.publicationJournal,
-  'purgeCalibrationProfilesByWave': OOS.calibrationProfiles,
-  'queuePageProjectionJob': OOS.projectionRebuild,
-  'readAccessMembers': OOS.callerRawSql,
-  'readAdmissionRate': OOS.journal,
-  'readBeliefFactsById': OOS.beliefLedger,
-  'readBeliefHistoryRows': OOS.trustTierReads,
-  'readCapacityForecastInputs': OOS.journal,
-  'readChunkKeepState': OOS.projectionRebuild,
-  'readChunkRowsFingerprint': OOS.projectionRebuild,
-  'readCursorEdition': OOS.trustTierReads,
-  'readDeletePageRequest': OOS.factsPurgeSites,
-  'readFenceOverlayRows': OOS.cliReadsOps,
-  'readJournalLimitRows': OOS.journal,
-  'readLinkContextMatches': OOS.linkReads,
-  'readLinkContextOriginPages': OOS.linkReads,
-  'readLiveStoredBody': OOS.factsCycleSites,
-  'readNotifierStatusRows': OOS.notifier,
-  'readOpenBeliefLifetimes': OOS.beliefLedger,
-  'readOwnerHostBinding': OOS.journal,
-  'readPageOrigin': OOS.writeGuards,
+  'listAmendmentsNotApplied': OOS.trustTierReads,
   'readPageVersionEdition': OOS.trustTierReads,
-  'readProjectionHead': OOS.projectionRebuild,
-  'readPurgeReceiptSourcePath': OOS.factsPurgeSites,
-  'readRowTrustRows': OOS.cliReadsImport,
-  'readSourceIncarnation': OOS.cliReadsImport,
-  'readSourcePurgeEpoch': OOS.callerRawSql,
+  'readCursorEdition': OOS.trustTierReads,
+  'pageAwaitsRederive': OOS.trustTierReads,
+  'readLatestVersionId': OOS.versionReasons,
+  'readLatestVersionIdAtTier': OOS.versionReasons,
+  'stampVersionChangeReason': OOS.versionReasons,
+  'lockBodyStagingState': OOS.segmentedPurgeWrites, 'deleteUnstagedSegmentChunks': OOS.segmentedPurgeWrites,
+  'deleteRewrittenSegmentDerivations': OOS.segmentedPurgeWrites, 'listPurgeVersionBodies': OOS.segmentedPurgeWrites,
+  'readPageViewDigest': OOS.pageViewDigests, 'writePageViewDigest': OOS.pageViewDigests,
+  'readSourceWriteRow': OOS.memoryMutationReads,
+  'readSourceLocalPath': OOS.memoryMutationReads,
+  'readFactEntitySlug': OOS.memoryMutationReads,
+  'hasLiveFileBackedPage': OOS.memoryMutationReads,
+  'factReadableUnder': OOS.memoryMutationReads,
+  'readRemoteForgetTier': OOS.memoryMutationReads,
+  'readForgetTarget': OOS.memoryMutationReads,
+  'isFactEntityUnbacked': OOS.memoryMutationReads,
+  'readLinkedFactCopies': OOS.memoryMutationReads,
+  'hasHiddenFactCopy': OOS.memoryMutationReads,
+  'ownerReachesFact': OOS.memoryMutationReads,
+  'readFactWithdrawalClaim': OOS.memoryMutationReads,
+  'readWithdrawalDiscovery': OOS.withdrawalDiscovery,
+  'listSegmentedPages': OOS.withdrawalPages,
+  'invalidateWithdrawnPages': OOS.withdrawalPages,
+  'hasWithdrawnFenceClaim': OOS.withdrawalFence,
+  'closeOpenLoop': OOS.openLoops,
+  'listOpenLoops': OOS.openLoops,
+  'countOpenLoopsByCounterpartyEmail': OOS.openLoops,
+  'upsertOpenLoop': OOS.openLoops,
+  'readBeliefTombstones': OOS.beliefLedger, 'readBeliefRedactions': OOS.beliefLedger, 'readLegacyClaimFingerprints': OOS.beliefLedger, 'readLegacyBeliefTombstones': OOS.beliefLedger, 'readLatestBeliefCoverage': OOS.beliefLedger, 'hasBeliefBaseline': OOS.beliefLedger, 'listBeliefBaselinePending': OOS.beliefLedger, 'countBeliefBaselineSlugs': OOS.beliefLedger,
+  'listBeliefDriftCandidates': OOS.beliefLedger, 'readNewestBeliefEvent': OOS.beliefLedger,
+  'readCycleListingInstant': OOS.cycleReads, 'listSourceChangedPagesAfter': OOS.cycleReads, 'listOrphanLifetimes': OOS.cycleReads,
+  'insertBeliefRedaction': OOS.beliefLedger, 'releaseBeliefRedactions': OOS.beliefLedger, 'insertBeliefEvents': OOS.beliefLedger, 'markBeliefCommits': OOS.beliefLedger, 'readOpenBeliefLifetimes': OOS.beliefLedger, 'endBeliefLifetime': OOS.beliefLedger,
+  'mintBeliefLifetime': OOS.beliefLedger, 'renameBeliefLifetime': OOS.beliefLedger, 'readMovedBeliefLifetimes': OOS.beliefLedger, 'readBeliefStateRows': OOS.beliefLedger, 'readBeliefFactsById': OOS.beliefLedger, 'bumpSourcePurgeEpoch': OOS.beliefPurge,
+  'listDerivedStreamSlugs': OOS.beliefPurgeLedger, 'listMissingPreimages': OOS.beliefPurgeLedger, 'redactPurgedBeliefKeys': OOS.beliefPurgeLedger, 'listBeliefCarrierEvents': OOS.beliefPurgeLedger, 'readBeliefEventValue': OOS.beliefPurgeLedger, 'rewriteBeliefEventFields': OOS.beliefPurgeLedger, 'rechainBeliefPriorHash': OOS.beliefPurgeLedger, 'listBeliefQuotingRows': OOS.beliefPurgeLedger, 'listPageBeliefLifetimes': OOS.beliefPurgeLedger, 'listPagePurgeLiveClaims': OOS.beliefPurgeLedger, 'listPageVersionFenceBodies': OOS.beliefPurgeLedger, 'listLifetimeClaimEvents': OOS.beliefPurgeLedger, 'listPurgeCarrierVersions': OOS.beliefPurgeLedger, 'listKnownBeliefSubjectKeys': OOS.beliefPurgeLedger,
+  'hasBeliefEvents': OOS.beliefPurge, 'registerPurgeRedaction': OOS.beliefPurge, 'releasePurgeRedactionsForField': OOS.beliefPurge, 'replayPagePurges': OOS.beliefPurge, 'readPurgeReplaySchema': OOS.beliefPurge, 'addLoopSuppression': OOS.loopMutes,
+  'removeLoopSuppression': OOS.loopMutes, 'listLoopSuppressions': OOS.loopMutes, 'listMuteRecheckThreads': OOS.loopMutes, 'closeMutedLoops': OOS.loopMutes, 'requeueMutedLoops': OOS.loopMutes, 'closeThreadLoops': OOS.loopMutes,
+  'settleMuteRecheck': OOS.loopMutes, 'archiveSource': OOS.sourceArchive, 'restoreArchivedSource': OOS.sourceArchive, 'listArchivedSourceRows': OOS.sourceArchive, 'listExpiredArchivedSources': OOS.sourceArchive, 'listUnverifiedArchivedSourceIds': OOS.sourceArchive,
+  'listSourceOAuthClients': OOS.sourceArchive,
+  'hasCoveringFactWithdrawal': OOS.trustWithdrawals,
+  'hasFactWithdrawalForSubject': OOS.trustWithdrawals,
+  'insertFactWithdrawal': OOS.trustWithdrawals,
+  'isFactWithdrawn': OOS.trustWithdrawals,
+  'isFactPurged': OOS.trustWithdrawals,
+  'listFactWithdrawalDates': OOS.trustWithdrawals,
+  'listFactWithdrawalKeys': OOS.trustWithdrawals,
+  'readFactCacheWatermark': OOS.trustWithdrawals,
+  'readTrustGeneration': OOS.trustWithdrawals,
+  'moveFactWithdrawalSubject': OOS.trustWithdrawals,
   'readSourcePurgeFlags': OOS.trustWithdrawals,
-  'readStoredConfigValue': OOS.callerRawSql,
-  'readTrustScanCeilings': OOS.trustScan,
-  'readTrustScanCursor': OOS.trustScan,
-  'readWorktreeManifest': OOS.writerAdmin,
-  'readWriteRequestsByRequestIds': OOS.journal,
-  'rearmLinksEffects': OOS.remoteLinks,
-  'redactVersionChangeReasons': OOS.factPurgeSites,
-  'releaseDeferredReplacementClaim': OOS.projectionRebuild,
-  'releaseUnpublishedClaim': OOS.journal,
-  'renewDeferredReplacementClaim': OOS.projectionRebuild,
-  'sealImportedPage': OOS.writeGuards,
-  'setProjectionChunkerVersion': OOS.projectionRebuild,
-  'setPurgeVersionBody': OOS.factPurgeSites,
-  'setWriteContext': OOS.importGuards,
-  'softDeleteDerivedPages': OOS.factsRestSites,
-  'storeSegmentDerivationsIfLive': OOS.callerRawSql,
-  'upsertPageWriteGateReceipt': OOS.trustWriteGate,
-  'vacuumPurgedTables': OOS.factsPurgeSites,
-  'writeTrustScanCursor': OOS.trustScan,
-  'aliasFanoutRead': OOS.helper,
-  'beginSnapshotRead': OOS.importGuards,
-  'cliReads': OOS.helper,
-  'compactTerminalIntent': OOS.journal,
-  'completeEffectRow': OOS.effectWorker,
-  'completeWriteRow': OOS.journal,
-  'configRead': OOS.helper,
-  'countPagePurgeTombstones': OOS.factsPurgeSites,
-  'countPurgeProbe': OOS.factsPurgePlan,
-  'declarePersistence': OOS.persistenceDeclaration,
-  'deleteOpCheckpoint': OOS.writeMisc,
-  'deleteOwnedLinks': OOS.remoteLinks,
-  'deletePurgeDecideProposals': OOS.factPurgeSites,
-  'deletePurgeReviewProposals': OOS.factPurgeSites,
-  'deletePurgeReviewQueue': OOS.factPurgeSites,
-  'directRawSql': OOS.helper,
-  'engineSqlRead': OOS.helper,
-  'failEffectRow': OOS.effectWorker,
-  'findTakeId': OOS.extractTakes,
-  'getLatestCalibrationProfile': OOS.calibrationProfiles,
-  'getTrustProposal': OOS.trustProposals,
+  'listPurgedTakeRows': OOS.trustWithdrawals,
+  'lockFactForWithdrawal': OOS.trustWithdrawals,
+  'queueWithdrawalReview': OOS.trustWithdrawals,
+  'listSegmentedPagesBySlug': OOS.trustWithdrawals,
+  'bumpWithdrawnPageRevisions': OOS.trustWithdrawals,
+  'readPageRevisions': OOS.trustWithdrawals,
+  'appendFactForgetReason': OOS.trustWithdrawals,
+  'readFactWithdrawnRow': OOS.trustWithdrawals,
+  'readFactWithdrawnBacking': OOS.trustWithdrawals,
+  'decideWriteGateHold': OOS.trustWriteGate,
+  'deleteStalePageWriteGateReceipts': OOS.trustWriteGate,
+  'deleteStaleWriteGateReceipts': OOS.trustWriteGate,
   'getWriteGateHoldRow': OOS.trustWriteGate,
-  'insertCalibrationProfile': OOS.calibrationProfiles,
-  'insertFactPurge': OOS.factsPurge,
-  'insertPublicationEffects': OOS.journal,
-  'insertTakePurge': OOS.factPurgeSites,
-  'insertTrustProposal': OOS.trustProposals,
-  'insertWriteRequest': OOS.journal,
-  'installChunkEmbeddings': OOS.embeddingInstall,
-  'isFactPurged': OOS.trustWithdrawals,
-  'listFactProvenance': OOS.callerRawSql,
-  'listGuestSourceIds': OOS.cliReadsImport,
-  'listPurgeEffects': OOS.factsPurgeSites,
-  'listPurgeProbeItems': OOS.factsPurgePlan,
-  'listSlotRows': OOS.factsRecallSites,
-  'listSlugAliases': OOS.callerRawSql,
-  'listTrustProposals': OOS.trustProposals,
   'listWriteGateHoldRows': OOS.trustWriteGate,
   'listWriteGateReceiptsFor': OOS.trustWriteGate,
-  'loadPurgeTarget': OOS.factsPurge,
-  'lockEffectClaimRow': OOS.embeddingInstall,
-  'lockEffectGuard': OOS.effectWorker,
-  'lockEmbeddingSwitch': OOS.embeddingInstall,
-  'lockPersistenceCounters': OOS.journal,
-  'lockSourceRow': 'sources',
-  'lockWriteRequest': OOS.journal,
-  'lockWriteRequestsById': OOS.journal,
-  'markBeliefCommits': OOS.beliefLedger,
-  'openPageEmbeddingHold': OOS.pageEmbeddingBudget,
-  'ownRawRead': OOS.helper,
-  'probePurgeDerivations': OOS.factsPurgeSites,
-  'readAccessTokenWriteGrant': OOS.journal,
-  'readAudiencePrincipals': OOS.callerRawSql,
-  'readBeliefStateRows': OOS.beliefLedger,
-  'readCounterRows': OOS.journal,
-  'readEmbeddingCompletion': OOS.embeddingInstall,
-  'readFolderAccess': OOS.callerRawSql,
-  'readLinkTargetPages': OOS.remoteLinks,
-  'readLinkedMember': OOS.callerRawSql,
-  'readLiveMember': OOS.callerRawSql,
-  'readLivePageIdBySlug': OOS.extractTakes,
-  'readMayActFor': OOS.callerRawSql,
-  'readOAuthClientWriteGrant': OOS.journal,
-  'readOauthClient': OOS.minionJobs,
-  'readOwnedLinks': OOS.remoteLinks,
-  'readOwnerOnlySourceConfig': OOS.callerRawSql,
-  'readOwnerOnlySourcesPresent': OOS.callerRawSql,
-  'readPageEmbeddingBudget': OOS.pageEmbeddingBudget,
-  'readPageIndexingState': OOS.writeGuards,
-  'readPageTrustRows': OOS.cliReadsImport,
-  'readReflexLiveKeys': OOS.callerRawSql,
-  'readReflexPages': OOS.callerRawSql,
-  'readRequestEffects': OOS.effectScans,
-  'readScopeSourceConfigs': OOS.callerRawSql,
-  'readSegmentedEmbedPage': OOS.pageBody,
-  'readSegmentedGateEvidence': OOS.writerVersions,
-  'readSourceMembership': OOS.journal,
-  'readSourceRow': 'sources',
-  'readWriteRequest': OOS.journal,
-  'readWriteRequestById': OOS.journal,
-  'readWriteVisibilityProbe': OOS.pageVisibility,
- 
-  'readWriterSlugFence': OOS.pageVisibility,
-  'recordPageEmbeddingHold': OOS.pageEmbeddingBudget,
-  'releasePageEmbeddingLease': OOS.cycleLocks,
-  'renewEffectClaim': OOS.effectWorker,
-  'renewPageEmbeddingLease': OOS.cycleLocks,
-  'renewWriteClaim': OOS.journal,
-  'requireSynchronousCommit': OOS.persistenceDeclaration,
-  'reservePageEmbedding': OOS.pageEmbeddingBudget,
-  'setEffectTransactionLimits': OOS.remoteLinks,
-  'setPurgeProbeTimeout': OOS.factsPurgeSites,
-  'settlePageEmbeddingReservation': OOS.pageEmbeddingBudget,
-  'shareLockWriteCredential': OOS.journal,
-  'stampWriteClaim': OOS.journal,
-  'takePageEmbeddingLease': OOS.cycleLocks,
-  'upsertPagePurges': OOS.factsPurge,
+  'upsertPageWriteGateReceipt': OOS.trustWriteGate,
   'upsertWriteGateHold': OOS.trustWriteGate,
   'upsertWriteGateReceipt': OOS.trustWriteGate,
-  'worktreeClaimStore': OOS.worktreeClaim,
-  'writerAdminStore': OOS.writerAdmin,
-  'resolveCaseSensitiveAliases': OOS.aliasFanoutReads,
-  'readPageTitle': OOS.aliasFanoutReads,
-  'readPageAliasRows': OOS.aliasFanoutReads,
-  'readEntityAliasRows': OOS.aliasFanoutReads,
+  'listTrustAllowRuleRows': OOS.trustWriteGate,
+  'addTrustAllowRule': OOS.trustWriteGate,
+  'removeTrustAllowRule': OOS.trustWriteGate,
+  'readTrustAllowRule': OOS.trustWriteGate,
+  // Group 5 facts statements, the minion queue and the raw transaction seam (merged into rust-engine/cli-members).
+  'assertCycleLease': OOS.cycleLocks,
+  'closedLoopWithActiveFact': OOS.factsRepair,
+  'countAtomFacts': OOS.factsDoctor,
+  'countDerivedFactTaint': OOS.factsTrust,
+  'countFactEmbeddingCoverage': OOS.factsDoctor,
+  'countStaleFactEmbeddings': OOS.factsDoctor,
+  'readStaleFactEmbeddingCensus': OOS.factsDoctor,
+  'listStaleFactEmbeddingBatch': OOS.factsDoctor,
+  'installFactEmbeddings': OOS.factsDoctor,
+  'readChunkVectorColumn': OOS.embeddingCatalog,
+  'readEmbeddingColumnTypmod': OOS.callerRawSql,
+  'readEmbeddingSignatureCensus': OOS.callerRawSql,
+  'countUnembeddedLiveFacts': OOS.callerRawSql,
+  'countSynopsisTierPages': OOS.callerRawSql,
+  'countEmbedSkipNullChunks': OOS.callerRawSql,
+  'readFalseStampedChunkCounts': OOS.callerRawSql,
+  'readEmbeddingIdentity': OOS.embeddingCatalog,
+  'listEmbeddingStores': OOS.embeddingCatalog,
+  'hasStoredVectors': OOS.embeddingCatalog,
+  'countChunkVectorCoverage': OOS.embeddingCatalog,
+  'readChunkColumnTypes': OOS.embeddingCatalog,
+  'countChunkColumnCoverage': OOS.embeddingCatalog,
+  'hasChunkImageVectors': OOS.embeddingCatalog,
+  'countPageChildOrphans': OOS.doctorReads,
+  'listSchemaPackSourceOverrides': OOS.doctorReads,
+  'countContextualCoverage': OOS.doctorReads,
+  'countAbandonedTakes': OOS.doctorReads,
+  'countAppliedTakeGrades': OOS.doctorReads,
+  'readIgnoredPrivacyLabelCounts': OOS.doctorDerived,
+  'countSafeIndexPending': OOS.doctorDerived,
+  'countCredentialProjectionPending': OOS.doctorDerived,
+  'countPagesByTypeAndOwner': OOS.doctorDerived,
+  'listRecordedTombstones': OOS.doctorDerived,
+  'countDerivedVisibility': OOS.doctorDerived,
+  'listUntiledSegmentedPageRows': OOS.doctorDerived,
+  'listTimelineHistoryBatch': OOS.doctorDerived,
+  'readPageCompiledTruths': OOS.doctorDerived,
+  'readEmbeddingBacklogAge': OOS.doctorDerived,
+  'readEmbedBacklogRows': OOS.doctorDerived,
+  'listBudgetLimitedRows': OOS.doctorDerived,
+  'readBudgetHoldAge': OOS.doctorDerived,
+  'listImageAssetFiles': OOS.doctorDerived,
+  'listAmbiguousExtractionInputs': OOS.doctorDerived,
+  'listExtractionInputReceipts': OOS.doctorDerived,
+  'listUnpricedDerivationModels': OOS.doctorDerived,
+  'listRestorableAtomRetirements': OOS.doctorDerived,
+  'countLedgerCoveredAtomRetirements': OOS.doctorDerived,
+  'listLiveGenerationRetirements': OOS.doctorDerived,
+  'listHeldGenerations': OOS.doctorDerived,
+  'listOrphanGenerationCandidates': OOS.doctorDerived,
+  'listOntologyFactCandidates': OOS.doctorDerived,
+  'readAtomProvenanceCounts': OOS.doctorDerived,
+  'listBodyRecheckGroups': OOS.doctorDerived,
+  'countReusedManagedAtoms': OOS.doctorDerived,
+  'readBodyRecheckPage': OOS.doctorDerived,
+  'listBodyRecheckVersions': OOS.doctorDerived,
+  'readExtractRollup7d': OOS.doctorDerived,
+  'readExtractKindRollup7d': OOS.doctorDerived,
+  'listRecordedHaltReasons7d': OOS.doctorDerived,
+  'listCapacityCounters': OOS.doctorPersistence,
+  'listOutstandingHolders': OOS.doctorPersistence,
+  'countPersistenceRequestRows': OOS.doctorPersistence,
+  'listLifetimeCounters': OOS.doctorPersistence,
+  'readAdmissionSample': OOS.doctorPersistence,
+  'listRunningRequestStalls': OOS.doctorPersistence,
+  'readLiveConsumerSummary': OOS.doctorPersistence,
+  'readCounterDrift': OOS.doctorPersistence,
+  'readMaxRequestSequence': OOS.doctorPersistence,
+  'listRefusalBreakerRows': OOS.doctorPersistence,
+  'listRecentDriftReceiptSlugs': OOS.doctorPersistence,
+  'listOlderDriftReceiptSlugs': OOS.doctorPersistence,
+  'readPublicationRefusals': OOS.doctorPersistence,
+  'countParkedEffects': OOS.doctorPersistence,
+  'listParkedEffects': OOS.doctorPersistence,
+  'listGitPushHoldRows': OOS.doctorPersistence,
+  'listStalledCatchupRows': OOS.doctorPersistence,
+  'listParkedGroupRows': OOS.doctorPersistence,
+  'readStaleEmbeddingCounts': OOS.doctorPersistence,
+  'listStaleEmbeddingEffects': OOS.doctorPersistence,
+  'listOrphanBindingRows': OOS.doctorPersistence,
+  'readRequestIndexStates': OOS.doctorPersistence,
+  'readPersistenceBrainIdText': OOS.doctorPersistence,
+  'listWorktreeIds': OOS.doctorPersistence,
+  'listManagedRoots': OOS.doctorPersistence,
+  'listUnboundSourcePages': OOS.doctorPersistence,
+  'listRecentWriterVersions': OOS.doctorPersistence,
+  'listRecentPurgeRequests': OOS.doctorPersistence,
+  'listStuckWorktreeRefreshes': OOS.doctorPersistence,
+  'listSourceBindingsForMovement': OOS.doctorPersistence,
+  'listRunningClaimOwners': OOS.doctorPersistence,
+  'listOwnerBindings': OOS.doctorPersistence,
+  'listConsumerOwners': OOS.doctorPersistence,
+  'listOverwriteCandidates': OOS.doctorPersistence,
+  'listCallerRefusalRows': OOS.doctorPersistence,
+  'countCompactedCallerRefusals': OOS.doctorPersistence,
+  'listLocalEditAdoptions': OOS.doctorPersistence,
+  'listDerivationPurgeSweeps': OOS.doctorPersistence,
+  'listOversizedPages': OOS.doctorPages,
+  'listScraperJunkCandidates': OOS.doctorPages,
+  'countMarkedPages': OOS.doctorPages,
+  'countOversizedCorePages': OOS.doctorPages,
+  'readRawProvenanceGaps': OOS.doctorPages,
+  'countUnverifiedExtractions': OOS.doctorPages,
+  'listContentHashDuplicates': OOS.doctorPages,
+  'countTranscriptImportPages': OOS.doctorPages,
+  'countPageRows': OOS.doctorPages,
+  'countPagesBySlugPrefix': OOS.doctorPages,
+  'countLivePages': OOS.doctorPages,
+  'readOldestPageCreatedAt': OOS.doctorPages,
+  'countPageTrustTiers': OOS.doctorPages,
+  'countPagesWithMentionLinks': OOS.doctorPages,
+  'countImageModalityMismatches': OOS.doctorPages,
+  'readImagePageCoverage': OOS.doctorPages,
+  'listFactsPageBodies': OOS.doctorPages,
+  'listBracketPathPages': OOS.doctorPages,
+  'listSlugPathCandidates': OOS.doctorPages,
+  'probeSlugSources': OOS.doctorPages,
+  'listOrphanedAliasCounts': OOS.doctorSearch,
+  'readSoftDeletedAliasCounts': OOS.doctorSearch,
+  'listPageTypePairs': OOS.doctorSearch,
+  'listTruncatedMarkdownBodies': OOS.doctorSearch,
+  'countSegmentedMarkdownBodies': OOS.doctorSearch,
+  'listRecentPageBodies': OOS.doctorSearch,
+  'countSegmentedRecentPages': OOS.doctorSearch,
+  'countPagesHiddenByPrefix': OOS.doctorSearch,
+  'listGitImageHoldCounts': OOS.doctorSearch,
+  'readProjectionBacklog': OOS.doctorSearch,
+  'countAtomExtractionBacklog': OOS.doctorSearch,
+  'listAtomBacklogSourceIds': OOS.doctorSearch,
+
+  'isAccessStateUnreadable': OOS.doctorAcc,
+  'listRawOnlyRules': OOS.doctorAcc,
+  'listAudienceMemberIds': OOS.doctorAcc,
+  'listLabelledOnlyMemberIds': OOS.doctorAcc,
+  'listAccessMemberRows': OOS.doctorAcc,
+  'listAccessMemberStatuses': OOS.callerRawSql, 'listAccessGroupMemberships': OOS.callerRawSql, 'listPagesReadByNobody': OOS.callerRawSql,
+  'listRulePagesReadByNobody': OOS.callerRawSql, 'listGoogleSourceMembers': OOS.callerRawSql, 'listOwnerMemberLinks': OOS.callerRawSql,
+  'listSourceOwnerRecordRows': OOS.callerRawSql, 'listSourceBoundMemberIds': OOS.callerRawSql, 'listActiveDerivedOwnerEntities': OOS.callerRawSql,
+  'listAttestCredentialRows': OOS.doctorAcc,
+  'listActiveAccessTokenRows': OOS.doctorAcc,
+  'listActiveOauthClientRows': OOS.doctorAcc,
+  'listOauthClientAuthShapes': OOS.doctorAcc,
+  'listDanglingFederatedReads': OOS.doctorAcc,
+  'listOrphanWorkspaceSources': OOS.doctorAcc,
+  'listPrivilegedDcrClients': OOS.doctorAcc,
+  'listMalformedReaderPages': OOS.doctorAcc,
+  'listUnknownReaders': OOS.doctorAcc,
+  'listRecentReaderNarrowings': OOS.doctorAcc,
+  
+  'readMcpRequestLogBytes': OOS.doctorAcc,
+  'countMcpRequestLogRows': OOS.doctorAcc,
+  'hasMcpLogRowsPastWindow': OOS.doctorAcc,
+  'readKnowledgeRevisionNotNull': OOS.doctorAcc,
+  'readDriftSchema': OOS.doctorAcc,
+  'listDriftLiveRows': OOS.doctorAcc,
+  'listDriftVersionRows': OOS.doctorAcc,
+  'originIndexPresent': OOS.doctorAcc,
+
+
+
+
+
+  'listDecideReceiptStats': OOS.doctorAcc,
+  'readChronicleLedgerStats': OOS.doctorAcc,
+  'readChronicleDuplicateEvents': OOS.doctorAcc,
+  'readFeedbackStatus': OOS.doctorAcc,
+
+  'listVolunteerChannels': OOS.doctorAcc,
+  'listFenceCandidateRecords': OOS.doctorCheckpoints,
+  'listDerivedOriginParks': OOS.doctorCheckpoints,
+  'listPurgeParks': OOS.doctorCheckpoints,
+  'readSoakCounterRows': OOS.doctorCheckpoints,
+  'listUnfinishedManagedSyncCursors': OOS.doctorCheckpoints,
+  'listManagedSyncPassStops': OOS.doctorCheckpoints,
+  'listManagedSyncBacklogHeaders': OOS.doctorCheckpoints,
+  'readManagedSyncPassRow': OOS.doctorCheckpoints,
+  'listLiveManagedSyncPassRows': OOS.doctorCheckpoints,
+  'listCheckpointBlockedSources': OOS.doctorCheckpoints,
+  'listOpenIdentityDowngrades': OOS.doctorCheckpoints,
+  'listHeldManagedAtomRows': OOS.doctorCheckpoints,
+  'readDoctorLastKnown': OOS.doctorCheckpoints,
+  'writeDoctorLastKnown': OOS.doctorCheckpoints,
+  'readSyncAdmissionSettingRow': OOS.doctorCheckpoints,
+  'readLatestConnectorReceipt': OOS.doctorCheckpoints,
+  'listFactsAbsorbFailureGroups': OOS.doctorCheckpoints,
+  'listCredentialResealHoldRows': OOS.doctorCheckpoints,
+  'readTerminalFailureGroups': OOS.doctorTerminal,
+  'listTerminalFailureBatch': OOS.doctorTerminal,
+  'listOpenPassCheckpointBlockers': OOS.doctorTerminal,
+  'listWorktreeBlockerRequests': OOS.doctorTerminal,
+  'listInterimStoredObjectCounts': OOS.doctorBrain,
+  'readOldestSourceCreatedAt': OOS.doctorBrain,
+  'listVisibilityCandidatePages': OOS.doctorBrain,
+  'countVisibilityNoncanonicalHolds': OOS.doctorBrain,
+  'countReadersNoncanonicalHolds': OOS.doctorBrain,
+  'listReaderCandidatePages': OOS.doctorBrain,
+  'listContentBlockedReceipts': OOS.doctorBrain,
+  'listPassAdmittedReceipts': OOS.doctorBrain,
+  'listOrphanConnectorCheckpoints': OOS.doctorBrain,
+  'listManagedSyncCursorFailureRows': OOS.doctorSync,
+  'listManagedSyncOrphanRowsets': OOS.doctorSync,
+  'listDurableManagedSyncFailureKeys': OOS.doctorSync,
+  'listFenceCensusSources': OOS.doctorFenceCensus,
+  'readFencePassHorizon': OOS.doctorFenceCensus,
+  'listFenceCensusPagesById': OOS.doctorFenceCensus,
+  'listFenceCensusPagesUpdated': OOS.doctorFenceCensus,
+  'listLiveFencePageIds': OOS.doctorFenceCensus,
+  'readFenceScanRecord': OOS.doctorFenceCensus,
+  'writeFenceScanRecord': OOS.doctorFenceCensus,
+  'upsertFenceCandidatePart': OOS.doctorFenceCensus,
+  'clearFenceCandidateParts': OOS.doctorFenceCensus,
+  'readFenceTrendRecords': OOS.doctorFenceCensus,
+  'countSegmentedFencePages': OOS.doctorFenceCensus,
+  'readBudgetLedgerDay': OOS.doctorFenceCensus,
+  'countConversationPipelinePages': OOS.doctorFactsTrust,
+  'countClaimLiftedRows': OOS.doctorFactsTrust,
+  'countRowTrustTiers': OOS.doctorFactsTrust,
+  'countLegacyUnknownBySource': OOS.doctorFactsTrust,
+  'listTrustColumns': OOS.doctorFactsTrust,
+  'listTrustClaimTargets': OOS.doctorFactsTrust,
+  'listPersistentWriterContention': OOS.doctorFactsTrust,
+  'readDoctorSources': OOS.doctorSources,
+  'listGuestSourceRows': OOS.doctorSources,
+  'listCheckoutRoots': OOS.doctorSources,
+  'listPendingRoster': OOS.doctorSources,
+  'listOwnedContentRows': OOS.doctorSources,
+  'countDefaultSourceFiles': OOS.doctorSources,
+  'listAdoptedSkillPackSourceIds': OOS.doctorSources,
+  'countFactFingerprintLeftovers': OOS.factsPurge,
+  'countFactRelinkOutcomes': OOS.factsDoctor,
+  'countLabelFacts': OOS.factsRepair,
+  'countLegacyFactsPending': OOS.factsCycle,
+  'countPurgedPageFacts': OOS.factsRepair,
+  'countRedactedFacts': OOS.factsDoctor,
+  'countRelinkCandidates': OOS.factsPurge,
+  'countUncomparableFacts': OOS.factsTrust,
+  'countUnconsolidatedFactsBySource': OOS.factsCycle,
+  'countUnlinkedFactStats': OOS.factsDoctor,
+  'countUnlinkedFactsByOrigin': OOS.factsDoctor,
+  'countWorldFacts': OOS.factsCycle,
+  // facts cycle, phantom redirect, fence and file-guard statements (item 4.2)
+  'listPhantomFactRows': OOS.factsCycleSites, 'listCanonicalFenceRowNums': OOS.factsCycleSites, 'moveFactToPage': OOS.factsCycleSites,
+  'repointInboundLinks': OOS.factsCycleSites, 'repointOutboundLinks': OOS.factsCycleSites, 'pageHasTimelineEntries': OOS.factsCycleSites,
+  'maxFenceRowNumOfPage': OOS.factsCycleSites, 'listRootPageSlugsAfter': OOS.factsCycleSites, 'listOwnLinkIds': OOS.factsCycleSites,
+  'listActiveFactIdsOfPage': OOS.factsCycleSites, 'listFactIdsStillOnPage': OOS.factsCycleSites, 'listLinkIdsOnPage': OOS.factsCycleSites,
+  'readPageFileOrigin': OOS.factsCycleSites, 'listFenceRowClaims': OOS.factsCycleSites, 'adoptFactIntoFence': OOS.factsCycleSites,
+  'listFenceRowSupersession': OOS.factsCycleSites, 'setFactSupersededBy': OOS.factsCycleSites, 'listHeldWideningFactIds': OOS.factsCycleSites,
+  'expireFactInPlace': OOS.factsCycleSites, 'expireAndDetachFact': OOS.factsCycleSites, 'updateFenceFactCells': OOS.factsCycleSites,
+  'listExpirableFactIdsOfDeletedPage': OOS.factsCycleSites, 'readDeletedPageBody': OOS.factsCycleSites, 'expireFactsByIds': OOS.factsCycleSites,
+  'listOntologyObservationSlugs': OOS.factsCycleSites, 'listDeletedPageSlugsWithActiveFacts': OOS.factsCycleSites,
+  'scanUnfencedFactRows': OOS.factsCycleSites, 'listHeldFactRows': OOS.factsCycleSites, 'listFencedFactsOfMissingPages': OOS.factsCycleSites,
+  'readFenceRowNumHint': OOS.factsCycleSites, 'readSourceCheckoutPath': OOS.factsCycleSites, 'readLiveStoredBody': OOS.factsCycleSites,
+  'listPageStates': OOS.factsCycleSites, 'countSegmentedVersionsOfPage': OOS.factsCycleSites,
+  'deleteFactRelinkMemos': OOS.factRelinkAttempts,
+  'expireFactsByWithdrawal': OOS.factsPurge,
+  'insertFactPurge': OOS.factsPurge,
+  'upsertPagePurges': OOS.factsPurge,
+  'listRequestsCarryingClaim': OOS.factsPurgePlan,
+  'listRequestsHoldingStagings': OOS.factsPurgePlan,
+  'countPurgeProbe': OOS.factsPurgePlan,
+  'listPurgeProbeItems': OOS.factsPurgePlan,
+  'listQueuedPageProjections': OOS.projectionRebuild,
+  'readProjectionJobReason': OOS.projectionRebuild,
+  'readChunkKeepState': OOS.projectionRebuild,
+  'readChunkInputHashes': OOS.callerRawSql, 'clearChunkEmbeddingsByIds': OOS.callerRawSql, 'writeChunkInputHashes': OOS.callerRawSql,
+  'clearUnkeptChunkVectors': OOS.projectionRebuild,
+  'setProjectionChunkerVersion': OOS.projectionRebuild,
+  'hasDrainableProjectionJob': OOS.projectionRebuild,
+  'readChunkRowsFingerprint': OOS.projectionRebuild,
+  'deleteUnkeptChunks': OOS.projectionRebuild,
+  'listStaleChunkVectors': OOS.projectionRebuild,
+  'clearChunkVectors': OOS.projectionRebuild,
+  'readProjectionHead': OOS.projectionRebuild,
+  'isDeferredReplacementHeld': OOS.projectionRebuild,
+  'renewDeferredReplacementClaim': OOS.projectionRebuild,
+  'releaseDeferredReplacementClaim': OOS.projectionRebuild,
+  'queuePageProjectionJob': OOS.projectionRebuild,
+  'readPagesRowEstimate': OOS.projectionRebuild,
+  'readDrainRunStart': OOS.projectionRebuild,
+  'isDrainClockPast': OOS.projectionRebuild,
+  'hasQueuedProjectionWork': OOS.projectionRebuild,
+  'listProjectionDrainPreview': OOS.projectionRebuild,
+  'listImageSealWindow': OOS.projectionRebuild,
+  'readImageSealPages': OOS.projectionRebuild,
+  'listImageSealChunks': OOS.projectionRebuild,
+  'clearImageSealVectors': OOS.projectionRebuild,
+  'sealImagePages': OOS.projectionRebuild,
+  'hasSegmentedPage': OOS.projectionRebuild,
+  'rekeyProjectionJob': OOS.projectionRebuild,
+  'stampDeferredProjectionJob': OOS.projectionRebuild,
+  'touchUnclaimedProjectionJob': OOS.projectionRebuild,
+  'deferProjectionJob': OOS.projectionRebuild,
+  'countPendingTextChunks': OOS.projectionRebuild,
+  'probeProjectionWindowCandidates': OOS.projectionRebuild,
+  'insertReasonPurgeTombstones': OOS.factsPurgeSites,
+  'expireFactsOfGonePages': OOS.factsPurgeSites,
+  'readPurgeSourceLocalPath': OOS.factsPurgeSites,
+  'listGitEffectsCarryingReason': OOS.factsPurgeSites,
+  'listPageGitEffectsForStrip': OOS.factsPurgeSites,
+  'setPurgeEffectData': OOS.factsPurgeSites,
+  'listPageChangeReasons': OOS.factsPurgeSites,
+  'listRequestsRecordingReasons': OOS.factsPurgeSites,
+  'heldEntityPageDeleted': OOS.factsPurgeSites,
+  'readHeldAccessState': OOS.factsPurgeSites,
+  'heldTargetPageLive': OOS.factsPurgeSites,
+  'listHeldMoveRows': OOS.factsPurgeSites,
+  'listStruckHeldRows': OOS.factsPurgeSites,
+  'readHeldRowVisibility': OOS.factsPurgeSites,
+  'heldMoveDue': OOS.factsPurgeSites,
+  'readHeldConfigValue': OOS.factsPurgeSites,
+  'readHeldPageLocation': OOS.factsPurgeSites,
+  'readHeldVersionsEdited': OOS.factsPurgeSites,
+  'listSegmentedPageBodies': OOS.factsPurgeSites,
+  'listSegmentedVersionBodies': OOS.factsPurgeSites,
+  'setPurgeProbeTimeout': OOS.factsPurgeSites,
+  'probePurgeDerivations': OOS.factsPurgeSites,
+  'listBeliefEventsForPurgeProbe': OOS.factsPurgeSites,
+  'listFactContextsForPurgeProbe': OOS.factsPurgeSites,
+  'listPageSourcePathsForPurge': OOS.factsPurgeSites,
+  'listNearestFactsForPurge': OOS.factsPurgeSites,
+  'countLegacyDerivedPages': OOS.factsPurgeSites,
+  'vacuumPurgedTables': OOS.factsPurgeSites,
+  'listPageProseHits': OOS.factsPurgeSites,
+  'readPurgeReceiptSourcePath': OOS.factsPurgeSites,
+  'countPagePurgeTombstones': OOS.factsPurgeSites,
+  'readDeletePageRequest': OOS.factsPurgeSites,
+  'listPurgeEffects': OOS.factsPurgeSites,
+  'countPurgeFingerprintResidue': OOS.factsPurgeSites,
+  'listStagingPartEdges': OOS.factPurgeSites,
+  'listStagingsHoldingClaim': OOS.factPurgeSites,
+  'purgeSubjectPageLive': OOS.factPurgeSites,
+  'listPurgePagesById': OOS.factPurgeSites,
+  'countPurgeVersionsCarryingClaim': OOS.factPurgeSites,
+  'countPurgeReviewRows': OOS.factPurgeSites,
+  'listPurgeStreamSlugs': OOS.factPurgeSites,
+  'findPurgeBlockedPublication': OOS.factPurgeSites,
+  'listPagesForPurgeRewrite': OOS.factPurgeSites,
+  'updatePageBodyForPurge': OOS.factPurgeSites,
+  'setPurgeVersionBody': OOS.factPurgeSites,
+  'redactVersionChangeReasons': OOS.factPurgeSites,
+  'listSegmentedVersionsForPurge': OOS.factPurgeSites,
+  'abortPurgedStagings': OOS.factPurgeSites,
+  'deletePurgedStagingParts': OOS.factPurgeSites,
+  'deletePageViewDigests': OOS.factPurgeSites,
+  'deleteUnreferencedPurgedTexts': OOS.factPurgeSites,
+  'listPurgeMatchCandidates': OOS.factPurgeSites,
+  'lockPurgeSource': OOS.factPurgeSites,
+  'insertHoldingPagePurges': OOS.factPurgeSites,
+  'insertTakePurge': OOS.factPurgeSites,
+  'deletePurgedTakes': OOS.factPurgeSites,
+  'deletePurgeReviewQueue': OOS.factPurgeSites,
+  'deletePurgeReviewProposals': OOS.factPurgeSites,
+  'deletePurgeDecideProposals': OOS.factPurgeSites,
+  'deletePurgeTrustProposals': OOS.factPurgeSites,
+  'deletePurgeOpenLoops': OOS.factPurgeSites,
+  'deletePurgeWriteGateHolds': OOS.factPurgeSites,
+  'deletePurgeWriteGateReceipts': OOS.factPurgeSites,
+  'deletePurgeTakeProposals': OOS.factPurgeSites,
+  'blankPurgeCoreEditNotices': OOS.factPurgeSites,
+  'deletePurgedFacts': OOS.factPurgeSites,
+  'deletePurgedChunks': OOS.factPurgeSites,
+  'listPurgedPageRevisions': OOS.factPurgeSites,
+  'insertPurgeEffects': OOS.factPurgeSites,
+  'findActiveSingleFact': OOS.factsPurge,
+  'findBulkFactDays': OOS.factsCycle,
+  'linkConversationFact': OOS.factRelinkWrites,
+  'listActiveFactsForEntity': OOS.factsCycle,
+  'listCapturedFactsForClassification': OOS.factsRepair,
+  'listConversationFactRows': OOS.factsDoctor,
+  'listConversationRelinkPages': OOS.factRelinkWrites,
+  'listExtractorFactsForClassification': OOS.factsRepair,
+  'listClosedConsolidationTies': OOS.factsRepair,
+  'listPagelessEntityFacts': OOS.factsRepair, 'tightenDatabaseFactVisibility': OOS.factsRepair, 'readFactLiveVisibility': OOS.callerRawSql, 'tightenFencedFactVisibility': OOS.callerRawSql, 'listPageAccessKeys': OOS.factsRepair, 'listAtomLineageRows': OOS.factsRepair, 'listChronicleEventVisibilityRows': OOS.factsRepair, 'listAliasOnlyPrivatePages': OOS.factsRepair, 'listOpenTwinRows': OOS.factsRepair, 'listOpenFactsWindow': OOS.factsRepair, 'countOpenFactReasons': OOS.factsRepair, 'listLabelledPages': OOS.factsRepair, 'listLiveLabelRows': OOS.factsRepair, 'listClearDependents': OOS.factsRepair, 'listContextualRetrievalModes': OOS.factsRepair, 'listUnembeddedChunkPages': OOS.factsRepair, 'restoreConsolidationTie': OOS.factsRepair, 'listLiveDuplicateRows': OOS.factsRepair, 'supersedeDuplicateFacts': OOS.factsRepair, 'linkStruckDuplicateFacts': OOS.factsRepair, 'listCommittedRestorePages': OOS.factsRepair, 'listActivePositionedFactIds': OOS.factsRepair, 'readFactRestorePage': OOS.factsRepair, 'restoreExtractorFact': OOS.factsRepair, 'moveFactClaimDates': OOS.factsRepair, 'readSourceCloneRow': OOS.factsRepair, 'detachFenceRowFacts': OOS.factsRepair, 'hasDatabaseOnlyClaim': OOS.factsRepair, 'lockApprovedFacts': OOS.factsRepair, 'expireApprovedFacts': OOS.factsRepair,
+  'listDuplicateFactRows': OOS.factsRepair,
+  'listFactsOnValidDay': OOS.factsRepair,
+  'readLivePageByPath': OOS.factsRepair,
+  'listPurgedPageFactCandidates': OOS.factsRepair,
+  'listFactsHomeCandidates': OOS.factsRepair,
+  'listHeldHomeRows': OOS.factsRepair,
+  'listOrphanedFenceRows': OOS.factsRepair,
+  'readFactSnapshots': OOS.factsRepair,
+  'listConceptLineageRows': OOS.factsRepair,
+  'listConceptInputRows': OOS.factsRepair,
+  'listNamedVisibilityRows': OOS.factsRepair,
+  'listFactRelinkOutcomes': OOS.factRelinkAttempts,
+  'listFactsForPage': OOS.factsCycle,
+  'listFactsForRelevance': OOS.factsTrust,
+  'listFactsReconcileBacklog': OOS.factsPurge,
+  'settleFactsReconcile': OOS.factsPurge,
+  'lockReconcileRevision': OOS.factsPurge,
+  'selectFactsReconcileDrain': OOS.factsPurge,
+  'listFenceRowGroups': OOS.factsCycle,
+  'listFreshExtractionOutcomes': OOS.factsCycle,
+  'listHeldFenceFactRows': OOS.factsPurge,
+  'listLexicalContestCandidates': OOS.factsTrust,
+  'listFactsFromQuotedPages': OOS.factsTrust,
+  'listFactQuotedPageMatches': OOS.factsTrust,
+  'listOwnerTierFacts': OOS.factsTrust,
+  'listOutsideContentFenceCounts': OOS.factsDoctor,
+  'listRelinkCandidateRows': OOS.factsPurge,
+  'listRestatedPrivateCopies': OOS.factsTrust,
+  'listSessionFactTwins': OOS.factsRepair,
+  'listSessionFactsForClassification': OOS.factsRepair,
+  'listSimilarActiveFacts': OOS.factsPurge,
+  'listSingleFactMetadata': OOS.factsPurge,
+  'listStandingPreferences': OOS.factsTrust,
+  'listStoredFenceFactRows': OOS.factsCycle,
+  'listUnfencedFactRows': OOS.factsPurge,
+  'countUnfencedFactGroups': OOS.factsPurge,
+  'listUnlinkedConversationSlugs': OOS.factsDoctor,
+  'listUnpreviewedTrustFacts': OOS.factsDoctor,
+  'listUnwithdrawnFacts': OOS.factsRepair,
+  'listWithdrawalSlugs': OOS.factsPurge,
+  'listWorldFactsFromPrivateSources': OOS.factsRepair,
+  'loadPurgeTarget': OOS.factsPurge,
+  'loopFactDrift': OOS.factsRepair,
+  'matchSavedFacts': OOS.factsTrust,
+  'readEntityNewestFacts': OOS.callerRawSql,
+  'maxFenceRowNum': OOS.factsCycle,
+  'readFenceRowOccupant': OOS.factsCycle,
+  'planFactPurgeIds': OOS.factsPurge,
+  'placeRelinkedFact': OOS.factRelinkWrites,
+  'rawTransaction': OOS.lifecycle,
+  'readFactForOwnerAction': OOS.factsTrust,
+  'readFactSubject': OOS.factsCycle,
+  'factsOrAliasesMayMatch': OOS.factsCycle,
+  'cliReads': OOS.helper,
+  'listAccessPolicySourceIds': OOS.cliReadsExport,
   'listExportPageKeys': OOS.cliReadsExport,
-  'readExportWithdrawalLedgerBytes': OOS.cliReadsExport,
-  'listExportWithdrawals': OOS.cliReadsExport,
-  'readExportPageRows': OOS.cliReadsExport,
+  'listExportWithdrawals': OOS.cliReadsExport, 'listPurgeTombstones': OOS.callerRawSql,
+  'listForcedCutSeqs': OOS.cliReadsExport,
   'normalizeFenceLines': OOS.cliReadsExport,
-  'readSegmentedPageHead': OOS.cliReadsExport,
-  'readBodyManifestRows': OOS.cliReadsExport,
   'readBodyManifestMeta': OOS.cliReadsExport,
   'readBodyManifestOutline': OOS.cliReadsExport,
-  'listForcedCutSeqs': OOS.cliReadsExport,
+  'readBodyManifestRows': OOS.cliReadsExport,
+  'readExportPageRows': OOS.cliReadsExport,
+  'readExportWithdrawalLedgerBytes': OOS.cliReadsExport,
+  'readManifestSeqAt': OOS.cliReadsExport,
+  'readSegmentedPageHead': OOS.cliReadsExport,
   'readSegmentedVersionBodyBytes': OOS.cliReadsExport,
-  'listAccessPolicySourceIds': OOS.cliReadsExport,
-  'listCoveredSources': OOS.extractTakes,
-  'countSearchVectorRows': OOS.linkTemporal,
-  'readQueueHealthSignals': OOS.minionJobsHealth,
-  'listWaitingByQueue': OOS.minionJobsHealth,
-  'readQueueDivergence': OOS.minionJobsHealth,
-  'listQueueWedgeCounts': OOS.minionJobsHealth,
-  'listPrivateQueueHealth': OOS.minionJobsHealth,
-  'readWedgeSignals': OOS.minionJobsHealth,
-  'readOldestWaitingAge': OOS.minionJobsHealth,
-  'listStuckActiveJobsByName': OOS.minionJobsHealth,
-  'listVersionTrustTiers': OOS.trustTierReads,
-  'listVersionReasonWriters': OOS.trustTierReads,
-  'readWithdrawalDiscovery': OOS.withdrawalDiscovery,
-  'applyDecideReviewQueue': OOS.decideProposals,
-  'applyDecideSweepDeferred': OOS.decideProposals,
-  'getDecideProposal': OOS.decideProposals,
-  'getDecideReviewProposal': OOS.decideProposals,
-  'insertDecideProposal': OOS.decideProposals,
-  'insertDecideReviewProposal': OOS.decideProposals,
-  'listDecideProposalIds': OOS.decideProposals,
-  'listDecideProposals': OOS.decideProposals,
-  'listDecideProposedPairs': OOS.decideProposals,
-  'listDecideReviewProposalIds': OOS.decideProposals,
-  'listDecideReviewProposals': OOS.decideProposals,
-  'listDueDecideReviewQueue': OOS.decideProposals,
-  'listDueDecideSweepDeferred': OOS.decideProposals,
-  'readProposalReviewRates': OOS.decideProposals,
-  'transitionDecideProposal': OOS.decideProposals,
-  'transitionDecideReviewProposal': OOS.decideProposals,
-  'attachSourcePath': OOS.writeMisc,
-  'expireMemoryProposals': OOS.writeMisc,
-  'getWorktreeBinding': OOS.writeMisc,
-  'hasExtractedEvents': OOS.writeMisc,
-  'hasLabelledOnlyMember': OOS.writeMisc,
-  'hasNonOwnerAccessHolder': OOS.writeMisc,
-  'listAccessTokens': OOS.writeMisc,
-  'listActiveAccessMembers': OOS.writeMisc,
-  'listAwaitingMemoryProposals': OOS.writeMisc,
-  'listMemoryProposalRows': OOS.writeMisc,
-  'listOwnerProposalRows': OOS.writeMisc,
-  'listSharedSkillPackRoots': OOS.writeMisc,
-  'listSynopsisSourceIds': OOS.writeMisc,
-  'purgeMemoryProposals': OOS.writeMisc,
-  'readAdmissionSource': OOS.writeMisc,
-  'readHealthMemoClock': OOS.writeMisc,
-  'readMemoryProposal': OOS.writeMisc,
-  'readOpCheckpointKeys': OOS.writeMisc,
-  'readPendingProposalSummary': OOS.writeMisc,
-  'readSourceState': OOS.writeMisc,
-  'sharedSkillPackTablePresent': OOS.writeMisc,
-  'closeOpenLoop': OOS.openLoops,
-  'listOpenLoops': OOS.openLoops,
-  'readEntityOpenLoops': OOS.openLoops,
-  'countOpenLoopsByCounterpartyEmail': OOS.openLoops,
-  'listPendingCoreEditNotices': OOS.trustTierReads,
-  'purgeStaleAppliedCaptures': OOS.writeMisc,
-  'upsertOpenLoop': OOS.openLoops,
-  'countSegmentedTimelinePages': OOS.timelineReads,
-  'countTimelineCommentMarkupRows': OOS.timelineReads,
-  'deleteTimelineRows': OOS.timelineReads,
-  'listStoredTimelineRowsOrdered': OOS.timelineReads,
-  'listTimelineOrphanPages': OOS.timelineReads,
-  'readMaxTimelineEntryId': OOS.timelineReads,
-  'sampleEffectiveDateSources': OOS.timelineReads,
-  'sampleEffectiveDates': OOS.timelineReads,
-  'storedTimelineRowsByPageIds': OOS.timelineReads,
-  'dailyDecideSpend': OOS.decideStore,
-  'decideConflictNoEntityCounts': OOS.decideStore,
-  'decideSlotUsage': OOS.decideStore,
-  'deleteDecideState': OOS.decideStore,
-  'ensureDecideState': OOS.decideStore,
-  'getDecideCalibration': OOS.decideStore,
-  'insertDecideCalibration': OOS.decideStore,
-  'insertDecideReceipts': OOS.decideStore,
-  'insertDecideSpend': OOS.decideStore,
-  'listDecideCalibrations': OOS.decideStore,
-  'listDecideMixedModelDecisions': OOS.decideStore,
-  'listDecideReceiptStats': OOS.decideStore,
-  'listDecideReplayReceipts': OOS.decideStore,
-  'listDecideResolvedModels': OOS.decideStore,
-  'listDecideSpendBySlot': OOS.decideStore,
-  'pruneDecideReceipts': OOS.decideStore,
-  'readDecideState': OOS.decideStore,
-  'setDecideCalibrationRetired': OOS.decideStore,
-  'storeDecideQualification': OOS.decideStore,
-  'upsertDecideState': OOS.decideStore,
-  'hasWithdrawnFenceClaim': OOS.withdrawalFence,
-  'invalidateWithdrawnPages': OOS.withdrawalPages,
-  'listSegmentedPages': OOS.withdrawalPages,
+  'setLocalStatementTimeout': OOS.cliReadsExport,
+  'scanExactBatch': OOS.cliReadsOps,
+  'nextLivePageAfter': OOS.cliReadsOps,
+  'listExactIdentityCandidates': OOS.cliReadsOps,
+  'rankEntities': OOS.cliReadsOps,
+  'listExtractionPendingPages': OOS.cliReadsOps,
+  'listUnattributedFacts': OOS.cliReadsOps,
+  'listWantedPages': OOS.cliReadsOps,
+  'readRankCoverage': OOS.cliReadsOps,
+  'readExactSnippetChunks': OOS.cliReadsOps,
+  'listExactRescanChunks': OOS.cliReadsOps,
+  'listHeldFenceCells': OOS.cliReadsOps,
+  'readFenceOverlayRows': OOS.cliReadsOps,
+  'listFenceRowTrust': OOS.cliReadsOps,
+  'listSourceRecords': OOS.cliReadsImport,
+  'readSourceIncarnation': OOS.cliReadsImport,
+  'readFreshContentDatabase': OOS.contentSetup,
+  'readContentSetupSource': OOS.contentSetup,
+  'readGitHoldRecords': OOS.callerRawSql,
+  'probePageTypes': OOS.callerRawSql,
+  'readLongPageSizes': OOS.callerRawSql,
+  'readReflexLiveKeys': OOS.callerRawSql,
+  'readReflexPages': OOS.callerRawSql,
+  'readBriefEntityPages': OOS.callerRawSql,
+  'readBriefMeetingPages': OOS.callerRawSql,
+  'readBriefEmailAliasPages': OOS.callerRawSql,
+  'readBriefWorldFacts': OOS.callerRawSql,
+  'readBriefEditPage': OOS.callerRawSql,
+  'readBriefTimelineEntry': OOS.callerRawSql,
+  'readBriefPageVersions': OOS.callerRawSql,
+  'readGitHoldRetryRequest': OOS.callerRawSql,
+  'readGitHoldReportInputs': OOS.callerRawSql,
+  'lockGitHoldSummary': OOS.callerRawSql,
+  'adjustGitHoldSummary': OOS.callerRawSql,
+  'readGitHoldRow': OOS.callerRawSql,
+  'writeGitHoldRow': OOS.callerRawSql,
+  'replaceGitHoldRow': OOS.callerRawSql,
+  'deleteGitHoldRow': OOS.callerRawSql,
+  'countGitHolds': OOS.callerRawSql,
+  'readGitHoldListingRows': OOS.callerRawSql,
+  'readGitHoldCodeCountRows': OOS.callerRawSql,
+  'readGitImageHoldCountRows': OOS.callerRawSql,
+  'readSyncConversionRows': OOS.callerRawSql,
+  'recordSyncConversion': OOS.callerRawSql,
+  'readSyncPassRow': OOS.callerRawSql,
+  'readLiveSyncPassRows': OOS.callerRawSql,
+  'writeSyncPassRow': OOS.callerRawSql,
+  'readSyncStatusSourceRow': OOS.callerRawSql,
+  'readSyncStatusCommittedRow': OOS.callerRawSql,
+  'readManagedSyncCursorHeader': OOS.callerRawSql,
+  'readRetiredManagedSyncCursor': OOS.callerRawSql,
+  'readManagedSyncFailureRows': OOS.callerRawSql,
+  'readOrphanedManagedSyncFailureRows': OOS.callerRawSql, 'listFreshnessTargets': OOS.callerRawSql,
+  'readSyncHeadRequestRow': OOS.callerRawSql,
+  'readSyncRecoveryProbeRow': OOS.callerRawSql,
+  'readIdentityDowngradeRows': OOS.callerRawSql, 'readIdentityDowngradeOldPage': OOS.callerRawSql, 'countIdentityDowngradeCarry': OOS.callerRawSql, 'readIdentityRemedySide': OOS.callerRawSql,
+  'readWriteWatermarkRow': OOS.callerRawSql,
+  'readSourceMovementRows': OOS.callerRawSql,
+  'readLiveSyncJobId': OOS.callerRawSql,
+  'readSourceCheckoutRoot': OOS.callerRawSql,
+  'readUnembeddedPageSummary': OOS.callerRawSql,
+  'readSyncDispatchRow': OOS.callerRawSql,
+  'readRetainedSources': OOS.cliReadsImport,
+  'hasCompanyBrainReceipt': OOS.cliReadsImport,
+  'readGuestSourceRow': OOS.cliReadsImport,
+  'listGuestSourceIds': OOS.cliReadsImport,
+  'hasGuestSourceRow': OOS.cliReadsImport,
+  'upsertGuestSource': OOS.callerRawSql,
+  'listGuestNotes': OOS.callerRawSql,
+  'claimGuestNotePublication': OOS.callerRawSql,
+  'insertGuestMark': OOS.callerRawSql,
+  'readGuestMarks': OOS.callerRawSql,
+  'readGuestPromotionKept': OOS.callerRawSql,
+  'linkGuestPromotion': OOS.callerRawSql,
+  'readGuestDeleteCheck': OOS.callerRawSql,
+  'readGuestRefPages': OOS.callerRawSql,
+  'hasGuestSource': OOS.cliReadsImport,
+  'readPageTrustRows': OOS.cliReadsImport,
+  'readRowTrustRows': OOS.cliReadsImport,
+  'readDatabaseClock': OOS.cliReadsImport,
+  'listLinkPageMetadata': OOS.cliReadsImport,
+  'listLinkPageMetadataForSlugs': OOS.cliReadsImport,
+  'listAttendedOriginSlugs': OOS.cliReadsImport,
+  'listStoredTimelineRows': OOS.cliReadsImport,
+  'filterPagesAtRevision': OOS.cliReadsImport,
+  'lockRegisteredSourceIds': OOS.wantedLinks,
+  'replaceWantedLinkRows': OOS.wantedLinks,
   'searchRead': OOS.helper,
   'twinRead': OOS.helper,
   'engineRead': OOS.helper,
-  'timelineRead': OOS.helper, 'timelineBoundedRead': OOS.helper, 'decideRead': OOS.helper,
-  'writeMiscReads': OOS.helper, 'writeMiscRead': OOS.helper,
+  'decideRead': OOS.helper, 'timelineBoundedRead': OOS.helper,
   'countOnboardSignal': OOS.stats,
+  'countBrainLivePages': OOS.stats,
+  'countLivePagesBySource': OOS.stats,
+  'countChunksBySource': OOS.stats,
+  'readBrainMaturity': OOS.stats,
+  'linkRead': OOS.helper,
+  'inboundLinkCoverage': OOS.linkReads,
+  'countEntityPages': OOS.linkReads,
+  'entityGraphCoverage': OOS.linkReads,
+  'entityFeatureCoverage': OOS.linkReads,
+  'countDatedMeetingPages': OOS.linkReads,
+  'listJunkEntityHubs': OOS.linkReads,
+  'countForeignEdges': OOS.linkReads,
+  'listLivePageSummaries': OOS.linkReads,
+  'countInboundLinks': OOS.linkReads,
+  'readEntityInboundEdges': OOS.callerRawSql,
+  'listLinkEndpointPages': OOS.linkReads,
+  'readLinkContextMatches': OOS.linkReads,
+  'readLinkContextOriginPages': OOS.linkReads,
+  'listPagesTitledIn': OOS.linkReads,
+  'chunkRead': OOS.helper,
+  'findCodeDefinitions': OOS.chunkReads,
+  'listSymbolTypesForName': OOS.chunkReads,
+  'findCodeRefChunks': OOS.chunkReads,
+  'countOversizedEmbedSkips': OOS.chunkReads,
+  'countOrphanChunks': OOS.chunkReads,
+  'countCodeChunkPages': OOS.chunkReads,
+  'codeChunksExist': OOS.chunkReads,
+  'hasUnsealedPages': OOS.chunkReads,
+  'currentCodeChunksExist': OOS.chunkReads,
+  'listQualifiedSymbolNames': OOS.chunkReads,
+  'listSymbolLanguages': OOS.refusalSwallowSites,
+  'listSupportedChunkIds': OOS.refusalSwallowSites,
+  'listSymbolChunkIds': OOS.refusalSwallowSites,
+  'listWalkChunkRows': OOS.refusalSwallowSites,
+  'readReindexSpendInputs': OOS.refusalSwallowSites,
+  'listWithdrawalChunks': OOS.chunkReads,
+  'deleteChunksForPages': OOS.chunkReads,
+  'listContextualModeCandidates': OOS.chunkReads,
+  'resolveFrozenHits': OOS.chunkReads,
+  'timelineRead': OOS.helper,
+  'sampleEffectiveDates': OOS.timelineReads,
+  'sampleEffectiveDateSources': OOS.timelineReads,
+  'readMaxTimelineEntryId': OOS.timelineReads,
+  'listStoredTimelineRowsOrdered': OOS.timelineReads,
+  'deleteTimelineRows': OOS.timelineReads,
+  'storedTimelineRowsByPageIds': OOS.timelineReads,
+  'countSegmentedTimelinePages': OOS.timelineReads,
+  'listTakePointers': OOS.repairTakesTimeline,
+  'listVersionsByChangeReason': OOS.repairHistoryKinds,
+  'replaceVersionChangeReasons': OOS.repairHistoryKinds,
+  'listRetainedVersionBodies': OOS.repairHistoryKinds,
+  'readArchivedVersionBody': OOS.repairHistoryKinds,
+  'listVersionsAfter': OOS.repairHistoryKinds,
+  'listOverwriteLivePages': OOS.repairHistoryKinds,
+  'readVersionContent': OOS.repairHistoryKinds, 'readPageVersionRow': OOS.repairHistoryKinds,
+  'listAcceptedTakeRemovals': OOS.repairHistoryKinds,
+  'readTakeRowTier': OOS.repairHistoryKinds,
+  'listRestorableAtoms': OOS.repairHistoryKinds,
+  'countKeptAtomRetirements': OOS.repairHistoryKinds,
+  'listLivePagesBySourcePaths': OOS.repairHistoryKinds,
+  'listLivePagesByFileName': OOS.repairHistoryKinds,
+  'listLivePagesSharingFrontmatterId': OOS.repairHistoryKinds,
+  'readMeetingPage': OOS.callerRawSql,
+  'listAttendanceMatches': OOS.callerRawSql,
+  'recordConnectorSyncAttempt': OOS.callerRawSql,
+  'hasSegmentedHistory': OOS.repairHistoryKinds,
+  'readLivePagesByIds': OOS.repairHistoryKinds,
+  'listQuotedTakeRows': OOS.pageFenceWrites,
+  'listPageFenceFactCells': OOS.pageFenceWrites,
+  'hasPositionedPageFacts': OOS.pageFenceWrites,
+  'hasFenceAbsentHold': OOS.pageFenceWrites,
+  'listPageTakeRowNums': OOS.pageFenceWrites,
+  'expireFenceFacts': OOS.pageFenceWrites,
+  'refreshFenceFactFields': OOS.pageFenceWrites,
+  'clearChangedTakeResolutions': OOS.pageFenceWrites,
+  'writeFenceTakeResolutions': OOS.pageFenceWrites,
+  'detachFenceFactRows': OOS.pageFenceWrites,
+  'listOccupiedFenceRowNums': OOS.pageFenceWrites,
+  'moveGuardedFenceRows': OOS.pageFenceWrites,
+  'listTrustedPrivateCopies': OOS.pageFenceWrites,
+  'readLiveFenceFactAt': OOS.pageFenceWrites,
+  'listFactsAboveWriter': OOS.pageFenceWrites,
+  'readRowTrustTier': OOS.pageFenceWrites,
+  'setRowTrustTier': OOS.pageFenceWrites,
+  'readTierProjectionPage': OOS.pageFenceWrites,
+  'readPageInlineBody': OOS.pageFenceWrites,
+  'listStaleAtoms': OOS.repairGenerationKinds,
+  'insertRemirrorEffects': OOS.segmentedMirrorEffects,
+  'readRemirrorEffects': OOS.segmentedMirrorEffects,
+  'listGlobalPurgeWithdrawals': OOS.segmentedMirrorEffects,
+  'listSourceCheckpointRecords': OOS.fenceRepairRecords,
+  'insertOpCheckpointIfAbsent': OOS.fenceRepairRecords,
+  'replaceOpCheckpointAtVersion': OOS.fenceRepairRecords,
+  'upsertFenceTrendRunRecord': OOS.fenceRepairRecords,
+  'addSoakCounterEvent': OOS.soakCounters,
+  'readOldestSyncHoldAt': OOS.fenceRepairRecords,
+  'readLastFinishedJobAt': OOS.fenceRepairRecords,
+  'findSecretEntryByMac': OOS.secretStore,
+  'secretEntryExists': OOS.secretStore,
+  'insertSecretEntry': OOS.secretStore,
+  'insertSecretOccurrence': OOS.secretStore,
+  'readSecretEntry': OOS.secretStore,
+  'listSecretOccurrences': OOS.secretStore,
+  'listSecretEntrySummaries': OOS.secretStore,
+  'countSecretsByRule': OOS.secretStore,
+  'listAllowedSecretMacs': OOS.secretStore,
+  'listSecretKeysInUse': OOS.secretStore,
+  'readSecretStoreSnapshot': OOS.secretStore,
+  'insertBackupSecretEntry': OOS.secretStore,
+  'readBackupEntryHold': OOS.secretStore,
+  'insertBackupSecretOccurrence': OOS.secretStore,
+  'deleteUnreferencedSecretEntry': OOS.secretStore,
+  'listSecretHoldingPages': OOS.secretStore,
+  'countUnreferencedSecretEntries': OOS.secretStore,
+  'readRestorePageHit': OOS.secretStore,
+  'markSecretEntryAllowed': OOS.secretStore,
+  'readPageRedactionRow': OOS.secretStore,
+  'readPageRedactionRows': OOS.secretStore,
+  'listTimelineDedupRows': OOS.secretStore,
+  'listVersionBodiesForRedaction': OOS.secretStore,
+  'countPageVersionRows': OOS.secretStore,
+  'setRetainedVersionBody': OOS.secretStore,
+  'listChunkTextsForRedaction': OOS.secretStore,
+  'deleteChunksByIds': OOS.secretStore,
+  'setRedactedPageFields': OOS.secretStore,
+  'readRawDataValue': OOS.secretStore,
+  'setRawDataValue': OOS.secretStore,
+  'setRedactedRowText': OOS.secretStore,
+  'listVectorlessChunkIndexes': OOS.embedStale,
+  'reclaimBudgetReservations': OOS.budgetLedgerWrites,
+  'reserveBudgetReservation': OOS.budgetLedgerWrites,
+  'dispatchBudgetReservation': OOS.budgetLedgerWrites,
+  'settleBudgetReservation': OOS.budgetLedgerWrites,
+  'releaseBudgetReservation': OOS.budgetLedgerWrites,
+  'moveTwinRelationships': OOS.twinMergeMoves,
+  'moveTwinPageChildren': OOS.twinMergeMoves,
+  'moveTwinFacts': OOS.twinMergeMoves,
+  'movePageVersions': OOS.twinMergeMoves,
+  'recordRenameAlias': OOS.twinMergeMoves,
+  'listTakeSupersedeReceipts': OOS.repairTakesTimeline,
+  'setTakeSupersededBy': OOS.repairTakesTimeline,
+  'listTimelineHistoryPages': OOS.repairTakesTimeline,
+  'listTimelineVersionWitnesses': OOS.repairTakesTimeline,
+  'readTimelineVersionBody': OOS.repairTakesTimeline,
+  'listTimelineMarkupRows': OOS.repairTakesTimeline,
+  'listMaterializedMarkerPages': OOS.repairTakesTimeline,
+  'rewriteTimelineRow': OOS.repairTakesTimeline,
+  'listDateBulletPages': OOS.repairTakesTimeline,
+  'listConnectorFencePages': OOS.repairTakesTimeline,
+  'countTimelineCommentMarkupRows': OOS.timelineReads,
+  'listTimelineOrphanPages': OOS.timelineReads,
+  'telemetryRead': OOS.helper,
+  'recordSearchTelemetry': OOS.telemetry,
+  'readSearchStats': OOS.telemetry,
+  'readClientOpUsage': OOS.telemetry,
+  'readMcpRollupPrunedBefore': OOS.telemetry,
+  'readMcpRequestLogPage': OOS.telemetry,
+  'logMcpRequest': OOS.telemetry,
+  'readMcpLogPruneCutoff': OOS.telemetry,
+  'pruneMcpRequestLogBatch': OOS.telemetry,
+  'upsertFactRelinkAttempt': OOS.factRelinkAttempts,
+  'readMcpLifetimeUsage': OOS.telemetry,
+  'logChatUsage': OOS.chatUsage,
+  'readChatUsage': OOS.chatUsage,
   'readFieldUsageSamples': OOS.fieldUsage,
+  'aliasFanoutRead': OOS.helper,
+  'findPagesByTitles': OOS.aliasFanoutReads,
+  'resolveCaseSensitiveAliases': OOS.aliasFanoutReads,
+  'readPageTitle': OOS.aliasFanoutReads,
+  'readPageAliasRows': OOS.aliasFanoutReads,
+  'readEntityAliasRows': OOS.callerRawSql,
+  'listSlugAliases': OOS.callerRawSql,
+  'readLiveSlugAliases': OOS.callerRawSql,
+  'readSourceSlugProbe': OOS.callerRawSql,
+  'readStoredSlugSpellings': OOS.callerRawSql,
+  'readRowSecurityTables': OOS.callerRawSql,
+  'listSlugSpellingCandidates': OOS.callerRawSql,
+  'readServerEncoding': OOS.callerRawSql,
+  'readRowSecurityBrainTables': OOS.callerRawSql,
+  'readSlugRepairSource': OOS.callerRawSql,
+  'listSourceSlugSpellingCandidates': OOS.callerRawSql,
+  'readSpellingKeyPages': OOS.callerRawSql,
+  'readPageSlugInSource': OOS.callerRawSql,
+  'readSlugRepairPage': OOS.callerRawSql,
+  'readEntityOpenLoops': OOS.callerRawSql,
+  'entityIdentityRead': OOS.helper,
+  'linkEntityIdentityRow': OOS.callerRawSql,
+  'unlinkEntityIdentityRow': OOS.callerRawSql,
+  'listEntityIdentityRows': OOS.callerRawSql,
+  'readEntityIdentityIdsForPages': OOS.callerRawSql,
+  'readCanonicalTwin': OOS.callerRawSql,
+  'wordLexemes': OOS.linkReads,
+  'readLinkRelationshipEvidence': OOS.linkTemporal,
+  'writeLinkRelationshipState': OOS.linkTemporal,
+  'linkRelationshipKeysForPages': OOS.linkTemporal,
+  'staleLinkRelationshipKeys': OOS.linkTemporal,
+  'linkRelationshipKeysForOrigin': OOS.linkTemporal,
+  'applyLinkTemporalRows': OOS.linkTemporal,
+  'writeManualLinkTransitions': OOS.linkTemporal,
+  'removeManualLinkTransitions': OOS.linkTemporal,
+  'listRelationshipNoteRows': OOS.linkTemporal,
+  'edgeValidityCounts': OOS.linkTemporal,
+  'listPageStatusByRef': OOS.linkTemporal,
+  'listRecordMetadataRows': OOS.linkTemporal,
+  'readReferrerGroupRows': OOS.linkTemporal,
+  'readReferrerPageDetails': OOS.linkTemporal,
+  'readReferrerTargetCounts': OOS.linkTemporal,
+  'listReferrerTargetSources': OOS.linkTemporal,
+  'countReferrerRows': OOS.linkTemporal,
+  'readReferrerRows': OOS.linkTemporal,
+  'readReferrerRecordCandidates': OOS.linkTemporal,
+  'readReferrerRecordPages': OOS.linkTemporal,
+  'readReferrerTypes': OOS.linkTemporal,
+  'countSearchVectorRows': OOS.linkTemporal,
+  'replaceSearchVectorTriggerFunction': OOS.linkTemporal,
+  'backfillSearchVectors': OOS.linkTemporal,
+  'ensureFactsKeywordIndex': OOS.linkTemporal,
+  'countPendingProjectionPages': OOS.linkTemporal,
+  'countEmbeddingHeldPages': OOS.linkTemporal,
+  'projectionRebuildProgress': OOS.linkTemporal,
+  'readProjectionReadinessGeneration': OOS.linkTemporal,
+  'readProjectionReadiness': OOS.linkTemporal,
+  'linkTemporal': OOS.helper,
   'cosinesByChunkIds': OOS.searchReads,
   'hasSupersedeEdges': OOS.searchReads,
   'supersedingPageSlugs': OOS.searchReads,
   'pagesLinkingTo': OOS.searchReads,
   'aliasCanonicalRefs': OOS.searchReads,
@@ -459,37 +1081,153 @@ export const DOMAIN_OF: Record<string, string> = {
   'pruneFrontmatterTags': OOS.importWrites,
   'addPageTagsById': OOS.importWrites,
   'getPageSealState': OOS.importWrites,
   'replaceDerivedAliases': OOS.importWrites,
   'refreshPageOrigin': OOS.importWrites,
-  'readPageBodySizes': OOS.largePage,
+  'readPageOrigin': OOS.writeGuards,
+  'listRevivalPages': OOS.writeGuards,
+  'listOriginClaims': OOS.writeGuards,
+  'bindPageOrigin': OOS.writeGuards,
+  'stampPageIngest': OOS.writeGuards,
+  'sealImportedPage': OOS.writeGuards,
+  'readLivePageBody': OOS.writeGuards,
+  'readInlinePageRegions': OOS.writeGuards,
+  'readStoredPageTier': OOS.writeGuards,
+  'readPageIndexingState': OOS.writeGuards,
+  'readPageEmbeddingBudget': OOS.pageEmbeddingBudget,
+  'recordPageEmbeddingHold': OOS.pageEmbeddingBudget,
+  'openPageEmbeddingHold': OOS.pageEmbeddingBudget,
+  'reservePageEmbedding': OOS.pageEmbeddingBudget,
+  'settlePageEmbeddingReservation': OOS.pageEmbeddingBudget,
+  'readEmbeddingCompletion': OOS.embeddingInstall,
+  'lockEffectClaimRow': OOS.embeddingInstall,
+  'lockEmbeddingSwitch': OOS.embeddingInstall,
+  'installChunkEmbeddings': OOS.embeddingInstall,
+  'readPageHiddenFromCaller': OOS.pageVisibility,
+  'readPageWorldVisible': OOS.pageVisibility,
+  'readCallerPageAccess': OOS.pageVisibility,
+  'readWriteVisibilityProbe': OOS.pageVisibility,
+  'readPagePrivacyHidden': OOS.pageVisibility,
+  'readWriterSlugFence': OOS.pageVisibility,
+  'setEffectTransactionLimits': OOS.remoteLinks,
+  'readOwnedLinks': OOS.remoteLinks,
+  'deleteOwnedLinks': OOS.remoteLinks,
+  'readLinkTargetPages': OOS.remoteLinks,
+  'readPageHiddenFromWriter': OOS.remoteLinks,
+  'rearmLinksEffects': OOS.remoteLinks,
+  'hasPendingFactsExtraction': OOS.factsBackstop,
+  'hasCompletedFactsExtraction': OOS.factsBackstop,
   'readStoredBodyBytes': OOS.largePage,
+  'readAdmittedPageRefs': OOS.relationalReads,
+  'readAdmittedPageDateFields': OOS.callerRawSql,
+  'readPageDateFieldsByIds': OOS.callerRawSql,
+  'readPageSynopses': OOS.relationalReads,
+  'readSeedTitleSlugs': OOS.relationalReads,
+  'readPageBodySizes': OOS.largePage,
+  'hasSegmentStorage': OOS.writeGuards,
+  'removeTimelineRows': OOS.pageWriteRows,
+  'updateTimelineDetails': OOS.pageWriteRows,
+  'insertCanonicalTimelineRows': OOS.pageWriteRows,
+  'matchTakeRows': OOS.pageWriteRows,
+  'deleteTakeRows': OOS.pageWriteRows,
+  'stampTakeResolvedAt': OOS.takesPrepare,
+  'recordTakeHoldersUsed': OOS.takesPrepare,
+  'listTakeHoldersAtRows': OOS.takesPrepare,
+  'listFenceRetireCandidates': OOS.trustFence,
+  'readFactPreimages': OOS.callerRawSql,
+  'restoreFactPreimage': OOS.callerRawSql, 'listFactIdsBySourcePrefix': OOS.callerRawSql, 'readGenerationPageRows': OOS.callerRawSql, 'readAtomOriginInput': OOS.callerRawSql, 'lowerTrustTier': OOS.callerRawSql, 'countDerivedRowTaint': OOS.callerRawSql, 'stampPageFrontmatter': OOS.callerRawSql, 'listProducerVersionRows': OOS.callerRawSql, 'listAtomWriteReceipts': OOS.callerRawSql, 'expireFactRows': OOS.callerRawSql, 'readGenerationRestored': OOS.callerRawSql, 'clearTieHeldGenerationRows': OOS.callerRawSql,
+  'readChronicleBackfillBatch': OOS.callerRawSql, 'readChronicleDepthRow': OOS.callerRawSql, 'listChronicleOwnedHashes': OOS.callerRawSql, 'listRetiredGenerationItemKeys': OOS.callerRawSql, 'listEventProjectionRows': OOS.callerRawSql, 'listPageContentHashes': OOS.callerRawSql, 'listLiveGenerationItems': OOS.callerRawSql, 'readEventProjectionId': OOS.callerRawSql, 'pageSlugExists': OOS.callerRawSql, 'deleteEventProjections': OOS.callerRawSql, 'restoreEventProjection': OOS.callerRawSql, 'hasChronicleSkipDecision': OOS.callerRawSql, 'listOrphanedChronicleOwners': OOS.callerRawSql, 'listChronicleEventSlotRows': OOS.callerRawSql, 'listChronicleCoverageGapRows': OOS.callerRawSql,
+  'listFenceFactRows': OOS.trustFence,
+
+
+  'insertTrustProposal': OOS.trustProposals,
+  'getTrustProposal': OOS.trustProposals,
+  'listTrustProposals': OOS.trustProposals,
+  'pendingTrustProposalsFor': OOS.trustProposals,
+  'updatePendingTrustProposalAfter': OOS.trustProposals,
+  'transitionTrustProposal': OOS.trustProposals,
+  'listPendingContradictions': OOS.trustProposals,
+  'hasPersistenceTable': OOS.connectGate,
+  'listManagedRootBindings': OOS.connectGate,
+  'readGraduationGateRow': OOS.connectGate,
+  'listRetiredDeactivations': OOS.connectGate,
+  'readNewestConversationFactId': OOS.factsConversation,
+  'findSpentConversationRequest': OOS.factsConversation,
+  'listConversationBatchRequests': OOS.factsConversation,
+  'readStoredConversationEntry': OOS.factsConversation,
+  'readPrincipalCounters': OOS.factsConversation,
+  'countConversationPagesToExtract': OOS.factsConversation,
+  'listMergedEntityAliases': OOS.factsConversation,
+  'moveConversationSourceWindows': OOS.factsConversation,
+  'stampConversationSourceWindows': OOS.factsConversation,
+  'countActiveConversationFacts': OOS.factsConversation,
+  'readConversationSlotValueHash': OOS.factsConversation,
+  'deleteConversationOutcomeRows': OOS.factsConversation,
+  'listPurgeTombstoneMatches': OOS.factsConversation,
+  'maxConversationRowNum': OOS.factsConversation,
+  'listHeldFactSlots': OOS.factsConversation,
+  'countPageConversationFacts': OOS.factsConversation,
+  'countConversationWindowFacts': OOS.factsConversation,
+  'countConversationFactsOutsideWindows': OOS.factsConversation,
+  'clearConversationPageFacts': OOS.factsConversation,
+  'narrowConversationExpiredCopies': OOS.factsConversation,
+  'findSameClaimFenceRow': OOS.factsConversation,
+  'findOntologyTwin': OOS.factsConversation,
+  'readRelinkSource': OOS.factsConversation,
+  'factRelinkAttemptsTableExists': OOS.factsConversation,
+  'readReextractOutcomeRow': OOS.factsConversation,
+  'listUnbackedConversationRows': OOS.factsConversation,
+  'listUnlinkedConversationRows': OOS.factsConversation,
+  'listEntityHintPages': OOS.factsConversation,
+  'lockPageById': OOS.factsConversation,
+  'listClearedRelinkedFacts': OOS.factsConversation,
+  'countEmbeddedFactsAmong': OOS.factsConversation,
+  // Group A (decide store)
+  'readDecideState': OOS.decideStore,
+  'upsertDecideState': OOS.decideStore,
+  'deleteDecideState': OOS.decideStore,
+  'ensureDecideState': OOS.decideStore,
+  'insertDecideSpend': OOS.decideStore,
+  'dailyDecideSpend': OOS.decideStore,
+  'listDecideSpendBySlot': OOS.decideStore,
+  'insertDecideReceipts': OOS.decideStore,
+  'pruneDecideReceipts': OOS.decideStore,
+  
+  'decideSlotUsage': OOS.decideStore,
+  'decideConflictNoEntityCounts': OOS.decideStore,
+  'listDecideReplayReceipts': OOS.decideStore,
+  'listDecideResolvedModels': OOS.decideStore,
+  'listDecideMixedModelDecisions': OOS.decideStore,
+  'insertDecideCalibration': OOS.decideStore,
+  'storeDecideQualification': OOS.decideStore,
+  'listDecideCalibrations': OOS.decideStore,
+  'getDecideCalibration': OOS.decideStore,
+  'setDecideCalibrationRetired': OOS.decideStore,
   'constructor': OOS.lifecycle,
   'registerBeforeDisconnect': OOS.lifecycle,
   'sql': OOS.lifecycle,
   'engineSql': OOS.helper,
   'directEngineSql': OOS.helper,
   'engineSqlOn': OOS.helper,
   'autocommitSql': OOS.helper,
   'rlsScopeBindingEnabled': OOS.helper,
   'withScopedReadTransaction': OOS.helper,
   'preparationRead': OOS.helper,
+  'ownRawRead': OOS.helper,
+  'lockingPreparationRead': OOS.helper,
+  'configRead': OOS.helper,
+  'cleanupSql': OOS.helper,
+  'engineSqlRead': OOS.helper,
   'jitOffRead': OOS.helper,
   'readTransaction': OOS.helper,
   'connect': OOS.lifecycle,
   'connectedDatabaseUrl': OOS.lifecycle,
   'disconnect': OOS.lifecycle,
   'disconnectInternal': OOS.helper,
   'initSchema': OOS.lifecycle,
   'holdSchemaMigrationLock': OOS.lifecycle,
   'ownerOnlyMarkTriggers': OOS.ownerOnly,
-  'lockRegisteredSourceIds': OOS.wantedLinks,
-  'replaceWantedLinkRows': OOS.wantedLinks,
-  'removeTimelineRows': OOS.pageWriteRows,
-  'updateTimelineDetails': OOS.pageWriteRows,
-  'matchTakeRows': OOS.pageWriteRows,
-  'deleteTakeRows': OOS.pageWriteRows,
   'listIdentityDecisions': OOS.identityDecisions,
   'listRestrictedIdentityMembers': OOS.identityDecisions,
   'applyIdentityDecisions': OOS.identityDecisions,
   'applyForwardReferenceBootstrap': OOS.helper,
   'transaction': OOS.lifecycle,
@@ -537,25 +1275,300 @@ export const DOMAIN_OF: Record<string, string> = {
   'addTag': 'tags', 'removeTag': 'tags', 'getTags': 'tags',
   // timeline
   'addTimelineEntry': 'timeline', 'addTimelineEntriesBatch': 'timeline', 'getTimeline': 'timeline',
   'getTimelineForDate': 'timeline', 'getSince': 'timeline', 'getOnThisDay': 'timeline', 'getLastSeen': 'timeline',
   'upsertEventProjection': 'timeline',
+  // minion jobs (the queue's job statements; pinned by the jobs parity cases)
+  'admitJob': OOS.minionJobs, 'getJob': OOS.minionJobs, 'listJobs': OOS.minionJobs, 'claimNextJob': OOS.minionJobs,
+  'renewJobLease': OOS.minionJobs, 'completeJob': OOS.minionJobs, 'failJob': OOS.minionJobs,
+  'reclaimStalledJobs': OOS.minionJobs, 'deleteTerminalJob': OOS.minionJobs, 'pauseJob': OOS.minionJobs,
+  'resumeJob': OOS.minionJobs, 'resolveParentJob': OOS.minionJobs, 'failParentJob': OOS.minionJobs,
+  'resolveStrandedParents': OOS.minionJobs, 'detachChildJob': OOS.minionJobs, 'updateJobProgress': OOS.minionJobs,
+  'readLiveJobIds': OOS.minionJobs,
+  'addJobTokens': OOS.minionJobs, 'delayActiveJob': OOS.minionJobs, 'releaseWatchdogClaim': OOS.minionJobs, 'releaseClaimForPause': OOS.minionJobs, 'deferClaimForQuietHours': OOS.minionJobs,
+  'markJobWatchdogSuspect': OOS.minionJobs, 'promoteDelayedJobs': OOS.minionJobs, 'cancelJobs': OOS.minionJobs,
+  'killTimedOutJobs': OOS.minionJobs, 'killWallClockJobs': OOS.minionJobs, 'pruneJobs': OOS.minionJobs,
+  'listSynthesisCompletionKeys': OOS.minionJobs, 'listRecentSynthesisCompletions': OOS.minionJobs,
+  'retryJob': OOS.minionJobs, 'postInboxMessage': OOS.minionJobs, 'readJobInbox': OOS.minionJobs,
+  'readChildCompletions': OOS.minionJobs, 'listOpenJobIdsInQueue': OOS.minionJobs,
+  'renewPrivateQueueLease': OOS.minionJobs, 'listOwnedPrivateQueues': OOS.minionJobs,
+  'readPrivateQueueState': OOS.minionJobs, 'listStaleWaitingJobIds': OOS.minionJobs, 'listUnfinishedJobsByName': OOS.minionJobs,
+  'countTtlExpiredWaiting': OOS.minionJobs, 'readJobStats': OOS.minionJobs, 'readQueueFamilyStats': OOS.minionJobs,
+  'hasOverdueWatchdogSuspect': OOS.minionJobs, 'listUnreviewedJobs': OOS.minionJobs,
+  'getFailedJobForRetry': OOS.minionJobs, 'countOpenJobsByOwner': OOS.minionJobs, 'readJobSourceState': OOS.minionJobs, 'lockOAuthClient': OOS.minionJobs, 'listJobPage': OOS.minionJobs, 'listJobAttachmentNames': OOS.minionJobs,
+  'insertJobAttachment': OOS.minionJobs, 'listJobAttachments': OOS.minionJobs, 'getJobAttachment': OOS.minionJobs,
+  'deleteJobAttachment': OOS.minionJobs,
+  'readQueueHealthSignals': OOS.minionJobs,
+  'listWaitingByQueue': OOS.minionJobs,
+  'readQueueDivergence': OOS.minionJobs,
+  'listQueueWedgeCounts': OOS.minionJobs,
+  'listPrivateQueueHealth': OOS.minionJobs,
+  'readWedgeSignals': OOS.minionJobs,
+  'readOldestWaitingAge': OOS.minionJobs, 'readUntakenWaitingJobs': OOS.minionJobs,
+  'countWaitingJobs': OOS.minionJobs, 'countWaitingJobsForNames': OOS.minionJobs,
+  'listStuckActiveJobsByName': OOS.minionJobs,
+  // job counts and last-run reads for the status surfaces (lane L5 group B, engine-sql/jobs-status.ts)
+  'readLastAutopilotCycles': OOS.minionJobs, 'listRecentSourceCycleFailures': OOS.minionJobs,
+  'countJobsByStatus': OOS.minionJobs,
+  'readWaitingQueueDepths': OOS.minionJobs,
+  'readLastCompletedJobAt': OOS.minionJobs,
+  'countTtlCancelledByName': OOS.minionJobs,
+  'readWaitingScopeState': OOS.minionJobs,
+  'countRecentCompletedJobs': OOS.minionJobs,
+  'listRecentFailedJobErrors': OOS.minionJobs,
+  'readQueuedPageChars': OOS.minionJobs,
+  'readSourceJobCounts': OOS.minionJobs,
+  'readEmbedBackfillBySource': OOS.minionJobs,
+  'listStalledEmbedBackfillSources': OOS.minionJobs,
+  'readLastSyncJob': OOS.minionJobs,
+  'readGlobalMaintenanceDeaths': OOS.minionJobs,
+  'readLastFailedGlobalMaintenanceJob': OOS.minionJobs,
+  'listFactsAbsorbJobsStillDead': OOS.minionJobs,
+  'readLegacyJobAuthority': OOS.minionJobs,
+  'readQueuedSpendRows': OOS.minionJobs,
+  'listBuildSkewStacktraceLines': OOS.minionJobs,
+  'countDeadDreamSubmissionRows': OOS.minionJobs,
+  'listFactsAbsorbJobsByKeyPrefix': OOS.minionJobs,
+  'listDeadFactsAbsorbJobsByKeys': OOS.minionJobs,
+  // group D (jobs insight)
+  'readJobInsight': OOS.minionJobs,
+  // group C (spend reservations and lease pressure)
+  'readJobSpendTree': OOS.minionJobs,
+  'insertSpendReservation': OOS.minionJobs,
+  'expireSpendReservations': OOS.minionJobs,
+  'settleSpendReservation': OOS.minionJobs,
+  'markSpendUsageUnknown': OOS.minionJobs,
+  'insertLeasePressure': OOS.minionJobs,
+  'countLeasePressure': OOS.minionJobs,
+  'listRecentLeasePressure': OOS.minionJobs,
+  // spend ledger and client budgets (engine-sql/spend-log.ts)
+  'reserveClientSpend': OOS.minionJobs,
+  'reserveGroupSpend': OOS.minionJobs,
+  'readGroupSpendTotals': OOS.minionJobs,
+  'settleSpendWithLog': OOS.minionJobs,
+  'insertSpendLog': OOS.minionJobs,
+  'sumClientSpendSince': OOS.minionJobs,
+  'readClientBudgetUsd': OOS.minionJobs,
+  'insertOauthClient': OOS.minionJobs,
+  'updateOauthClientBudget': OOS.minionJobs,
+  'readAgentClientSpend': OOS.minionJobs,
+  // oauth_clients rows (engine-sql/oauth-clients.ts)
+  'readOauthClient': OOS.minionJobs,
+  'listOauthClients': OOS.minionJobs,
+  'patchOauthClient': OOS.minionJobs,
+  // access_tokens rows (engine-sql/access-tokens.ts)
+  'insertAccessToken': OOS.minionJobs,
+  'findActiveAccessTokens': OOS.minionJobs,
+  'setAccessTokenMinTrust': OOS.minionJobs,
+  'readLiveAccessTokenScope': OOS.minionJobs,
+  // group B (subagent transcript and tool ledger)
+  'listSubagentMessages': OOS.minionJobs,
+  'countSubagentMessages': OOS.minionJobs,
+  'insertSubagentMessage': OOS.minionJobs,
+  'listSubagentToolExecutions': OOS.minionJobs,
+  'hasSubagentToolExecution': OOS.minionJobs,
+  'listSubagentWriteOutcomes': OOS.minionJobs,
+  'listSubagentOneshotLedger': OOS.minionJobs,
+  'summarizeSubagentToolExecutions': OOS.minionJobs,
+  'listSubagentPutPageSlugs': OOS.minionJobs,
+  'listSubagentPutPageWrites': OOS.minionJobs,
+  'listSubagentRetainedPutPages': OOS.minionJobs,
+  'listSubagentStagedPages': OOS.minionJobs,
+  'listSubagentTimelineAppendCalls': OOS.minionJobs,
+  'recordSubagentToolExecutions': OOS.minionJobs,
+  'startSubagentToolExecution': OOS.minionJobs,
+  'completeSubagentToolExecution': OOS.minionJobs,
+  'failSubagentToolExecution': OOS.minionJobs,
+  // group D (takes, salience and code-edge reads)
+  'countOffGridTakeWeights': OOS.takesReads,
+  'countTakes': OOS.takesReads,
+  'insertImpactLogRow': OOS.refusalSwallowSites,
+  'planFactPurgeTakes': OOS.takesReads,
+  'listTakeRowsForPage': OOS.takesReads,
+  'readTakePreimages': OOS.callerRawSql, 'listHeldFenceTakeRows': OOS.takesReads, 'readLivePageIdBySlug': OOS.extractTakes, 'readPageTierRef': OOS.extractTakes, 'readPageTierRows': OOS.extractTakes, 'pageHasFrontmatterKey': OOS.extractTakes,
+  'listTakeIdsLeavingFence': OOS.extractTakes, 'listTakePreimages': OOS.extractTakes, 'deleteTakesByIds': OOS.extractTakes, 'findTakeId': OOS.extractTakes,
+  'readTakeRowTrust': OOS.takesReads, 'readTakeTrustRef': OOS.takesReads,
+  'listLatestTakeGrades': OOS.takesReads, 'readTakeGrade': OOS.takesReads, 'insertTakeGrade': OOS.takesReads, 'deleteTakeGrade': OOS.takesReads,
+  'readLiveTakePage': OOS.takesReads, 'readTakeClaim': OOS.takesReads, 'upsertTakeHorizon': OOS.takesReads, 'deleteTakeHorizon': OOS.takesReads, 'listTakeHorizons': OOS.takesReads, 'listHorizonScanRows': OOS.takesReads, 'listWaveAppliedTakeIds': OOS.takesReads, 'revertWaveTakeResolutions': OOS.takesReads, 'unapplyWaveTakeGrades': OOS.takesReads, 'purgeTakeNudgesByWave': OOS.takesReads, 'insertTakeNudge': OOS.takesReads, 'listTakeNudges': OOS.takesReads,
+  'listPendingTakeProposals': OOS.takeProposals, 'readTakeProposal': OOS.takeProposals, 'claimTakeProposal': OOS.takeProposals, 'readStrandedTakeProposalClaim': OOS.takeProposals, 'releaseTakeProposalClaim': OOS.takeProposals, 'setTakeProposalPromotedRow': OOS.takeProposals, 'rejectTakeProposal': OOS.takeProposals, 'takeProposalCached': OOS.takeProposals, 'listRejectedTakeProposalClaims': OOS.takeProposals, 'insertTakeProposal': OOS.takeProposals, 'listTakeProposalTombstones': OOS.takeProposals, 'deleteTakeProposalTombstones': OOS.takeProposals, 'listProposeTakesCandidatePages': OOS.takeProposals, 'readOpCheckpointDoc': OOS.takeProposals, 'writeOpCheckpointDoc': OOS.takeProposals, 'listWriteRequestsByRequestId': OOS.takeProposals,
+  'deletePurgedSlugStoreRows': OOS.purgeSlugStores, 'listPageSecretOccurrences': OOS.purgeSlugStores, 'deletePurgedSlugHolds': OOS.purgeSlugStores,
+  'readHeldConcept': OOS.conceptRebuild, 'isConceptStillHeld': OOS.conceptRebuild, 'lockHeldConcept': OOS.conceptRebuild, 'lockLiveConceptMembers': OOS.conceptRebuild, 'listLiveConceptMemberRevisions': OOS.conceptRebuild, 'listConceptIncomingLinks': OOS.conceptRebuild, 'carryConceptIncomingLinks': OOS.conceptRebuild, 'readTombstoneWindow': OOS.conceptRebuild,
+  'readConceptStatedKinds': OOS.callerRawSql, 'readRebuildAccess': OOS.callerRawSql, 'readHeldConceptRows': OOS.callerRawSql,
+  'listCatalogRelations': OOS.graduationCatalog, 'readCatalogSchemaVersion': OOS.graduationCatalog, 'listCatalogForeignKeys': OOS.graduationCatalog,
+  'readExtractReceiptSlot': OOS.extractBookkeeping, 'readExtractReceiptSeal': OOS.extractBookkeeping, 'upsertExtractRollupDay': OOS.extractBookkeeping,
+  'countMcpResolvedTakes': OOS.takesReads,
+  'listTopResolvedTakesForHolder': OOS.takesReads,
+  'listAbandonedTakes': OOS.takesReads,
+  'listTakeSupersessionCandidates': OOS.takesReads,
+  'countZeroWeightWithTakes': OOS.takesReads,
+  'hasCodeEdgesSymbol': OOS.takesReads,
+  // decide family, group B: calibration profiles
+  'getLatestCalibrationProfile': OOS.calibrationProfiles,
+  'isCalibrationProfileUnchanged': OOS.calibrationProfiles,
+  'insertCalibrationProfile': OOS.calibrationProfiles,
+  'readVoiceGateHealth': OOS.calibrationProfiles,
+  'purgeCalibrationProfilesByWave': OOS.calibrationProfiles,
   // cycle locks (retry/direct-pool transport differs per method; the lease statements are pinned by the parity cases)
   'acquireCycleLock': OOS.cycleLocks, 'refreshCycleLock': OOS.cycleLocks, 'releaseCycleLock': OOS.cycleLocks,
   'readCycleLocks': OOS.cycleLocks, 'deleteCycleLock': OOS.cycleLocks, 'deleteCycleLockIfStale': OOS.cycleLocks,
+  'takePageEmbeddingLease': OOS.cycleLocks, 'renewPageEmbeddingLease': OOS.cycleLocks, 'releasePageEmbeddingLease': OOS.cycleLocks,
+  // repair bookkeeping and engine migration (repair-rust lanes and the Rust engine migration reads)
+  'repairBookkeepingReads': OOS.helper,
+  'listOrphanBindings': OOS.repairBookkeeping, 'deleteOrphanBinding': OOS.repairBookkeeping, 'listConnectorSources': OOS.repairBookkeeping,
+  'countConnectorCheckpointsKeyed': OOS.repairBookkeeping, 'deleteOrphanConnectorCheckpoint': OOS.repairBookkeeping,
+  'readLoopFactState': OOS.repairBookkeeping, 'expireSourceFactNow': OOS.repairBookkeeping, 'listManagedSyncOrphanRows': OOS.repairBookkeeping,
+  'listArchivedSourceIds': OOS.repairBookkeeping, 'listManagedSyncFailureKeys': OOS.repairBookkeeping, 'deleteManagedSyncFailureRow': OOS.repairBookkeeping,
+  'deleteManagedSyncManifest': OOS.repairBookkeeping, 'listSourceManagedSyncFailures': OOS.repairBookkeeping, 'deleteManagedSyncFailureObservation': OOS.repairBookkeeping, 'retireManagedSyncCursor': OOS.repairBookkeeping, 'retireManagedSyncPassSlugMode': OOS.repairBookkeeping,
+  'applyManagedSyncRetireLimits': OOS.repairBookkeeping, 'readContentReceiptBinding': OOS.repairBookkeeping,
+  'readConfigForUpdate': OOS.repairBookkeeping, 'readOpCheckpointRecord': OOS.repairBookkeeping, 'writeOpCheckpointRecord': OOS.repairBookkeeping,
+  'listSourceIncarnations': OOS.repairBookkeeping,
+  'clearPageChildOrphans': OOS.repairBookkeeping,
+  'probeTornPages': OOS.repairBookkeeping,
+  'listAccessReaderDrift': OOS.repairBookkeeping,
+  'countAccessReaderDrift': OOS.repairBookkeeping,
+  'deriveAccessReaders': OOS.repairBookkeeping,
+  'readOriginIndexState': OOS.repairBookkeeping,
+  'listOriginTwinCounts': OOS.repairBookkeeping,
+  'listAliasTargets': OOS.repairBookkeeping,
+  'deleteOrphanedAliases': OOS.repairBookkeeping,
+  'listSafeChunksPending': OOS.repairBookkeeping,
+  'listOriginTwinGroups': OOS.repairBookkeeping,
+  'listLegacyOriginPairs': OOS.repairBookkeeping,
+  'listLiveOriginPages': OOS.repairBookkeeping,
+  'listOriginClaimants': OOS.repairBookkeeping,
+  'countLiveFileBackedPages': OOS.repairBookkeeping,
+  'listRepairScanPages': OOS.repairBookkeeping,
+  'listFileTombstones': OOS.repairBookkeeping, 'listUnreviewedSyncTombstones': OOS.repairBookkeeping,
+  'listTwinMergeLosers': OOS.repairBookkeeping,
+  'listPagesByOriginPath': OOS.repairBookkeeping,
+  'countSegmentedOriginPages': OOS.repairBookkeeping,
+  'listSegmentedPageSlugs': OOS.repairBookkeeping,
+  'listProvenAttributionTargets': OOS.repairBookkeeping, 'countUnfilledAttribution': OOS.repairBookkeeping,
+  'listFailedWriteRequests': OOS.repairBookkeeping,
+  'readDriftConflictBounds': OOS.repairBookkeeping,
+  'listDriftConflictGroups': OOS.repairBookkeeping,
+  'readDriftConflictDetails': OOS.repairBookkeeping,
+  'listUntiledSegmentedPages': OOS.repairBookkeeping,
+  'listSourceHoldRecords': OOS.repairBookkeeping,
+  'requestGitHoldRetry': OOS.repairBookkeeping,
+  'detachPageOrigin': OOS.writeGuards,
+  'readPageDatabaseOnlyReason': OOS.writeGuards,
+  'readSourceMaxPageId': OOS.fileClaims,
+  'listFileClaimCandidates': OOS.fileClaims,
+  'bumpPageKnowledgeRevision': OOS.writeGuards,
+  'removePageFrontmatterKeys': OOS.writeGuards,
+  'setPageType': OOS.writeGuards,
+  'readMigrationRows': OOS.engineMigration, 'readMigrationPageColumns': OOS.engineMigration, 'readEngineMigrationHistory': OOS.engineMigration,
+  'countLiveTimelineEntries': OOS.engineMigration, 'readMigrationRederiveState': OOS.engineMigration, 'listManualLinkTransitions': OOS.engineMigration,
+  'readDrainLeaseBeacon': OOS.cycleLocks, 'writeDrainLeaseHolder': OOS.cycleLocks, 'refreshDrainLeaseHolder': OOS.cycleLocks,
+  'releaseDrainLeaseHolder': OOS.cycleLocks,
   // sources
-  'listAllSources': 'sources', 'listSourceLocalPaths': 'sources', 'updateSourceConfig': 'sources', 'getSource': 'sources',
+  'listAllSources': 'sources', 'listSourceLocalPaths': 'sources', 'countRepoBoundSources': 'sources', 'updateSourceConfig': 'sources', 'markSourceSynced': 'sources', 'renameSource': 'sources', 'readFederationExposedPages': OOS.callerRawSql, 'advanceSyncCheckpoint': 'sources',
+  'listLocalPathSources': 'sources', 'listImportOriginDirs': 'sources', 'sampleImportedDirSlugs': 'sources', 'sampleDefaultHashTwinSlugs': 'sources', 'listActiveSourceConfigs': 'sources', 'readPlainSyncSource': OOS.callerRawSql, 'readOwnerOnlySourcesPresent': OOS.callerRawSql, 'readOwnerOnlySourceConfig': OOS.callerRawSql, 'listSourceRoutingRows': 'sources', 'countDefaultSourceSplit': 'sources', 'getSource': 'sources',
+  'listStaleSyncSourceIds': 'sources', 'readSourceRow': 'sources', 'lockSourceRow': 'sources', 'lockSourceForUpdate': 'sources', 'readSourceChunkerVersion': 'sources',
+  'listLiveSlugSourceIds': OOS.listReads,
+  'resolveChainAnchorRows': OOS.listReads,
+  'probeTargetRows': OOS.listReads,
+  'readCompanyBrainEvidenceRows': OOS.listReads,
+  'listCardRows': OOS.listReads,
+  'readShelfPageRows': OOS.listReads,
+  'readFirstLiveSlugAtPath': OOS.listReads,
+  'listPathTwinSlugs': OOS.listReads,
+  'listLiveSlugOrigins': OOS.listReads,
+  'probeRetypeRows': OOS.listReads,
+  'listAliasCandidatePages': OOS.listReads,
+  'listLinkCandidatePages': OOS.listReads,
+  'countLivePagesByType': OOS.listReads,
+  'listTypeOrphanRows': OOS.listReads,
+  'readStaleMentionScan': OOS.listReads,
+  'readClockMillisText': OOS.listReads,
+  'listLiveSourceIncarnations': OOS.listReads,
+  'readAttendanceWindow': OOS.listReads,
+  'listEmailAliasPages': OOS.listReads,
+  'readUploadSessionByRequest': OOS.listReads,
+  'readSourceIncarnationArchived': OOS.listReads,
+  'listEnabledLabelledOnlyMemberIds': OOS.listReads,
+  'readChatCensusRows': OOS.listReads,
+  'readWhoCanReadRows': OOS.listReads,
+  'readPageAccessAllowed': OOS.listReads,
+  'readPageFolderRulesAllowed': OOS.listReads,
+  'countLineageClosingRules': OOS.listReads,
+  'readOpCheckpointCompletedKeys': OOS.listReads,
+  'readForecastPredictions': OOS.listReads,
+  'readPredictionLedgerEvents': OOS.listReads,
+  'readTakeHorizonRows': OOS.listReads,
+  'readLatestTakeGrades': OOS.listReads,
+  'readBeliefCoverageEvents': OOS.listReads,
+  'findCardRows': OOS.listReads,
+  'listSourcePathRows': 'sources',
+  'setSourceChunkerVersion': 'sources', 'isSourceClaimed': 'sources',
+  'countSourcePages': 'sources', 'readSourcesNotReadable': 'sources', 'insertSource': 'sources', 'readSourceDeleteImpact': 'sources', 'deleteSourceRecord': 'sources',
+  'advanceSourceCommit': 'sources', 'listSourcePathPages': 'sources', 'listQuarantinedSlugs': 'sources', 'readRenameIdentityRows': 'sources', 'readLiveIdentityHolders': 'sources', 'readPageSizeRows': 'sources', 'holdPageEmbedding': 'sources', 'readReasonPurgeTombstones': 'sources', 'writeReasonPurgeTombstones': 'sources',
+  'listSourceIds': 'sources', 'readSoleSourceId': 'sources', 'readFirstSourceId': 'sources', 'lockAllSourceRows': 'sources',
+  'readSourceLastCommit': 'sources', 'advanceSourcePurgeEpoch': 'sources', 'readPageIdentity': 'sources', 'writeSourceSyncHeartbeat': 'sources',
+  'writeSourceUpstreamObservation': 'sources',
   // files
   'upsertFile': 'files', 'getFile': 'files', 'listFilesForPage': 'files', 'listFiles': 'files',
+  'hasFileWithHash': OOS.filesOps,
+  'listFileRowsForVerify': OOS.filesOps,
+  'readSourceLocalPathForVerify': OOS.filesOps,
+  'upsertCliFileRow': OOS.filesOps,
+  'upsertRawFileRow': OOS.filesOps,
+  'upsertSyncFileRow': OOS.filesOps,
+  'sourceIdExists': OOS.filesOps,
+  'readPageIdInSource': OOS.filesOps,
+  'readFileOwner': OOS.filesOps,
+  'claimFilePage': OOS.filesOps,
+  'upsertOpFileRow': OOS.filesOps,
+  'listReadableFileRows': OOS.filesOps,
+  'readReadableFileForUrl': OOS.filesOps,
+  'readReadablePageId': OOS.filesOps,
+  'countUnreadableFilesAt': OOS.filesOps,
+  'countFilesRegisteredElsewhere': OOS.filesOps,
+  'registerFileRow': OOS.filesOps,
+  'readReadableFileForVerify': OOS.filesOps,
+  'listReadableFilePaths': OOS.filesOps,
+  'listLiveChunksByIds': OOS.contradictionsCycle,
+  'listLiveTakesByIds': OOS.contradictionsCycle,
+  'listRekeyLosers': OOS.ontologyRepair,
+  'repointSupersededToKept': OOS.ontologyRepair,
+  'clearOntologySlots': OOS.ontologyRepair,
+  'deleteRekeyLosers': OOS.ontologyRepair,
+  'restoreOntologyFact': OOS.ontologyRepair,
+  'listVisiblePageSlugs': OOS.adminReads,
+  'pageTypeTotals': OOS.schemaDetect,
+  'countLivePagesAtPathPrefix': OOS.surfacedReads,
+  'probeUntypedPathPrefix': OOS.surfacedReads,
+  'invalidateQueryCacheRows': OOS.surfacedReads,
+  'insertAccessReadLogRows': OOS.surfacedReads,
+  'pruneAccessReadLog': OOS.surfacedReads,
+  'readAccessReadLog': OOS.surfacedReads,
+  'listAccessReadPageRefs': OOS.surfacedReads,
+  'readAccessReadsOfPages': OOS.surfacedReads,
+  'tallyAccessReadsOfPages': OOS.surfacedReads,
+  'listHandoverReaderPages': OOS.handoverReads,
+  'listHandoverPrefixPages': OOS.handoverReads,
+  'countMemberPage': OOS.handoverReads,
+  'countMemberPageFacts': OOS.handoverReads,
+  'countMemberBoundCredentials': OOS.handoverReads,
+  'readLastUndoneHandoverId': OOS.handoverReads,
+  'readHandoverRow': OOS.handoverReads,
+  'listMemberSourceRows': OOS.handoverReads,
+  'pagePrefixSamples': OOS.schemaDetect,
+  'countPagesByTypeForSource': OOS.schemaDetect,
+  'readPagesForVersionHistory': OOS.adminReads,
+  'readVersionHistoryPageRows': OOS.adminReads,
   // chunks
   'upsertChunks': 'chunks', 'sealChunks': 'chunks', 'getChunks': 'chunks', 'getChunkPage': 'chunks', 'getChunkWindows': 'chunks', 'countStaleChunks': 'chunks', 'sumStaleChunkChars': 'chunks',
   'setPageEmbeddingSignature': 'chunks', 'invalidateStaleSignatureEmbeddings': 'chunks',
   'invalidateContentDriftEmbeddings': 'chunks', 'listStaleChunks': 'chunks',
   'countChunklessPagesWithContent': 'chunks', 'listChunklessPagesWithContent': 'chunks', 'deleteChunks': 'chunks',
   'readEmbeddingStateCounts': 'chunks', 'listEmbeddingStateRows': 'chunks',
-  'allocateBodyOccurrenceIds': OOS.pageBody, 'stageSegmentTexts': OOS.pageBody, 'readSegmentTexts': OOS.pageBody, 'stageManifestRows': OOS.pageBody, 'readManifest': OOS.pageBody, 'stageSegmentChunks': OOS.pageBody, 'createSegmentedPageShell': OOS.pageBody, 'flipBodyGeneration': OOS.pageBody, 'sealSegmentedPage': OOS.pageBody, 'openBodyStaging': OOS.pageBody, 'setBodyStagingState': OOS.pageBody, 'sweepSegments': OOS.pageBody,
+  'listChunkedOccurrences': OOS.segmentedWrites, 'readRetiredChunkVectors': OOS.segmentedWrites, 'hasStaleSegmentChunks': OOS.segmentedWrites, 'retireStaleSegmentChunks': OOS.segmentedWrites, 'readSegmentedProjectionPage': OOS.segmentedWrites, 'allocateBodyOccurrenceIds': OOS.pageBody, 'stageSegmentTexts': OOS.pageBody, 'readSegmentTexts': OOS.pageBody, 'stageManifestRows': OOS.pageBody, 'readManifest': OOS.pageBody, 'readSegmentedEmbedPage': OOS.pageBody, 'stageSegmentChunks': OOS.pageBody, 'createSegmentedPageShell': OOS.pageBody, 'flipBodyGeneration': OOS.pageBody, 'sealSegmentedPage': OOS.pageBody, 'openBodyStaging': OOS.pageBody, 'setBodyStagingState': OOS.pageBody, 'sweepSegments': OOS.pageBody,
   'readSegmentDerivations': OOS.pageBody, 'upsertSegmentDerivations': OOS.pageBody, 'retireSegmentDerivations': OOS.pageBody,
+  'readSegmentedLivePage': OOS.segmentedWrites, 'listSegmentedRechunkCandidates': OOS.segmentedWrites, 'readSegmentedRechunkPage': OOS.segmentedWrites,
+  'listOccurrenceChunks': OOS.segmentedWrites, 'readMaterializingRevision': OOS.segmentedWrites, 'setMaterializingRevision': OOS.segmentedWrites, 'restorePageUpdatedAt': OOS.segmentedWrites,   'readSegmentedRewritePage': OOS.segmentedWrites, 'restorePageDeletedAt': OOS.segmentedWrites, 'lockSegmentedGenerationPage': OOS.segmentedWrites, 'splitManifestGeneration': OOS.segmentedWrites, 'publishRebuiltGeneration': OOS.segmentedWrites, 'setSegmentedVersionHash': OOS.segmentedWrites,   'hasLiveSegmentedPage': OOS.segmentedWrites, 'countSegmentedEmbedRows': OOS.segmentedWrites, 'listSegmentedStaleRows': OOS.segmentedWrites, 'readSegmentChunkInputHashes': OOS.segmentedWrites, 'installSegmentedVectors': OOS.segmentedWrites, 'listLiveEmbedSegments': OOS.segmentedWrites, 'listSegmentChunkRows': OOS.segmentedWrites,
   'getEmbeddingsByChunkIds': 'chunks', 'getChunksWithEmbeddings': 'chunks',
   // facts (incl. the ontology rows of the facts table)
   'insertFact': 'facts', 'expireFact': 'facts', 'insertFacts': 'facts', 'deleteFactsForPage': 'facts',
   'listFactsByEntity': 'facts', 'listFactsSince': 'facts', 'listFactsKeyset': 'facts', 'listFactsBySession': 'facts', 'listSupersessions': 'facts',
   'countUnconsolidatedFacts': 'facts', 'findCandidateDuplicates': 'facts', 'consolidateFact': 'facts',
@@ -570,33 +1583,522 @@ export const DOMAIN_OF: Record<string, string> = {
   'getCalibrationCurve': 'takes', 'addSynthesisEvidence': 'takes',
   // salience
   'batchLoadEmotionalInputs': 'salience', 'setEmotionalWeightBatch': 'salience', 'getRecentSalience': 'salience',
   'listEnrichCandidates': 'salience', 'findAnomalies': 'salience',
   // code-edges
-  'addCodeEdges': 'code-edges', 'deleteCodeEdgesForChunks': 'code-edges', 'getCallersOf': 'code-edges',
+  'addCodeEdges': 'code-edges', 'deleteCodeEdgesForChunks': 'code-edges', 'clearCodeEdgesLeavingChunks': 'code-edges', 'getCallersOf': 'code-edges',
   'getCalleesOf': 'code-edges', 'getEdgesByChunk': 'code-edges',
   'getCodeTraversalCache': 'code-edges', 'putCodeTraversalCache': 'code-edges', 'clearCodeTraversalCache': 'code-edges',
   // cjk-search: the CJK branch of the two keyword methods (cases tagged #cjk)
   'searchKeyword': 'cjk-search', 'searchKeywordChunks': 'cjk-search',
 
   // out of scope
-  'searchTitles': OOS.search, 'countKeywordPages': OOS.search, 'searchKeywordPages': OOS.search, 'searchVector': OOS.search, 'explainVectorSearch': OOS.search,
+  'filterPageIdsByFrontmatter': OOS.search, 'searchTitles': OOS.search, 'countKeywordPages': OOS.search, 'searchKeywordPages': OOS.search, 'searchVector': OOS.search, 'explainVectorSearch': OOS.search,
   'relationalFanout': OOS.enrichment, 'relationalChainHop': OOS.enrichment, 'getBacklinkCounts': OOS.enrichment, 'getAdjacencyBoosts': OOS.enrichment,
   'getContentFlagsByPageIds': OOS.enrichment, 'getUnverifiedExtractionPageIds': OOS.enrichment,
   'getEffectiveDates': OOS.enrichment, 'getSalienceScores': OOS.enrichment, 'resolveAliases': OOS.enrichment,
   'getStats': OOS.stats, 'getHealth': OOS.stats,
   'getConfig': OOS.config, 'setConfig': OOS.config, 'unsetConfig': OOS.config, 'listConfigKeys': OOS.config, 'getAllConfig': OOS.config, 'getConfigValues': OOS.config,
   // import guards (typed reads and writes the default import path runs)
-  'listLocalPathSources': 'sources', 'listSourceRoutingRows': 'sources', 'countDefaultSourceSplit': 'sources', 'listImportOriginDirs': 'sources', 'sampleImportedDirSlugs': 'sources', 'sampleDefaultHashTwinSlugs': 'sources', 'listActiveSourceConfigs': 'sources', 'markSourceSynced': 'sources', 'listSourceRecords': OOS.cliReadsImport, 'readIgnoredPrivacyLabelPages': OOS.entityReads, 'readLivePageFrontmatter': OOS.callerRawSql, 'readGuestSourceRow': OOS.cliReadsImport, 'ownsSchemaTables': OOS.journal, 'readWriterAdminState': OOS.writerAdmin,
+  // persistence declaration (the typed protocol-2 declaration every managed write transaction runs first)
+  'declarePersistence': OOS.persistenceDeclaration,
+  'requireSynchronousCommit': OOS.persistenceDeclaration,
   'readManagedModeRows': OOS.importGuards, 'getSourceStrictness': OOS.importGuards, 'readPersistenceBrainId': OOS.importGuards,
-  'readLocalWriterRow': OOS.importGuards, 'insertLocalWriterRow': OOS.importGuards, 'readTransactionSettings': OOS.importGuards,
-  'applyTransactionSettings': OOS.importGuards, 'readLedgerSource': OOS.importGuards, 'isFolderRestricted': OOS.importGuards,
+  'readLocalWriterRow': OOS.importGuards, 'listLocalWriters': OOS.importGuards, 'insertLocalWriterRow': OOS.importGuards, 'readTransactionSettings': OOS.importGuards,
+  'applyTransactionSettings': OOS.importGuards, 'readCurrentWriteTrust': OOS.importGuards, 'setWriteContext': OOS.importGuards, 'beginSnapshotRead': OOS.importGuards, 'readLedgerSource': OOS.importGuards, 'isFolderRestricted': OOS.importGuards, 'listCoveredSources': OOS.extractTakes,
+  'listAppliedPolicyRevisions': OOS.callerRawSql,
+  'readOAuthClientReceiptGrant': OOS.accessGrants, 'readAccessTokenReceiptGrant': OOS.accessGrants, 'readOAuthClientMemberGrant': OOS.accessGrants,
+  'readAccessTokenMemberGrant': OOS.accessGrants, 'readLocalWriterMemberGrant': OOS.accessGrants, 'readSharedSkillServingEpoch': OOS.accessGrants,
+  'setAccessMemberLabelledOnly': OOS.accessMembers, 'readSharedSkillCatalogIdentity': OOS.sharedSkillMembers,
+  'listSharedSkillCatalogHeads': OOS.sharedSkillMembers, 'readSharedSkillPolicyRow': OOS.sharedSkillMembers,
+  'readSharedSkillPackRow': OOS.sharedSkillMembers,
+  'listSharedSkillFollowSources': OOS.sharedSkillMembers, 'lockSharedSkillBrainId': OOS.sharedSkillMembers,
+  'readSharedSkillMember': OOS.sharedSkillMembers, 'countSharedSkillMembers': OOS.sharedSkillMembers,
+  'enrollSharedSkillMember': OOS.sharedSkillMembers, 'rebindSharedSkillMember': OOS.sharedSkillMembers,
+  'leaveSharedSkillMember': OOS.sharedSkillMembers, 'issueSharedSkillDeliveryBatch': OOS.sharedSkillMembers,
+  'readSharedSkillDeliveryBatch': OOS.sharedSkillMembers, 'acknowledgeSharedSkillDeliveryBatch': OOS.sharedSkillMembers,
+  'writeSharedSkillPolicy': OOS.sharedSkillMembers, 'writeSharedSkillRevision': OOS.sharedSkillMembers,
+  'readSharedSkillRevision': OOS.sharedSkillMembers, 'readLiveMember': OOS.callerRawSql, 'readFolderAccess': OOS.callerRawSql,
+  'upsertSessionState': OOS.callerRawSql, 'listFactProvenance': OOS.callerRawSql, 'listOntologyStreamSlugs': OOS.callerRawSql,
+  'readOntologyRival': OOS.callerRawSql, 'listBeliefStreamSlugs': OOS.callerRawSql, 'listUnreadablePrivacyHoldIds': OOS.callerRawSql,
+  'readSessionCursor': OOS.callerRawSql, 'readDeltaSessionRow': OOS.callerRawSql, 'readCheckpointManifestRow': OOS.callerRawSql,
+  'writeCheckpointManifest': OOS.callerRawSql, 'ageOutSessionState': OOS.callerRawSql, 'capSessionStatePerClient': OOS.callerRawSql,
+  'insertAccessMember': OOS.accessMembers, 'setAccessMemberDisabled': OOS.accessMembers, 'setAccessMemberEmail': OOS.accessMembers,
+  'setAccessMemberKind': OOS.accessMembers, 'tombstoneAccessMember': OOS.accessMembers, 'addAccessGroupMembers': OOS.accessMembers,
+  'removeAccessGroupMembers': OOS.accessMembers, 'deleteAccessGroup': OOS.accessMembers, 'readCredentialBindingForUpdate': OOS.accessMembers,
+  'writeCredentialBinding': OOS.accessMembers, 'writeCredentialReadsUnscoped': OOS.accessMembers,
+  'readMayActFor': OOS.callerRawSql,
+  'readAccessTokenAttest': OOS.accessMembers, 'readOauthClientAttest': OOS.accessMembers,
+  'readAudiencePrincipals': OOS.callerRawSql,
+  'readJobPrincipal': OOS.callerRawSql,
+  // the folder-rule policy members access/policy.ts runs (engine-sql/access-policy.ts)
+  'readAccessStoreConfig': OOS.callerRawSql,
+  'writeAccessStoreConfig': OOS.callerRawSql,
+  'ensureAccessPolicyState': OOS.callerRawSql,
+  'lockAccessPolicy': OOS.callerRawSql,
+  'listAccessRules': OOS.callerRawSql,
+  'readAccessPolicyRevisions': OOS.callerRawSql,
+  'listAccessCoverage': OOS.callerRawSql,
+  'readAccessStateUnreadable': OOS.callerRawSql,
+  'applyAccessRuleChanges': OOS.callerRawSql,
+  'restampAccessWindow': OOS.callerRawSql,
+  'finishAccessRestamp': OOS.callerRawSql,
+  'countAccessFolderDrift': OOS.callerRawSql,
+  'insertAccessPolicyRevision': OOS.callerRawSql,
+  'markAccessRevisionsApplied': OOS.callerRawSql,
+  'approveAccessPolicyRevision': OOS.callerRawSql,
+  'hasAccessPolicyState': OOS.callerRawSql,
+  'listAccessPrefixSlugs': OOS.callerRawSql,
+  'readAccessPolicyMarks': OOS.callerRawSql,
+  'replaceAccessInvalidCoverage': OOS.callerRawSql,
+  // the access setup and policy-store members outside access/policy.ts (engine-sql/access-setup.ts)
+  'listUnboundTokenNames': OOS.callerRawSql,
+  'listUnboundClientIds': OOS.callerRawSql,
+  'readLiveAccessToken': OOS.callerRawSql,
+  'filterUnarchivedSourceIds': OOS.callerRawSql,
+  'listAllUnarchivedSourceIds': OOS.factsTrustSites,
+  'restorePageTrust': OOS.trustFence,
+  'listHeldRows': OOS.trustFence,
+  'listGuardedTakeRows': OOS.extractTakes,
+  'findFuzzyEntityCandidates': OOS.entityReads,
+  'findExactBasenameCandidates': OOS.entityReads,
+  'recordTokenSetupReads': OOS.callerRawSql,
+  'listKeysReadingSource': OOS.callerRawSql,
+  'countCompanyPages': OOS.callerRawSql,
+  'revokeAccessTokenById': OOS.callerRawSql,
+  'readUnfinishedAccessMigration': OOS.callerRawSql,
+  'insertAccessMigration': OOS.callerRawSql,
+  'recordAccessMigrationPhase': OOS.callerRawSql,
+  'switchAccessMigration': OOS.callerRawSql,
+  'listAccessPolicySources': OOS.callerRawSql,
+  'countPeopleFolderPages': OOS.callerRawSql,
+  'listFactsFencePages': OOS.callerRawSql,
+  'listSweepStalePages': OOS.callerRawSql,
+  'listSweepDeferredPages': OOS.callerRawSql,
+  'listPageRefsForSlugs': OOS.callerRawSql,
+  'countOpenPages': OOS.callerRawSql,
+  'readAccessMembers': OOS.callerRawSql,
+  'readAccessCredentials': OOS.callerRawSql,
+  'revokeAccessTokensNamed': OOS.callerRawSql,
+  'revokeLocalWriterRow': OOS.callerRawSql,
+  'revokeAccessToken': OOS.callerRawSql,
+  'deleteOAuthClient': OOS.callerRawSql,
+  'listAccessTokens': OOS.callerRawSql,
+  'readActiveAccessTokenGrant': OOS.callerRawSql,
+  'accessTokenLive': OOS.callerRawSql,
+  'oauthClientLive': OOS.callerRawSql,
+  'readOauthClientColumns': OOS.callerRawSql,
+  'setOauthClientTokenTtl': OOS.callerRawSql,
+  'insertOauthClientGrant': OOS.callerRawSql,
+  'readTokenLifetimeClampedClients': OOS.callerRawSql,
+  'readScopeSourceConfigs': OOS.callerRawSql,
+  'readOauthAccessTokenRows': OOS.callerRawSql,
+  'insertOauthToken': OOS.callerRawSql,
+  'lockActiveAccessTokens': OOS.callerRawSql,
+  'writeAccessTokenGrant': OOS.callerRawSql,
+  'writeAccessTokenPrivateGrant': OOS.callerRawSql,
+  'setAccessTokenReadSharedRevision': OOS.callerRawSql,
+  'lockLegacyAccessTokens': OOS.callerRawSql,
+  'insertOauthCode': OOS.callerRawSql,
+  'readOauthCodeForUpdate': OOS.callerRawSql,
+  'deleteOauthCode': OOS.callerRawSql,
+  'readOauthRefreshTokenForUpdate': OOS.callerRawSql,
+  'deleteOauthRefreshToken': OOS.callerRawSql,
+  'readOauthCodeChallenge': OOS.callerRawSql,
+  'issueOauthTokens': OOS.callerRawSql,
+  'readActiveAccessTokenByHash': OOS.callerRawSql,
+  'touchAccessTokenLastUsed': OOS.callerRawSql,
+  'deleteExpiredOauthCredentials': OOS.callerRawSql,
+  'expireAllOauthCredentials': OOS.callerRawSql,
+  'convertLegacyAccessTokenGrant': OOS.callerRawSql,
+  'readOauthClientForUpdate': OOS.callerRawSql,
+  'readLiveOauthClients': OOS.callerRawSql,
+  'readLiveAccessTokenRows': OOS.callerRawSql,
+  'oauthClientHoldsAuthorization': OOS.callerRawSql,
+  'readSourceArchivedForShare': OOS.callerRawSql,
+  'readSourceAttestState': OOS.callerRawSql,
+  'replaceSourceConfig': OOS.callerRawSql,
+  'persistOauthClientGrant': OOS.callerRawSql,
+  'listAccessTokenRows': OOS.callerRawSql,
+  'lockOauthClientName': OOS.callerRawSql,
+  'readAccessMemberLink': OOS.callerRawSql,
+  'insertAccessMemberLink': OOS.callerRawSql,
+  'deleteAccessMemberLink': OOS.callerRawSql,
+  'listAccessMemberLinks': OOS.callerRawSql,
+  'readCredentialMemberId': OOS.callerRawSql,
+  'listCredentialMemberBindings': OOS.callerRawSql,
+  'listFactSourcePages': OOS.callerRawSql,
+  'readFactWrittenDates': OOS.callerRawSql,
+  'readOwnMemberFactIds': OOS.callerRawSql,
+  'listTypedClaimFactsAtPages': OOS.callerRawSql,
+  'listFactHoldingRefs': OOS.callerRawSql,
+  'pingStore': OOS.callerRawSql,
+  'readJobDataByIdempotencyKey': OOS.callerRawSql,
+  'coalesceOnIdempotencyKey': OOS.callerRawSql,
+  'readLinkedMember': OOS.callerRawSql,
+  'listBudgetOwners': OOS.callerRawSql,
+  'readLatestCatalogProvenanceAudit': OOS.callerRawSql,
+  'listOauthGrantAudit': OOS.callerRawSql,
+  'deleteOauthTokenByHash': OOS.callerRawSql,
+  'softDeleteOauthClient': OOS.callerRawSql,
+  'deleteOauthClientTokens': OOS.callerRawSql,
+  'deleteOauthClientCodes': OOS.callerRawSql,
+  'deleteOauthClientRow': OOS.callerRawSql,
+  'setOauthClientRevision': OOS.callerRawSql,
+  'setOauthClientReadSharedRevision': OOS.callerRawSql,
+  'readSharedSourceRows': OOS.callerRawSql,
+  'insertOauthGrantAudit': OOS.callerRawSql,
+  'countOauthAccessTokens': OOS.callerRawSql,
+  'countMcpRequestsLastDay': OOS.telemetry,
+  'readPendingWriteHealth': OOS.telemetry,
+  'countMcpRequestsLastDayByToken': OOS.telemetry,
+  'listAudienceAccessMembers': OOS.callerRawSql,
+  'readAccessGroups': OOS.callerRawSql, 'listPagesNamingReader': OOS.callerRawSql, 'forgetWakeMember': OOS.callerRawSql,
+  'forgetWakeCredential': OOS.callerRawSql, 'readNewestTimelineEntryId': OOS.callerRawSql, 'readPageReferenceDate': OOS.callerRawSql,
+  'matchHeadStems': OOS.callerRawSql, 'readLivePageFrontmatter': OOS.callerRawSql, 'readEntityAnchoredPages': OOS.callerRawSql,
+  'readImageSealProbe': OOS.callerRawSql, 'readPageChunkerVersion': OOS.callerRawSql, 'readPrefixAnchoredPages': OOS.callerRawSql, 'readPrivateOnlySlugs': OOS.callerRawSql,
+  'readPageTitlesById': OOS.callerRawSql, 'readTextMentionPages': OOS.callerRawSql,
+  // the page-write reads and upkeep that belong to no other domain
+  'readSourceState': OOS.writeMisc,
+  'hasSharedSkillPack': OOS.writeMisc,
+  'isSharedSkillPackMember': OOS.writeMisc,
+  'readPageFileAliases': OOS.writeMisc,
+  'readPageTombstoneSourcePath': OOS.writeMisc,
+  'readOpCheckpointKeys': OOS.writeMisc,
+  'writeOpCheckpointKeys': OOS.writeMisc,
+  'readOpCheckpointRecords': OOS.callerRawSql,
+  'writeOpCheckpointRecords': OOS.callerRawSql, 'readAtomGeneration': OOS.callerRawSql, 'recordAtomGenerationBump': OOS.callerRawSql,
+  'readGitGapSourceRow': OOS.callerRawSql,
+  'countGitGapLivePages': OOS.callerRawSql,
+  'markTransactionReadOnly': OOS.callerRawSql,
+  'listGitGapNewestPages': OOS.callerRawSql,
+  'countGitGapUnreadFacts': OOS.callerRawSql,
+  'readGitGapPageBatch': OOS.callerRawSql,
+  'countGitGapFactsOnPages': OOS.callerRawSql,
+  'countGitGapTimelineOnPages': OOS.callerRawSql,
+  'readGitGapSourceRows': OOS.callerRawSql,
+  'readRetrievalEvent': OOS.callerRawSql,
+  'readPageFeedbackWeights': OOS.callerRawSql,
+  'insertRetrievalEvents': OOS.callerRawSql,
+  'applyRetrievalRatings': OOS.callerRawSql,
+  'readVolunteerUsage': OOS.callerRawSql,
+  'insertVolunteerEvents': OOS.callerRawSql,
+  'deleteVolunteerEventsOlderThan': OOS.callerRawSql,
+  'readPinnedQuestion': OOS.callerRawSql,
+  'listPinnedQuestions': OOS.callerRawSql,
+  'insertPinnedQuestion': OOS.callerRawSql,
+  'listOwnerCredentialRows': OOS.callerRawSql, 'listSharedMemberMigrationRows': OOS.callerRawSql, 'listMarkdownPageSlugs': OOS.callerRawSql,
+  'listAdminClientRows': OOS.callerRawSql,
+  'readSyncImportPageRows': OOS.callerRawSql,
+  'readStoredConfigValue': OOS.callerRawSql,
+  'declareSyncImportPageCursor': OOS.callerRawSql,
+  'fetchSyncImportPageCursor': OOS.callerRawSql,
+  'readAdmittedWriteRequests': OOS.callerRawSql,
+  'readPageRevisionWriter': OOS.callerRawSql,
+  'readRevisionWriterRequest': OOS.callerRawSql,
+  'writeSyncAdmissionStamp': OOS.callerRawSql,
+  'readSyncAdmissionEffects': OOS.callerRawSql,
+  'appendOpCheckpointPaths': OOS.writeMisc,
+  'deleteOpCheckpoint': OOS.writeMisc,
+  'deleteOpCheckpointPaths': OOS.writeMisc,
+  'purgeStaleCheckpoints': OOS.writeMisc,
+  'purgeStaleAppliedCaptures': OOS.writeMisc,
+  'readHealthMemoClock': OOS.writeMisc,
+  'listSynopsisSourceIds': OOS.writeMisc,
+  'readSynopsisTierSources': OOS.synopsisTier,
+  'setSourceContextualMode': OOS.sourceCrMode,
+  'hasSynopsisFrontmatterOverride': OOS.writeMisc,
+  'bumpPageRetrievals': OOS.pageRetrievals,
+  'readAdmissionSource': OOS.writeMisc,
+  'sharedSkillPackTablePresent': OOS.writeMisc,
+  'listSharedSkillPackRoots': OOS.writeMisc,
+  'getWorktreeBinding': OOS.writeMisc, 'listHostTopologyRows': OOS.writeMisc, 'listHostRepositoryRoots': OOS.callerRawSql, 'listPendingGitEffectPaths': OOS.callerRawSql, 'listWorktreeMembers': OOS.writeMisc,
+  'worktreeClaimStore': OOS.worktreeClaim,
+  'readWriterAdminState': OOS.writerAdmin,
+  'writerAdminStore': OOS.writerAdmin,
+  'writerReleaseStore': OOS.writerRelease,
+  'addPersistenceCounters': OOS.writerRelease,
+  'publicationJournalStore': OOS.publicationJournal, 'gitDurabilityStore': OOS.managedOnRust, 'gitEffectStore': OOS.managedOnRust, 'topologyStore': OOS.managedOnRust, 'manualLinkStore': OOS.managedOnRust, 'refreshStore': OOS.managedOnRust, 'groupPublishStore': OOS.managedOnRust, 'runSyncStatement': OOS.managedOnRust,
+  'persistenceUpkeepStore': OOS.callerRawSql,
+  'readWorktreeManifest': OOS.writerAdmin,
+  'readWriterDiagnosticRows': OOS.writerStatus,
+  'readWriterStatusRows': OOS.writerStatus,
+  'listOnboardingSources': OOS.writerStatus,
+  'listBlockingEffectRows': OOS.writerStatus,
+  'listActiveWorktreeRefreshRows': OOS.writerStatus,
+  'readHeadBlockerRows': OOS.headBlocker,
+  'readRecoveringHeadRow': OOS.headBlocker,
+  'readIncompleteSyncReceipt': OOS.checkpointValidation,
+  'readOpenPassWork': OOS.checkpointValidation,
+  'readIncompleteSyncReceiptRows': OOS.checkpointValidation,
+  'readPrivacyOrigin': OOS.labelDoor,
+  'listOriginDependents': OOS.labelDoor,
+  'listCheckoutFiles': OOS.labelDoor,
+  'readPageLabelRow': OOS.labelDoor,
+  'readLabelGuardTiers': OOS.labelDoor,
+  'writePageLabelGuard': OOS.labelDoor,
+  'listPurgeClaimFacts': OOS.pagePurge,
+  'listPurgeClaimTakes': OOS.pagePurge,
+  'listPurgeSegmentClaims': OOS.pagePurge,
+  'listQueuedPagePurges': OOS.pagePurge,
+  'listPageLinkStreams': OOS.pagePurge,
+  'insertPageFactPurges': OOS.pagePurge,
+  'listPageVersionBodiesForPurge': OOS.pagePurge,
+  'readPurgePageBody': OOS.pagePurge,
+  'listPageMirrorFacts': OOS.pagePurge,
+  'listPageMirrorTakeHashes': OOS.pagePurge,
+  'countPageCascadeRows': OOS.pagePurge,
+  'listPageVersionSourcePaths': OOS.pagePurge,
+  'listPagePurgeTombstones': OOS.pagePurge,
+  'listPagePurgeRows': OOS.pagePurge,
+  'deletePagePurgeTombstones': OOS.pagePurge,
+  'deleteFactPurgesByRequests': OOS.pagePurge,
+  'deleteTakePurgesByRequests': OOS.pagePurge,
+  'deletePurgedPageTrustProposals': OOS.pagePurgeSweep,
+  'deletePurgedPageHolds': OOS.pagePurgeSweep,
+  'deletePurgedPageGateReceipts': OOS.pagePurgeSweep,
+  'deletePurgedPageFacts': OOS.pagePurgeSweep,
+  'deletePurgedPageFiles': OOS.pagePurgeSweep,
+  'listPageTimelineReceipts': OOS.pagePurgeSweep,
+  'listPageSegmentShas': OOS.pagePurgeSweep,
+  'countPageManifestRows': OOS.pagePurgeSweep,
+  'deletePageStagings': OOS.pagePurgeSweep,
+  'deletePageSegmentTexts': OOS.pagePurgeSweep,
+  'sweepPageTextsForClaims': OOS.pagePurgeSweep,
+  'listRequestsForSlugs': OOS.pagePurgeJournal,
+  'readJournalCeiling': OOS.pagePurgeJournal,
+  'sweepJournalChunk': OOS.pagePurgeJournal,
+  'readEffectBytes': OOS.pagePurgeJournal,
+  'redactWriteRequestRow': OOS.pagePurgeJournal,
+  'releaseTerminalBytes': OOS.pagePurgeJournal,
+  'deletePurgedFeedbackRows': OOS.pagePurgeScrubs,
+  'deletePurgedNameStoreRows': OOS.pagePurgeScrubs,
+  'clearQueryCache': OOS.pagePurgeScrubs,
+  'relationExists': OOS.purgeReceipt,
+  'readDerivationPurgeState': OOS.purgeReceipt,
+  'listDerivationClaimForms': OOS.callerRawSql,
+  'recordDerivationPurgeRow': OOS.callerRawSql,
+  // The walk's SQL stays in page-body/segment-derive.ts (runDerivationSweep); test/derivation-sweep-sql-pin.test.ts pins it.
+  'continueDerivationSweep': OOS.callerRawSql,
+  'listPurgeOrigins': OOS.pagePurgeHolds,
+  'upsertDerivedOriginPark': OOS.pagePurgeHolds,
+  'recordOwedPurgeRows': OOS.pagePurgeHolds,
+  'deleteOriginHoldRows': OOS.pagePurgeHolds,
+  // the retention purge's bookkeeping (engine-sql/retention-purge.ts)
+  'releaseStaleOriginParkHolds': OOS.callerRawSql,
+  'listOwedPurgeRecords': OOS.callerRawSql,
+  'pruneOwedPurgeRecords': OOS.callerRawSql,
+  'pruneOriginParkRecords': OOS.callerRawSql,
+  'prunePurgeParkRecords': OOS.callerRawSql,
+  'recordPurgeFailureRecord': OOS.callerRawSql,
+  'deletePurgeParkRecord': OOS.callerRawSql,
+  'markPurgeParksInactive': OOS.callerRawSql,
+  'dropRearmedPurgeParks': OOS.callerRawSql,
+  'listReleasedPurgeOrigins': OOS.callerRawSql,
+  'listManagedPurgeCandidates': OOS.callerRawSql,
+  'listExpiringOriginPages': OOS.callerRawSql,
+  'listRederiveHeldConceptIds': OOS.callerRawSql,
+  'listExpiredPages': OOS.callerRawSql,
+  'listExpiredPageIds': OOS.callerRawSql,
+  'listOwedExpiredPages': OOS.callerRawSql,
+  'hasExtractedEvents': OOS.writeMisc,
+  'upsertChronicleRow': OOS.callerRawSql,
+  // the write-time chronicle decision's other statements (engine-sql/chronicle-ledger.ts)
+  'readChronicleRow': OOS.callerRawSql,
+  'hasPendingAutoChronicleRow': OOS.callerRawSql,
+  'countRecentChronicleReservations': OOS.callerRawSql,
+  'reserveChronicleJudgeSlot': OOS.callerRawSql,
+  'pruneChronicleReservations': OOS.callerRawSql,
+  'chronicleStore': OOS.chronicleExecutor,
+  'insertConfigIfAbsent': OOS.callerRawSql,
+  'readPageTruthLead': OOS.callerRawSql,
+  // the reads a page write makes before admission (engine-sql/page-mutation-reads.ts)
+  'readStoredPageHead': OOS.callerRawSql,
+  'readVersionSourcePath': OOS.callerRawSql,
+  'readStoredPageLabels': OOS.enforcedMemberReads,
+  'readMemberPageReadable': OOS.enforcedMemberReads,
+  'readSlugFolderRules': OOS.enforcedMemberReads,
+  'readHiddenPageSlugs': OOS.enforcedMemberReads,
+  // get_page's chunk reads (engine-sql/page-window-chunks.ts)
+  'readWindowChunk': OOS.callerRawSql,
+  'countPageChunks': OOS.callerRawSql,
+  'listActiveAccessMembers': OOS.writeMisc,
+  'hasLabelledOnlyMember': OOS.writeMisc,
+  'hasNonOwnerAccessHolder': OOS.writeMisc,
+  'hasLabelledOnlyMemberAmong': OOS.surfacedReads,
+  'expireMemoryProposals': OOS.writeMisc,
+  'attachSourcePath': OOS.writeMisc,
+  'listAwaitingMemoryProposals': OOS.writeMisc, 'readMemoryProposal': OOS.writeMisc,
+  'purgeMemoryProposals': OOS.writeMisc, 'readPendingProposalSummary': OOS.writeMisc,
+  'listMemoryProposalRows': OOS.writeMisc,
+  'listOwnerProposalRows': OOS.writeMisc,
+  'writeMiscReads': OOS.helper, 'writeMiscRead': OOS.helper,
+  'readWriteAttributionNames': OOS.writeAttribution,
+  'readPageRevisionAttribution': OOS.writeAttribution,
+  'readVersionAttributions': OOS.writeAttribution,
+  'readOldestVersionAttribution': OOS.writeAttribution,
+  'readRowAttribution': OOS.writeAttribution,
+  'attributionReads': OOS.helper,
+  // the write journal (typed admission, claim, completion, limit and hold reads)
+  'readJournalLimitRows': OOS.journal, 'readHeldPageRows': OOS.journal, 'readHeldHitRows': OOS.journal, 'readSourceRequestById': OOS.journal, 'listSourceRequestsByRequestId': OOS.journal, 'listRetryTrackedEffects': OOS.journal, 'lockEffectRow': OOS.journal, 'readHeldCoverageRows': OOS.journal, 'listFenceHoldRows': OOS.journal,
+  'readWriteRequest': OOS.journal, 'readWriteRequestById': OOS.journal, 'readWriteRequestProgress': OOS.journal, 'countOutstandingBySource': OOS.journal, 'readWorktreeAdmission': OOS.journal, 'completeSyncedRefresh': OOS.journal,
+  'hasDeferralRoom': OOS.journal, 'readRefreshTiming': OOS.journal, 'countHeldBehindImport': OOS.journal, 'ownsSchemaTables': OOS.journal, 'readCounterRows': OOS.journal, 'readAdmissionRate': OOS.journal,
+  'lockPersistenceCounters': OOS.journal, 'readFenceOriginGone': OOS.journal, 'lockGenerationKey': OOS.journal, 'clearFenceHoldRows': OOS.journal, 'readFenceHoldFiles': OOS.journal, 'readLiveGenerationRow': OOS.journal,
+  'activateGenerationRows': OOS.journal, 'recordHeldGenerationRow': OOS.journal, 'heldGenerationRowsForInput': OOS.journal, 'readHeldGenerationContext': OOS.journal, 'liveGenerationForOperation': OOS.journal, 'countGenerationAttempt': OOS.journal,
+  'clearGenerationAttempts': OOS.journal, 'readGenerationValve': OOS.journal, 'bumpGenerationValve': OOS.journal, 'scrubGenerationPageRows': OOS.journal, 'scrubGenerationTextRows': OOS.journal, 'recordGenerationActivation': OOS.journal,
+  'markGenerationActivated': OOS.journal, 'readGenerationActivationState': OOS.journal, 'settleGenerationMember': OOS.journal, 'listPendingGenerationMembers': OOS.journal, 'listGenerationOrphanCandidates': OOS.journal, 'readGenerationItemsByIds': OOS.journal,
+  'listUnmatchedGenerationRows': OOS.journal, 'listRestorableGenerationRows': OOS.journal, 'listHeldGenerationRows': OOS.journal, 'readHeldGenerationProposal': OOS.journal, 'listGenerationSourceIncarnations': OOS.journal, 'listRecordedFenceItemKeys': OOS.journal,
+  'hasBodylessPageVersion': OOS.journal, 'listFenceVersionBodies': OOS.journal, 'moveKeptFactRows': OOS.journal, 'readGenerationFenceBlocks': OOS.journal, 'listOwnedGenerationItems': OOS.journal, 'readLiveGenerationId': OOS.journal,
+  'readOAuthClientWriteGrant': OOS.journal, 'readAccessTokenWriteGrant': OOS.journal, 'shareLockWriteCredential': OOS.journal,
+  'insertWriteRequest': OOS.journal, 'stampWriteClaim': OOS.journal, 'lockWriteRequest': OOS.journal, 'completeWriteRow': OOS.journal, 'insertWriteRequestGroup': OOS.journal, 'readWriteRequestsByRequestIds': OOS.journal,
+  'readOwnerHostBinding': OOS.journal, 'lockWriteRequestsById': OOS.journal, 'compactTerminalIntent': OOS.journal,
+  'readWriteRequestsByRequestId': OOS.journal, 'listWriteRequestRows': OOS.journal,
+  'cancelWriteRow': OOS.journal,
+  'insertPublicationEffects': OOS.journal,
+  'insertWithdrawalEffects': OOS.journal,
+  'listHostConsumerRows': OOS.journal, 'probeLiveConsumerRows': OOS.journal, 'renewConsumerRow': OOS.journal, 'deleteConsumerRow': OOS.journal,
+  'stampWorktreeHeartbeats': OOS.journal,
+  // entity and mention reads the CLI made through executeRaw
+  'readMentionLastPass': OOS.entityReads, 'countPagesDueForMentions': OOS.entityReads, 'countPagesDueForMentionsAt': OOS.entityReads, 'readIdentitySiblingCandidates': OOS.entityReads, 'readSiblingGroupRows': OOS.entityReads,
+  'findExactSlug': OOS.entityReads, 'readExtractionLagCounts': OOS.entityReads, 'readIgnoredPrivacyLabelPages': OOS.entityReads,
+  'readSourceMembership': OOS.journal, 'findTopologyChanges': OOS.journal, 'readTopologyChangeDigest': OOS.journal, 'renewWriteClaim': OOS.journal, 'releaseUnpublishedClaim': OOS.journal, 'expireStaleWriteClaims': OOS.journal,
+  'readSegmentedPageSealed': OOS.callerRawSql, 'storeSegmentDerivationsIfLive': OOS.callerRawSql, 'listMentionSourceIds': OOS.callerRawSql, 'writeMentionIndexStatus': OOS.callerRawSql, 'lockMentionSources': OOS.callerRawSql, 'listMentionLinkOrigins': OOS.callerRawSql, 'deleteSourceMentionLinks': OOS.callerRawSql, 'clearMentionSourceIndex': OOS.callerRawSql, 'listStaleDerivedAliasSlugs': OOS.callerRawSql, 'deleteDerivedAliasesForSlugs': OOS.callerRawSql, 'listAliasDuePages': OOS.callerRawSql, 'listDerivedAliasRows': OOS.callerRawSql, 'readMentionPageRevisions': OOS.callerRawSql, 'insertDerivedAliasRows': OOS.callerRawSql, 'upsertPageAliasState': OOS.callerRawSql, 'listMentionCandidatePages': OOS.callerRawSql, 'listGazetteerEntryKeys': OOS.callerRawSql, 'listMentionLinkersOfTargets': OOS.callerRawSql, 'lockMentionEntries': OOS.callerRawSql, 'applyGazetteerEntryChanges': OOS.callerRawSql, 'resetMentionRevisions': OOS.callerRawSql, 'readMentionGenerations': OOS.callerRawSql, 'listMentionDuePages': OOS.callerRawSql, 'listPageOutLinks': OOS.callerRawSql, 'deleteLinksById': OOS.callerRawSql, 'upsertPageMentionState': OOS.callerRawSql, 'readMentionStatusStates': OOS.callerRawSql, 'readMentionPolicyFingerprints': OOS.callerRawSql, 'resetSourceMentionIndexRevisions': OOS.callerRawSql, 'listLivePageSourceIds': OOS.callerRawSql, 'listGazetteerPages': OOS.callerRawSql, 'listGazetteerAliases': OOS.callerRawSql, 'readPageStampTimes': OOS.callerRawSql, 'readPageRevisionForShare': OOS.callerRawSql, 'readExplainPage': OOS.callerRawSql, 'readExplainScanPage': OOS.callerRawSql, 'countMentionLinksTo': OOS.callerRawSql, 'readPageNameText': OOS.callerRawSql, 'listFrontmatterAliasNorms': OOS.callerRawSql, 'listRejectedDeclarationPages': OOS.callerRawSql,
+  'readRetirementHop': OOS.callerRawSql, 'readEntityCardRows': OOS.callerRawSql,
+  'readLiveSlugs': OOS.callerRawSql, 'readLivePageTypes': OOS.callerRawSql, 'readTrigramCandidates': OOS.callerRawSql, 'readPrefixCandidates': OOS.callerRawSql, 'readPrefixDirs': OOS.callerRawSql, 'readPrefixTitleMatches': OOS.callerRawSql, 'readNamedEntitySlugs': OOS.callerRawSql,
+  'hasClaimableWrite': OOS.journal, 'selectClaimableWrite': OOS.journal, 'selectClaimableLaneHead': OOS.journal, 'stampLaneHeadClaim': OOS.journal, 'reclaimReleasedWrite': OOS.journal, 'chargeTransientInterruption': OOS.journal, 'directRawSql': OOS.helper,
+  'readTopologyChange': OOS.journal, 'insertTopologyChange': OOS.journal, 'listTopologyRecoveries': OOS.journal,
+  'claimHousekeepingTurn': OOS.journal, 'completeHousekeepingTurn': OOS.journal, 'readReceiptBudget': OOS.journal,
+  'listCompactableReceipts': OOS.journal, 'readReceiptCompactionWindow': OOS.journal, 'listReceiptCompactionCandidates': OOS.journal,
+  'countKeptFailedReceipts': OOS.journal, 'listReservationsAfter': OOS.journal, 'listTrueUpRequests': OOS.journal, 'listWriteRequestsByRequestIds': OOS.journal, 'trueUpReservations': OOS.journal,
+  'readMentionIndexStatus': OOS.callerRawSql, 'countLivePagesInSource': OOS.callerRawSql, 'countMentionDueSince': OOS.callerRawSql,
+  'recountMentionIndexStatus': OOS.callerRawSql, 'listUnretiredPagesBySlugPattern': OOS.entityReads, 'listNameVariantCandidates': OOS.entityReads, 'listVisibleNameVariantCandidates': OOS.entityReads, 'listNameVariantCardCandidates': OOS.entityReads, 'readVisibleVariantPages': OOS.entityReads,
+  'countDistinctInboundLinkers': OOS.entityReads,
+  'claimNotifierLease': OOS.notifier, 'listNotifierHostSourceRows': OOS.notifier,
+  'readNotifierLease': OOS.notifier, 'holdsNotifierLease': OOS.notifier, 'releaseNotifierLease': OOS.notifier,
+  'readNotifierSources': OOS.notifier, 'writeNotifierState': OOS.notifier, 'writeNotifierCoverage': OOS.notifier,
+  'recordNotifierSyncerHost': OOS.notifier, 'readNotifierStatusRows': OOS.notifier, 'hasNotifierCoverage': OOS.notifier,
+  'upsertWantedMarker': OOS.notifier, 'attachWantedMarkerJob': OOS.notifier, 'readWantedMarkers': OOS.notifier, 'readDueWantedMarkers': OOS.notifier, 'pruneSatisfiedWantedMarkers': OOS.notifier, 'clearWantedMarker': OOS.notifier, 'settleFreshnessMarker': OOS.notifier, 'listSourceWantedMarkers': OOS.notifier, 'readFirstDue': OOS.notifier,
+  'readSourceSyncShape': OOS.notifier, 'readNotifierFirstDue': OOS.notifier, 'readDrainHolderProgress': OOS.notifier,
+  'readCapacityForecastInputs': OOS.journal, 'listPendingSegmentedProjections': OOS.journal, 'selectProjectionWindowJobs': OOS.journal,
+  'claimSegmentedProjection': OOS.journal, 'renewSegmentedProjectionClaim': OOS.journal, 'releaseSegmentedProjectionClaim': OOS.journal,
+  'deleteProjectionJob': OOS.journal, 'markProjectionRebuildFailed': OOS.journal,
+  'readWriterVersionCutoff': OOS.writerVersions, 'listWriterVersions': OOS.writerVersions, 'recentWriterVersions': OOS.writerVersions,
+  'readSegmentedGateEvidence': OOS.writerVersions,
+  'listGatedMirrorRequests': OOS.effectScans, 'listEffectRecoveries': OOS.effectScans, 'selectClaimableEffect': OOS.effectScans, 'readRequestEffects': OOS.effectScans, 'listEmbeddingCandidates': OOS.effectScans,
+  'listOverdueHeldWrites': OOS.ownerScans, 'lockOverdueHold': OOS.ownerScans, 'listOwnerRecoveryHeads': OOS.ownerScans,
+  'listResumableRefreshes': OOS.ownerScans, 'listSourceLastCommits': OOS.ownerScans,
+  'stampEffectClaim': OOS.effectWorker, 'claimEffectRecovery': OOS.effectWorker, 'claimCoalescedGitEffects': OOS.effectWorker, 'renewEffectClaim': OOS.effectWorker, 'advanceEffectRow': OOS.effectWorker, 'completeEffectRow': OOS.effectWorker, 'retryEffectRow': OOS.effectWorker, 'retryBusyEffectRow': OOS.effectWorker, 'requeueEffectRow': OOS.effectWorker, 'parkEffectRow': OOS.effectWorker, 'failEffectRow': OOS.effectWorker, 'readMirrorGateRows': OOS.effectWorker, 'lockEffectGuard': OOS.effectWorker, 'hasRearmableTargets': OOS.effectWorker, 'probeIdleWork': OOS.effectWorker,
+  'probeNoopEmbeddingSettle': OOS.noopSettle, 'lockNoopEmbeddingWindow': OOS.noopSettle, 'readNoopEmbeddingCandidates': OOS.noopSettle, 'settleNoopEmbeddingRows': OOS.noopSettle,
   'logIngest': OOS.ingest, 'getIngestLog': OOS.ingest,
   'logEvalCandidate': OOS.eval, 'listEvalCandidates': OOS.eval, 'deleteEvalCandidatesBefore': OOS.eval,
   'logEvalCaptureFailure': OOS.eval, 'listEvalCaptureFailures': OOS.eval,
   'getDreamVerdict': OOS.dream, 'putDreamVerdict': OOS.dream, 'sweepDreamVerdicts': OOS.dream,
+  'listDreamQueueCandidates': OOS.dreamCycle, 'listLiveDreamCycleLocks': OOS.dreamCycle, 'readDreamJobStatus': OOS.dreamCycle, 'ensureDreamMapConfigRow': OOS.dreamCycle, 'lockDreamMapConfigRow': OOS.dreamCycle, 'writeDreamMapConfigRow': OOS.dreamCycle, 'recordDreamBreakerReset': OOS.dreamCycle, 'stampDreamPageProvenance': OOS.dreamCycle, 'listDreamPageIds': OOS.dreamCycle, 'countDreamProvenancePages': OOS.dreamCycle, 'readDreamDeferralReceipt': OOS.dreamCycle, 'listConsolidationClaimValues': OOS.dreamCycle, 'setConsolidatedFactValidUntil': OOS.dreamCycle, 'listReadersSourcedFactIds': OOS.dreamCycle, 'findConsolidationPageIds': OOS.dreamCycle, 'readConsolidationTakesMaxRowNum': OOS.dreamCycle, 'findConsolidatedTakes': OOS.dreamCycle, 'refreshConsolidatedTakeSource': OOS.dreamCycle, 'findConsolidatedTakeIds': OOS.dreamCycle, 'listConsolidationClaimShapes': OOS.dreamCycle, 'listRetainedDreamOutputSources': OOS.dreamCycle, 'readDreamSourceIncarnation': OOS.dreamCycle, 'listDreamAtomPages': OOS.dreamCycle, 'listSynthesisPageBodies': OOS.dreamCycle, 'listLaterPersistenceRequests': OOS.dreamCycle, 'listCommittedOutputRequests': OOS.dreamCycle, 'readDreamVerifyEpoch': OOS.dreamCycle, 'listDreamJobCreatedAt': OOS.dreamCycle, 'readDreamPreRunRevision': OOS.dreamCycle, 'listCompletedSynthJobs': OOS.dreamCycle, 'countCoalescibleSynthJobs': OOS.dreamCycle, 'listWaitingChildJobIds': OOS.dreamCycle, 'listDreamChildJobTimings': OOS.dreamCycle, 'countRecentDreamSynthSubmissions': OOS.dreamCycle,
   'putRawData': OOS.raw, 'getRawData': OOS.raw,
+  // Group C: decide proposals and review proposals
+  'insertDecideProposal': OOS.decideProposals,
+  'getDecideProposal': OOS.decideProposals,
+  'listDecideProposalIds': OOS.decideProposals,
+  'listDecideProposals': OOS.decideProposals,
+  'transitionDecideProposal': OOS.decideProposals,
+  'listDecideProposedPairs': OOS.decideProposals,
+  'insertDecideReviewProposal': OOS.decideProposals,
+  'listDecideReviewProposals': OOS.decideProposals,
+  'getDecideReviewProposal': OOS.decideProposals,
+  'transitionDecideReviewProposal': OOS.decideProposals,
+  'listDecideReviewProposalIds': OOS.decideProposals,
+  'readProposalReviewRates': OOS.decideProposals,
+  'listDueDecideReviewQueue': OOS.decideProposals,
+  'applyDecideReviewQueue': OOS.decideProposals,
+  'listDueDecideSweepDeferred': OOS.decideProposals,
+  'applyDecideSweepDeferred': OOS.decideProposals,
+  // group A of jobs-tables (Wakeshift report-back tables)
+  'openWakeWatch': OOS.minionJobs, 'listWakeWatches': OOS.minionJobs, 'endWakeWatches': OOS.minionJobs, 'countWakeWatches': OOS.minionJobs,
+  'readWakeDoctor': OOS.minionJobs, 'countPendingWakeForgets': OOS.minionJobs, 'listWakeCrons': OOS.minionJobs, 'addWakeCron': OOS.minionJobs,
+  'removeWakeCron': OOS.minionJobs, 'hasWakeCron': OOS.minionJobs, 'recordWakeCronRun': OOS.minionJobs, 'hasWakeTermsAcceptance': OOS.minionJobs,
+  'recordWakeTermsAcceptance': OOS.minionJobs, 'listDueWakeWatches': OOS.minionJobs, 'claimWakeWatch': OOS.minionJobs, 'settleWakeWatch': OOS.minionJobs,
+  'queueWakeForget': OOS.minionJobs, 'claimWakeForgets': OOS.minionJobs, 'settleWakeForget': OOS.minionJobs,
+  // facts-repair-sites: the repair, doctor and write-path statements that ran through executeRaw
+  'listActiveSourceIds': OOS.factsRepairSites,
+  'readRepairBrainId': OOS.factsRepairSites,
+  'listAgentSessionTakeCandidates': OOS.factsRepairSites,
+  'listSettledSessionFacts': OOS.factsRepairSites,
+  'reattributeSessionFacts': OOS.factsRepairSites,
+  'retireSessionTakes': OOS.factsRepairSites,
+  'listFenceRewriteRows': OOS.factsRepairSites,
+  'listOtherAttributedFactIds': OOS.factsRepairSites,
+  'listInactiveTakeIds': OOS.factsRepairSites,
+  'expireCapturedFacts': OOS.factsRepairSites,
+  'listExpiredFactIds': OOS.factsRepairSites,
+  'readEntityRehomeState': OOS.factsRepairSites,
+  'rehomeEntityFacts': OOS.factsRepairSites,
+  'countSegmentedCensusPages': OOS.factsDoctorSites,
+  
+  'readFactTableCatalog': OOS.factsDoctorSites,
+  'readFactEntitySlugById': OOS.factsTrustSites,
+  'readSupersessionReplacement': OOS.factsTrustSites,
+  'linkSupersededFact': OOS.factsTrustSites,
+  'listLivePageTitles': OOS.factsTrustSites,
+  'listPageAliasNames': OOS.factsTrustSites,
+  'listCaptureDuplicateCandidates': OOS.factsTrustSites,
+  'computeFactFingerprints': OOS.factsTrustSites,
+  'listClaimConflictPairs': OOS.factsTrustSites,
+  'countClaimConflictPairs': OOS.factsTrustSites,
+  'listUnarchivedSourceRows': OOS.factsTrustSites,
+  'readPendingWriteReceipt': OOS.factsRestSites,
+  'lockSourceShared': OOS.factsRestSites,
+  'listOversizedStaleFacts': OOS.factsRestSites,
+  'listLivePersonTitles': OOS.factsRestSites,
+  'listLiveEntityPages': OOS.factsRestSites,
+  'readLiveFactEntityPage': OOS.factsRestSites,
+  'lockAgentWritebackSetting': OOS.factsRestSites,
+  'listFactsToRetireFromPage': OOS.factsRestSites,
+  'listContestedProposalPairs': OOS.factsRestSites,
+  'recordDerivationEdges': OOS.factsRestSites,
+  'listDerivedRows': OOS.factsRestSites,
+  'expireDerivedFacts': OOS.factsRestSites,
+  'deactivateDerivedTakes': OOS.factsRestSites,
+  'softDeleteDerivedPages': OOS.factsRestSites,
+  'markNeedsRederive': OOS.factsRestSites,
+  'readMemberPageWithdrawal': OOS.factsRestSites,
+  'readClaimWithdrawal': OOS.factsRestSites,
+  'readFactVisibility': OOS.factsRestSites,
+  'readReplacementTarget': OOS.factsRestSites,
+  'readPairFactRow': OOS.factsRestSites,
+  'expireSupersededFact': OOS.factsRestSites, 'retireSupersededFact': OOS.factsRestSites,
+  'restoreSupersededFact': OOS.factsRestSites,
+  'readFactForForget': OOS.factsRestSites,
+  'expireFactSuperseded': OOS.factsRestSites,
+  'expireFactAtDate': OOS.factsRestSites,
+  'readWithdrawalAnchor': OOS.factsRestSites,
+  'readFactActivity': OOS.factsRestSites,
+  'readReviewAcceptedMark': OOS.factsRestSites,
+  'readFactsFtsIndexState': OOS.factsRestSites,
+  'swapFactsFtsIndex': OOS.factsRestSites,
+  'readFactsEmbeddingColumn': OOS.factsRecallSites,
+  'listNearestFacts': OOS.factsRecallSites,
+  'listSlotRows': OOS.factsRecallSites,
+  'listPoolUnbackedKeys': OOS.factsRecallSites,
+  'listCallOffCueFacts': OOS.factsRecallSites,
+  'listPoolEntityPairs': OOS.factsRecallSites,
+  'listFactRowsByIds': OOS.factsRecallSites,
+  'listPooledFactRows': OOS.factsRecallSites,
+  'countArchivedEmbeddingWork': OOS.embedStaleWork,
+  'countEmbedPendingProjections': OOS.embedStaleWork,
+  'listEmbedPendingProjections': OOS.embedStaleWork,
+  'listEmbedProjectionRepairPages': OOS.embedStaleWork,
+  'readPageIsSegmented': OOS.embedStaleWork,
+  'hasEmbeddingSignatureDrift': OOS.embedStaleWork,
+  'readPageProvenanceComplete': OOS.embedStaleWork,
+  'lockContentDriftState': OOS.embedStaleWork,
+  'invalidateContentDriftChunks': OOS.embedStaleWork,
+  'listUnembeddedChunkIndexes': OOS.embedStaleWork,
+  'sumEmbedBackfillChars': OOS.embedStaleWork,
+  'countLiveSegmentedPages': OOS.doctorTallies,
+  'countValidityLapsedFacts': OOS.doctorTallies,
+  'countOrphanEventProjections': OOS.doctorTallies,
+  'listReadablePageSlugs': OOS.factsQuotedReads,
 };
 
 /** Every own member of PostgresEngine.prototype (methods + accessors), sorted. */
 export function prototypeMembers(): string[] {
   return Object.getOwnPropertyNames(PostgresEngine.prototype).sort();
@@ -975,20 +2477,57 @@ export const SQL_CASES: SqlCase[] = [
   ]),
 
   // ── sources ──
   ...variants('listAllSources', [['default', (e) => e.listAllSources()]]),
   ...variants('listSourceLocalPaths', [['default', (e) => e.listSourceLocalPaths()]]),
-  ...variants('updateSourceConfig', [['default', (e) => e.updateSourceConfig(SRC, { federated: true })]]),
-  ...variants('getSource', [['default', (e) => e.getSource(SRC)]]),
+  ...variants('countRepoBoundSources', [['default', (e) => e.countRepoBoundSources()]]),
   ...variants('listLocalPathSources', [['default', (e) => e.listLocalPathSources()]]),
+  ...variants('listSourcePathRows', [['default', (e) => e.listSourcePathRows()]]),
   ...variants('listSourceRoutingRows', [['default', (e) => e.listSourceRoutingRows()]]),
   ...variants('countDefaultSourceSplit', [['default', (e) => e.countDefaultSourceSplit()]]),
+  ...variants('updateSourceConfig', [['default', (e) => e.updateSourceConfig(SRC, { federated: true })]]),
+  ...variants('markSourceSynced', [['default', (e) => e.markSourceSynced(SRC)]]),
   ...variants('listImportOriginDirs', [['default', (e) => e.listImportOriginDirs(SRC)]]),
   ...variants('sampleImportedDirSlugs', [['default', (e) => e.sampleImportedDirSlugs(SRC, ['file:///notes'])]]),
   ...variants('sampleDefaultHashTwinSlugs', [['default', (e) => e.sampleDefaultHashTwinSlugs(SRC)]]),
   ...variants('listActiveSourceConfigs', [['default', (e) => e.listActiveSourceConfigs()]]),
-  ...variants('markSourceSynced', [['default', (e) => e.markSourceSynced(SRC)]]),
+  ...variants('advanceSyncCheckpoint', [['default', (e) => e.advanceSyncCheckpoint({ sourceId: SRC, incarnation: '00000000-0000-4000-8000-000000000000', commit: 'c1', from: null, acceptAtCommit: false, slugMode: 'git-root', keepPinnedSlugMode: false })]]),
+  ...variants('renameSource', [['default', (e) => e.renameSource(SRC, 'Name')]]),
+  ...variants('getSource', [['default', (e) => e.getSource(SRC)]]),
+  ...variants('listStaleSyncSourceIds', [['default', (e) => e.listStaleSyncSourceIds()]]),
+  ...variants('listSourceIds', [['default', (e) => e.listSourceIds()]]),
+  ...variants('readSoleSourceId', [['default', (e) => e.readSoleSourceId()]]),
+  ...variants('readFirstSourceId', [['default', (e) => e.readFirstSourceId()]]),
+  ...variants('lockAllSourceRows', [['update', (e) => e.lockAllSourceRows('update')], ['share', (e) => e.lockAllSourceRows('share')]]),
+  ...variants('readSourceRow', [['default', (e) => e.readSourceRow(SRC)]]),
+  ...variants('lockSourceRow', [['default', (e) => e.lockSourceRow(SRC)]]),
+  ...variants('lockSourceForUpdate', [['default', (e) => e.lockSourceForUpdate(SRC)]]),
+  ...variants('readSourceChunkerVersion', [['default', (e) => e.readSourceChunkerVersion(SRC)]]),
+  ...variants('isSourceClaimed', [['default', (e) => e.isSourceClaimed(SRC)]]),
+  ...variants('readSourceLastCommit', [['default', (e) => e.readSourceLastCommit(SRC)]]),
+  ...variants('setSourceChunkerVersion', [['default', (e) => e.setSourceChunkerVersion(SRC, '7')]]),
+  ...variants('countSourcePages', [['default', (e) => e.countSourcePages(SRC)], ['includeDeleted', (e) => e.countSourcePages(SRC, { includeDeleted: true })]]),
+  ...variants('readPageIdentity', [['default', (e) => e.readPageIdentity(1)]]),
+  ...variants('writeSourceSyncHeartbeat', [['default', (e) => e.writeSourceSyncHeartbeat(SRC)]]),
+  ...variants('writeSourceUpstreamObservation', [['default', (e) => e.writeSourceUpstreamObservation(SRC, { checkedAt: '2026-01-02T03:04:05.000Z', commit: 'c1', behind: 2 })]]),
+  ...variants('readSourcesNotReadable', [
+    ['default', (e) => e.readSourcesNotReadable([SRC], { facts: false, excludePrivate: false })],
+    ['factsFloor', (e) => e.readSourcesNotReadable([SRC, 'other'], { facts: true, excludePrivate: true })],
+  ]),
+  ...variants('insertSource', [['default', (e) => e.insertSource({ id: SRC, name: SRC, local_path: '/srv/brain/src', config: { federated: true } })]]),
+  ...variants('readSourceDeleteImpact', [['default', (e) => e.readSourceDeleteImpact(SRC)]]),
+  ...variants('deleteSourceRecord', [['default', (e) => e.deleteSourceRecord(SRC)], ['expiredArchiveOnly', (e) => e.deleteSourceRecord(SRC, { expiredArchiveOnly: true })]]),
+  ...variants('advanceSourceCommit', [['default', (e) => e.advanceSourceCommit(SRC, 'abc123')], ['newest', (e) => e.advanceSourceCommit(SRC, 'abc123', '2026-01-02T00:00:00.000Z')], ['clearNewest', (e) => e.advanceSourceCommit(SRC, 'abc123', null)]]),
+  ...variants('listSourcePathPages', [['default', (e) => e.listSourcePathPages(SRC)]]),
+  ...variants('listQuarantinedSlugs', [['default', (e) => e.listQuarantinedSlugs(SRC)]]),
+  ...variants('readRenameIdentityRows', [['default', (e) => e.readRenameIdentityRows(SRC, ['a.md'], ['a'])]]),
+  ...variants('readLiveIdentityHolders', [['default', (e) => e.readLiveIdentityHolders(SRC, ['doc-1'], ['A title'])]]),
+  ...variants('readPageSizeRows', [['default', (e) => e.readPageSizeRows(SRC, 1048576, null)], ['slugs', (e) => e.readPageSizeRows(SRC, 1048576, ['notes/a'])]]),
+  ...variants('holdPageEmbedding', [['default', (e) => e.holdPageEmbedding(1, 'awaiting_approval')]]),
+  ...variants('readReasonPurgeTombstones', [['default', (e) => e.readReasonPurgeTombstones(SRC)], ['pair', (e) => e.readReasonPurgeTombstones(SRC, { commit_sha: 'abc', path: 'notes/a.md' })]]),
+  ...variants('writeReasonPurgeTombstones', [['default', (e) => e.writeReasonPurgeTombstones(SRC, [{ commit_sha: 'abc', path: 'notes/a.md' }])]]),
+  ...variants('advanceSourcePurgeEpoch', [['default', (e) => e.advanceSourcePurgeEpoch(SRC)]]),
 
   // ── files ──
   ...variants('upsertFile', [
     ['default', (e) => e.upsertFile({ filename: 'a.png', storage_path: 'attachments/a.png', content_hash: 'h' }), [[/INSERT INTO files/, [{ id: 1, created: true }]]]],
   ]),
@@ -1234,10 +2773,11 @@ export const SQL_CASES: SqlCase[] = [
       { from_chunk_id: 1, to_chunk_id: 2, from_symbol_qualified: 'A.f', to_symbol_qualified: 'B.g', edge_type: 'calls' },
       { from_chunk_id: 1, from_symbol_qualified: 'A.f', to_symbol_qualified: 'C.h', edge_type: 'calls', source_id: SRC },
     ])],
   ]),
   ...variants('deleteCodeEdgesForChunks', [['default', (e) => e.deleteCodeEdgesForChunks([1, 2])]]),
+  ...variants('clearCodeEdgesLeavingChunks', [['default', (e) => e.clearCodeEdgesLeavingChunks([1, 2])]]),
   ...variants('getCallersOf', [
     ['default', (e) => e.getCallersOf('B.g')],
     ['sourceId', (e) => e.getCallersOf('B.g', { sourceId: SRC })],
     ['chunkId', (e) => e.getCallersOf('B.g', { sourceId: SRC, chunkId: 2 })],
   ]),
@@ -1297,20 +2842,583 @@ export const EXTRA_READ_CASES: SqlCase[] = [
   ...variants('getConfig', [['default', (e) => e.getConfig('embedding_model')]]),
   ...variants('getConfigValues', [['default', (e) => e.getConfigValues(['embedding_model', 'auto_link'])]]),
   ...variants('readManagedModeRows', [['default', (e) => e.readManagedModeRows()]]),
   ...variants('getSourceStrictness', [['default', (e) => e.getSourceStrictness(SRC)]]),
   ...variants('readPersistenceBrainId', [['default', (e) => e.readPersistenceBrainId()]]),
+  ...variants('listLocalWriters', [
+    ['default', (e) => e.listLocalWriters({ before: null, limit: 2 })],
+    ['before', (e) => e.listLocalWriters({ before: '00000000-0000-4000-8000-000000000002', limit: 2 })],
+  ]),
   ...variants('readLocalWriterRow', [
     ['default', (e) => e.readLocalWriterRow('writer-1')],
     ['lock', (e) => e.transaction((tx: any) => tx.readLocalWriterRow('writer-1', { lock: true }))],
+    ['update', (e) => e.transaction((tx: any) => tx.readLocalWriterRow('writer-1', { lock: 'update' }))],
+  ]),
+  ...variants('readOAuthClientReceiptGrant', [
+    ['default', (e) => e.readOAuthClientReceiptGrant('client-1')],
+    ['lock', (e) => e.transaction((tx: any) => tx.readOAuthClientReceiptGrant('client-1', { lock: true }))],
+  ]),
+  ...variants('readAccessTokenReceiptGrant', [
+    ['default', (e) => e.readAccessTokenReceiptGrant('token-1')],
+    ['lock', (e) => e.transaction((tx: any) => tx.readAccessTokenReceiptGrant('token-1', { lock: true }))],
+  ]),
+  ...variants('readOAuthClientMemberGrant', [['default', (e) => e.transaction((tx: any) => tx.readOAuthClientMemberGrant('client-1'))]]),
+  ...variants('readAccessTokenMemberGrant', [['default', (e) => e.transaction((tx: any) => tx.readAccessTokenMemberGrant('token-1'))]]),
+  ...variants('readLocalWriterMemberGrant', [['default', (e) => e.transaction((tx: any) => tx.readLocalWriterMemberGrant(JOURNAL_REQUEST))]]),
+  ...variants('readSharedSkillServingEpoch', [['default', (e) => e.readSharedSkillServingEpoch()]]),
+  ...variants('readCredentialBindingForUpdate', [
+    ['token', (e) => e.transaction((tx: any) => tx.readCredentialBindingForUpdate({ kind: 'token', id: 'token-1' }, { readsUnscoped: false }))],
+    ['client+readsUnscoped', (e) => e.transaction((tx: any) => tx.readCredentialBindingForUpdate({ kind: 'client', id: 'client-1' }, { readsUnscoped: true }))],
+  ]),
+  ...variants('readAccessTokenAttest', [['default', (e) => e.readAccessTokenAttest('token-1')]]),
+  ...variants('readOauthClientAttest', [
+    ['default', (e) => e.readOauthClientAttest('client-1')],
+    ['lock', (e) => e.transaction((tx: any) => tx.readOauthClientAttest('client-1', { lock: true }))],
   ]),
   ...variants('insertLocalWriterRow', [
     ['default', (e) => e.insertLocalWriterRow({ id: 'writer-1', lane: 'maintenance', credentialHash: 'hash', grant: { sourceIds: ['default'], operations: null, scopes: [], slugPrefixes: null } })],
   ]),
   ...variants('readTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.readTransactionSettings(['gbrain.write_attribution']))]]),
   ...variants('applyTransactionSettings', [['default', (e) => e.transaction((tx: any) => tx.applyTransactionSettings(['gbrain.write_attribution'], ['x']))]]),
+  ...variants('readCurrentWriteTrust', [['default', (e) => e.transaction((tx: any) => tx.readCurrentWriteTrust())]]),
+  ...variants('setWriteContext', [['default', (e) => e.transaction((tx: any) => tx.setWriteContext({ sourceIds: ['default'], requestId: null, principalKind: 'agent', principalId: 'a', tier: 'agent_written', origin: '' }))]]),
   ...variants('readLedgerSource', [
     ['default', (e) => e.readLedgerSource(SRC)],
     ['batch', (e) => e.readLedgerSource(SRC, { batch: true })],
   ]),
   ...variants('isFolderRestricted', [['default', (e) => e.isFolderRestricted(SRC, SLUG)]]),
+  ...variants('listTakeNudges', [['default', (e) => e.listTakeNudges({ sourceId: SRC, takeId: 1, nudgePattern: 'stale-take', waveVersion: 'v9.9.9.0' })]]),
+  ...variants('listAppliedPolicyRevisions', [['default', (e) => e.listAppliedPolicyRevisions()]]),
+  ...variants('readFactPreimages', [['default', (e) => e.readFactPreimages(SRC, [3, 1])]]),
+  ...variants('readTakePreimages', [['by-id', (e) => e.readTakePreimages({ pageId: 1, by: 'id', gone: [3], incoming: [{ row_num: 2, claim: 'c', kind: 'take', holder: 'h' }] })],
+    ['by-row', (e) => e.readTakePreimages({ pageId: 1, by: 'row_num', gone: [3], incoming: [] })]]),
+  ...variants('listFactIdsBySourcePrefix', [['default', (e) => e.listFactIdsBySourcePrefix(SRC, 'conversations/c', 'cli:extract-conversation-facts')]]),
+  ...variants('expireFactRows', [['default', (e) => e.expireFactRows(SRC, [3, 4])]]),
+  ...variants('readGenerationPageRows', [['slug', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'slug', slug: 'dream/summary' })], ['synthesis', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'synthesis', slugs: ['synth/a'], locator: 'loc.md' })], ['atoms-source-slug', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'atoms', slugs: ['atoms/a'], field: 'source_slug', value: 'notes/a' })], ['atoms-source-path', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'atoms', slugs: ['atoms/a'], field: 'source_path', value: 'notes/a.md' })], ['chronicle', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'chronicle', slugs: ['events/a'], depth: 'year' })]]),
+  ...variants('readAtomOriginInput', [['default', (e) => e.readAtomOriginInput(SRC, 'notes/origin')]]),
+  ...variants('readChronicleDepthRow', [['default', (e) => e.readChronicleDepthRow(SRC, 'people/a')]]),
+  ...variants('readChronicleBackfillBatch', [
+    ['default', (e) => e.readChronicleBackfillBatch({ types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, afterId: 0 })],
+    ['sources-since', (e) => e.readChronicleBackfillBatch({ types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, sourceIds: ['default'], since: '2026-01-01', afterId: 0 })],
+    ['source', (e) => e.readChronicleBackfillBatch({ types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, sourceId: 'default', afterId: 0 })],
+  ]),
+  ...variants('listChronicleOwnedHashes', [['default', (e) => e.listChronicleOwnedHashes(SRC, 7)]]),
+  ...variants('listRetiredGenerationItemKeys', [['default', (e) => e.listRetiredGenerationItemKeys(SRC, 'chronicle_event', ['events/a'])]]),
+  ...variants('listEventProjectionRows', [['default', (e) => e.listEventProjectionRows([3, 1])]]),
+  ...variants('listPageContentHashes', [['ids', (e) => e.listPageContentHashes({ sourceId: SRC, match: 'ids', ids: [3, 1] })], ['live-slugs', (e) => e.listPageContentHashes({ sourceId: SRC, match: 'live_slugs', slugs: ['events/a'] })]]),
+  ...variants('listLiveGenerationItems', [['default', (e) => e.listLiveGenerationItems({ sourceId: SRC, kind: 'chronicle_event', ownerKey: 'depth:people/a' })]]),
+  ...variants('readEventProjectionId', [['default', (e) => e.readEventProjectionId(3, '2026-03-02')]]),
+  ...variants('pageSlugExists', [['default', (e) => e.pageSlugExists(SRC, 'events/a')]]),
+  ...variants('hasChronicleSkipDecision', [['default', (e) => e.hasChronicleSkipDecision({ sourceId: SRC, pageId: 1, contentHash: 'h', extractorVersion: 2, reason: 'no_events' })]]),
+  ...variants('listOrphanedChronicleOwners', [['default', (e) => e.listOrphanedChronicleOwners(SRC, 'chronicle_event', 50)]]),
+  ...variants('listChronicleEventSlotRows', [['default', (e) => e.listChronicleEventSlotRows(SRC, ['events/a'])]]),
+  ...variants('listChronicleCoverageGapRows', [['default', (e) => e.listChronicleCoverageGapRows()]]),
+  ...variants('countDerivedRowTaint', [['takes', (e) => e.countDerivedRowTaint('takes')]]),
+  ...variants('listProducerVersionRows', [['extract-atoms', (e) => e.listProducerVersionRows(SRC, ['atoms/a'], 'extract_atoms')]]),
+  ...variants('listAtomWriteReceipts', [['default', (e) => e.listAtomWriteReceipts(SRC, ['atoms/a'])]]),
+  ...variants('restoreFactPreimage', [['default', (e) => e.restoreFactPreimage(SRC, { id: 3, fact: 'f', visibility: 'private', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null, row_num: 1 })]]),
+  ...variants('readGenerationRestored', [['default', (e) => e.readGenerationRestored({ sourceId: SRC, kind: 'consolidation', ownerKey: 'entity:a:cluster:1' })]]),
+  ...variants('clearTieHeldGenerationRows', [['default', (e) => e.clearTieHeldGenerationRows(SRC, 'consolidation', 'entity:a:cluster:')]]),
+  ...variants('readLiveMember', [
+    ['member', (e) => e.readLiveMember('member', 'alice-example')],
+    ['stdio_config', (e) => e.readLiveMember('stdio_config', 'mcp.stdio_member')],
+    ['legacy_token', (e) => e.readLiveMember('legacy_token', '00000000-0000-4000-8000-0000000000aa')],
+    ['oauth_client', (e) => e.readLiveMember('oauth_client', 'client-example')],
+  ]),
+  ...variants('readFolderAccess', [
+    ['no_readers', (e) => e.readFolderAccess([])],
+    ['readers', (e) => e.readFolderAccess(['alice-example', 'group:team-a'])],
+  ]),
+  ...variants('readSessionCursor', [['default', (e) => e.readSessionCursor('default', 'local', 's')]]),
+  ...variants('readDeltaSessionRow', [['default', (e) => e.readDeltaSessionRow('default', 'local', 's')]]),
+  ...variants('readCheckpointManifestRow', [['default', (e) => e.readCheckpointManifestRow('default', 'local', 's')]]),
+  ...variants('listFactProvenance', [['default', (e) => e.listFactProvenance('default', [1, 2])]]),
+  ...variants('listOntologyStreamSlugs', [['default', (e) => e.listOntologyStreamSlugs('default', 'people/a', 'role')]]),
+  ...variants('readOntologyRival', [['default', (e) => e.readOntologyRival('default', 'people/a', 'role', 1)]]),
+  ...variants('listBeliefStreamSlugs', [
+    ['facts', (e) => e.listBeliefStreamSlugs('facts', [1, 2])],
+    ['takes', (e) => e.listBeliefStreamSlugs('takes', [1])],
+    ['pages', (e) => e.listBeliefStreamSlugs('pages', [1])],
+  ]),
+  ...variants('listUnreadablePrivacyHoldIds', [
+    ['world-only', (e) => e.listUnreadablePrivacyHoldIds([1, 2])],
+    ['granted', (e) => withCallerAccess({ privateFactSources: ['default'] }, () => e.listUnreadablePrivacyHoldIds([1, 2]))],
+  ]),
+
+  ...variants('readMayActFor', [
+    ['legacy-token', (e) => e.readMayActFor('legacy_token', '00000000-0000-4000-8000-0000000000a1')],
+    ['oauth-client', (e) => e.readMayActFor('oauth_client', 'client-a')],
+    ['stdio-config', (e) => e.readMayActFor('stdio_config', 'mcp.stdio_may_act_for')],
+  ]),
+  ...variants('readAudiencePrincipals', [['members-and-groups', (e) => e.readAudiencePrincipals(['alice-example'], ['team-a'])]]),
+  ...variants('readAccessMembers', [['by-id', (e) => e.readAccessMembers({ id: 'alice-example' })], ['by-email', (e) => e.readAccessMembers({ email: 'alice@example.com' })], ['live', (e) => e.readAccessMembers({ includeRemoved: false })], ['all', (e) => e.readAccessMembers({ includeRemoved: true })]]),
+  ...variants('readAccessCredentials', [['token-name', (e) => e.readAccessCredentials({ tokenName: 'laptop' })], ['member', (e) => e.readAccessCredentials({ memberId: 'alice-example' })]]),
+  ...variants('revokeAccessTokensNamed', [['default', (e) => e.revokeAccessTokensNamed('laptop')]]),
+  ...variants('revokeAccessToken', [['default', (e) => e.revokeAccessToken('00000000-0000-4000-8000-0000000000c1')]]),
+  ...variants('deleteOAuthClient', [['default', (e) => e.deleteOAuthClient('client-a')]]),
+  ...variants('listAudienceAccessMembers', [['default', (e) => e.listAudienceAccessMembers()]]),
+  ...variants('readAccessGroups', [['all', (e) => e.readAccessGroups(null)], ['by-id', (e) => e.readAccessGroups('team-a')]]),
+  ...variants('listPagesNamingReader', [['default', (e) => e.listPagesNamingReader('member:alice-example')]]),
+  ...variants('forgetWakeMember', [['default', (e) => e.forgetWakeMember('alice-example')]]),
+  ...variants('forgetWakeCredential', [['default', (e) => e.forgetWakeCredential('oauth_client', 'client-a')]]),
+  ...variants('readJobPrincipal', [['oauth-client', (e) => e.readJobPrincipal({ kind: 'oauth_client', id: 'client-a' })], ['legacy-token', (e) => e.readJobPrincipal({ kind: 'legacy_token', id: '00000000-0000-4000-8000-0000000000a1' })]]),
+  ...variants('readAccessStoreConfig', [['default', (e) => e.readAccessStoreConfig('src-a')]]),
+  ...variants('writeAccessStoreConfig', [['default', (e) => e.writeAccessStoreConfig('src-a', 'database')]]),
+  ...variants('ensureAccessPolicyState', [['default', (e) => e.ensureAccessPolicyState('src-a')]]),
+  ...variants('lockAccessPolicy', [['default', (e) => e.lockAccessPolicy('src-a')]]),
+  ...variants('listAccessRules', [['default', (e) => e.listAccessRules('src-a')]]),
+  ...variants('readAccessPolicyRevisions', [['recent', (e) => e.readAccessPolicyRevisions({ by: 'recent', sourceId: 'src-a', limit: 50 })], ['latest', (e) => e.readAccessPolicyRevisions({ by: 'latest', sourceId: 'src-a' })], ['revision', (e) => e.readAccessPolicyRevisions({ by: 'revision', sourceId: 'src-a', revision: 2 })], ['operation', (e) => e.readAccessPolicyRevisions({ by: 'operation', operationId: 'op-1' })]]),
+  ...variants('listAccessCoverage', [['default', (e) => e.listAccessCoverage('src-a')]]),
+  ...variants('readAccessStateUnreadable', [['default', (e) => e.readAccessStateUnreadable()]]),
+  ...variants('applyAccessRuleChanges', [['default', (e) => e.applyAccessRuleChanges('src-a', { remove: ['old'], insert: [{ rule_id: 'team', prefix: 'team/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['team/'], revision: 2, actor: 'cli' })]]),
+  ...variants('restampAccessWindow', [['default', (e) => e.restampAccessWindow('src-a', 0, 2000)]]),
+  ...variants('finishAccessRestamp', [['default', (e) => e.finishAccessRestamp('src-a')]]),
+  ...variants('countAccessFolderDrift', [['default', (e) => e.countAccessFolderDrift('src-a')]]),
+  ...variants('insertAccessPolicyRevision', [['default', (e) => e.insertAccessPolicyRevision({ source_id: 'src-a', revision: 2, rules: [], digest: 'd', change_kind: 'narrowing', origin: 'cli', operation_id: null, proposed_by: 'cli', approved_by: 'auto:narrowing', approved: true })]]),
+  ...variants('markAccessRevisionsApplied', [['all', (e) => e.markAccessRevisionsApplied('src-a')], ['up-to', (e) => e.markAccessRevisionsApplied('src-a', 3)]]),
+  ...variants('approveAccessPolicyRevision', [['default', (e) => e.approveAccessPolicyRevision('src-a', 3, 'cli')]]),
+  ...variants('hasAccessPolicyState', [['default', (e) => e.hasAccessPolicyState('src-a')]]),
+  ...variants('listAccessPrefixSlugs', [['one-prefix', (e) => e.listAccessPrefixSlugs('src-a', 'team/')], ['prefixes', (e) => e.listAccessPrefixSlugs('src-a', ['team/', 'old/'])]]),
+  ...variants('readAccessPolicyMarks', [['default', (e) => e.readAccessPolicyMarks('src-a')], ['operation', (e) => e.readAccessPolicyMarks('src-a', 'op-1')]]),
+  ...variants('replaceAccessInvalidCoverage', [['prefixes', (e) => e.replaceAccessInvalidCoverage('src-a', ['bad/'], { line: 3 })], ['clear', (e) => e.replaceAccessInvalidCoverage('src-a', [], null)]]),
+  ...variants('listUnboundTokenNames', [['default', (e) => e.listUnboundTokenNames()]]),
+  ...variants('listUnboundClientIds', [['default', (e) => e.listUnboundClientIds()]]),
+  ...variants('readLiveAccessToken', [['default', (e) => e.readLiveAccessToken('member-alice-example')]]),
+  ...variants('filterUnarchivedSourceIds', [['default', (e) => e.filterUnarchivedSourceIds(['src-a', 'src-b'])]]),
+  ...variants('recordTokenSetupReads', [['default', (e) => e.recordTokenSetupReads('member-alice-example', ['src-a'])]]),
+  ...variants('listKeysReadingSource', [['default', (e) => e.listKeysReadingSource('src-a')]]),
+  ...variants('countCompanyPages', [['default', (e) => e.countCompanyPages('company')]]),
+  ...variants('revokeAccessTokenById', [['default', (e) => e.revokeAccessTokenById('00000000-0000-0000-0000-000000000001')]]),
+  ...variants('readUnfinishedAccessMigration', [['default', (e) => e.readUnfinishedAccessMigration('src-a')]]),
+  ...variants('insertAccessMigration', [['default', (e) => e.insertAccessMigration('mig_1', 'src-a', 'to_git')]]),
+  ...variants('recordAccessMigrationPhase', [['default', (e) => e.recordAccessMigrationPhase('mig_1', 'exported', { approved: 'abc' })]]),
+  ...variants('switchAccessMigration', [['default', (e) => e.switchAccessMigration('mig_1', { approved: 'abc' })]]),
+  ...variants('listAccessPolicySources', [['default', (e) => e.listAccessPolicySources()]]),
+  ...variants('countPeopleFolderPages', [['default', (e) => e.countPeopleFolderPages()]]),
+  ...variants('readFactPreimages', [['default', (e) => e.readFactPreimages(SRC, [3, 1])]]),
+  ...variants('readTakePreimages', [['by-id', (e) => e.readTakePreimages({ pageId: 1, by: 'id', gone: [3], incoming: [{ row_num: 2, claim: 'c', kind: 'take', holder: 'h' }] })],
+    ['by-row', (e) => e.readTakePreimages({ pageId: 1, by: 'row_num', gone: [3], incoming: [] })]]),
+  ...variants('listFactIdsBySourcePrefix', [['default', (e) => e.listFactIdsBySourcePrefix(SRC, 'conversations/c', 'cli:extract-conversation-facts')]]),
+  ...variants('expireFactRows', [['default', (e) => e.expireFactRows(SRC, [3, 4])]]),
+  ...variants('readGenerationPageRows', [['slug', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'slug', slug: 'dream/summary' })], ['synthesis', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'synthesis', slugs: ['synth/a'], locator: 'loc.md' })], ['atoms-source-slug', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'atoms', slugs: ['atoms/a'], field: 'source_slug', value: 'notes/a' })], ['atoms-source-path', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'atoms', slugs: ['atoms/a'], field: 'source_path', value: 'notes/a.md' })], ['chronicle', (e) => e.readGenerationPageRows({ sourceId: SRC, match: 'chronicle', slugs: ['events/a'], depth: 'year' })]]),
+  ...variants('readAtomOriginInput', [['default', (e) => e.readAtomOriginInput(SRC, 'notes/origin')]]),
+  ...variants('listProducerVersionRows', [['extract-atoms', (e) => e.listProducerVersionRows(SRC, ['atoms/a'], 'extract_atoms')]]),
+  ...variants('listAtomWriteReceipts', [['default', (e) => e.listAtomWriteReceipts(SRC, ['atoms/a'])]]),
+  ...variants('restoreFactPreimage', [['default', (e) => e.restoreFactPreimage(SRC, { id: 3, fact: 'f', visibility: 'private', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null, row_num: 1 })]]),
+  ...variants('readGenerationRestored', [['default', (e) => e.readGenerationRestored({ sourceId: SRC, kind: 'consolidation', ownerKey: 'entity:a:cluster:1' })]]),
+  ...variants('clearTieHeldGenerationRows', [['default', (e) => e.clearTieHeldGenerationRows(SRC, 'consolidation', 'entity:a:cluster:')]]),
+  ...variants('countOpenPages', [['default', (e) => e.countOpenPages(['default'], [{ source: 'default', prefix: 'x/' }])]]),
+  ...variants('listFactsFencePages', [['default', (e) => e.listFactsFencePages({ sourceId: SRC, since: '2026-01-01T00:00:00.000Z', scanCap: 500, limit: 8 })]]),
+  ...variants('listSweepStalePages', [['default', (e) => e.listSweepStalePages({ sourceId: SRC, since: '2026-01-01T00:00:00.000Z', limit: 8, exclude: ['a'] })]]),
+  ...variants('listSweepDeferredPages', [['default', (e) => e.listSweepDeferredPages({ sourceId: SRC, since: '2026-01-01T00:00:00.000Z', slugs: ['a'] })]]),
+  ...variants('listPageRefsForSlugs', [['default', (e) => e.listPageRefsForSlugs(['a', 'b'])]]),
+  ...variants('listCredentialMemberBindings', [['default', (e) => e.listCredentialMemberBindings(['alice-laptop', 'alice-agent'])]]),
+  ...variants('listFactSourcePages', [['default', (e) => e.listFactSourcePages([1, 2])]]),
+  ...variants('readFactWrittenDates', [['default', (e) => e.readFactWrittenDates([1, 2])]]),
+  ...variants('readOwnMemberFactIds', [['member', (e) => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => e.readOwnMemberFactIds('default', [1, 2]))]]),
+  ...variants('listTypedClaimFactsAtPages', [['default', (e) => e.listTypedClaimFactsAtPages(['meetings/a'], ['people/a'])]]),
+  ...variants('listFactHoldingRefs', [['default', (e) => e.listFactHoldingRefs([1, 2])]]),
+  ...variants('readPageFeedbackWeights', [['default', (e) => e.readPageFeedbackWeights([1, 2])]]),
+  ...variants('readPageDateFieldsByIds', [['default', (e) => e.readPageDateFieldsByIds([1, 2])]]),
+  ...variants('readAdmittedPageDateFields', [
+    ['default', (e) => e.readAdmittedPageDateFields([{ source_id: 'default', slug: 'meetings/a' }], {})],
+    ['scoped', (e) => e.readAdmittedPageDateFields([{ source_id: 'default', slug: 'meetings/a' }], { sourceIds: ['default'], excludePrivate: true })],
+  ]),
+  ...variants('readJournalLimitRows', [['default', (e) => e.readJournalLimitRows()]]),
+  ...variants('readHeldPageRows', [['default', (e) => e.readHeldPageRows(['1', '2'])]]),
+  ...variants('readHeldCoverageRows', [
+    ['all', (e) => e.readHeldCoverageRows(null)],
+    ['sources', (e) => e.readHeldCoverageRows([SRC])],
+  ]),
+  ...variants('listFenceHoldRows', [
+    ['all', (e) => e.listFenceHoldRows([SRC], ['fact_fence', 'take_fence'])],
+    ['owner', (e) => e.listFenceHoldRows([SRC], ['fact_fence', 'take_fence'], 'page:people/alice-example')],
+  ]),
+  ...variants('readFenceOriginGone', [['default', (e) => e.readFenceOriginGone(SRC, SLUG)]]),
+  ...variants('lockGenerationKey', [['default', (e) => e.transaction((tx: any) => tx.lockGenerationKey('fact_fence:default:page:people/alice-example'))]]),
+  ...variants('clearFenceHoldRows', [['default', (e) => e.transaction((tx: any) => tx.clearFenceHoldRows({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }))]]),
+  ...variants('readFenceHoldFiles', [['default', (e) => e.readFenceHoldFiles([SRC], [SLUG])]]),
+  ...variants('readLiveGenerationRow', [
+    ['none', (e) => e.readLiveGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' })],
+    ['live', (e) => e.readLiveGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }), [[/FROM derived_generations WHERE/, [{ id: 7, generation: 2, input_pin: 'p', input_size: 3, locator: null }]],
+      [/FROM derived_generation_items/, [{ item_key: 'row:1', identity_hash: 'a' }]]]],
+  ]),
+  ...variants('activateGenerationRows', [
+    ['first', (e) => e.transaction((tx: any) => tx.activateGenerationRows({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, null, { generation: 1, runId: null, operationId: 'op-1', inputPin: 'p', inputSize: 3,
+      completeness: '{"complete":true}', setHash: 'h', restoreOf: null, activationId: null, locator: null }, [])), [[/RETURNING id/, [{ id: 8 }]]]],
+    ['successor', (e) => e.transaction((tx: any) => tx.activateGenerationRows({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 7, { generation: 2, runId: 'run-1', operationId: 'op-2', inputPin: 'p', inputSize: 3,
+      completeness: '{"complete":true}', setHash: 'h', restoreOf: null, activationId: null, locator: 'l' }, [{ item_key: 'row:1', identity_hash: 'a', action: 'published', preimage: null,
+      preimage_bytes: null, pending: false }])), [[/RETURNING id/, [{ id: 8 }]]]],
+  ]),
+  ...variants('recordHeldGenerationRow', [
+    ['new', (e) => e.transaction((tx: any) => tx.recordHeldGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, { holdId: 'hold-1', runId: null, inputPin: null, inputSize: null, setHash: 'h',
+      reason: 'no_proof', context: '{}', proposal: '[]', proposalBytes: 2 }))],
+    ['sameHold', (e) => e.transaction((tx: any) => tx.recordHeldGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, { holdId: 'hold-1', runId: null, inputPin: null, inputSize: null, setHash: 'h',
+      reason: 'no_proof', context: '{}', proposal: '[]', proposalBytes: 2 })), [[/SELECT id, hold_id FROM derived_generations/, [{ id: 9, hold_id: 'hold-1' }]]]],
+    ['otherHold', (e) => e.transaction((tx: any) => tx.recordHeldGenerationRow({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, { holdId: 'hold-2', runId: null, inputPin: null, inputSize: null, setHash: 'h',
+      reason: 'no_proof', context: '{}', proposal: null, proposalBytes: 5000000 })), [[/SELECT id, hold_id FROM derived_generations/, [{ id: 9, hold_id: 'hold-1' }]]]],
+  ]),
+  ...variants('heldGenerationRowsForInput', [['default', (e) => e.heldGenerationRowsForInput({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'pin-1')]]),
+  ...variants('readHeldGenerationContext', [
+    ['none', (e) => e.readHeldGenerationContext({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'hold-1')],
+    ['held', (e) => e.readHeldGenerationContext({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'hold-1'), [[/SELECT held_context FROM derived_generations/, [{ held_context: { attempts: 3 } }]]]],
+  ]),
+  ...variants('liveGenerationForOperation', [
+    ['none', (e) => e.liveGenerationForOperation('op-1')],
+    ['live', (e) => e.liveGenerationForOperation('op-1'), [[/SELECT generation FROM derived_generations/, [{ generation: 2 }]]]],
+  ]),
+  ...variants('countGenerationAttempt', [['default', (e) => e.transaction((tx: any) => tx.countGenerationAttempt({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'hold-1', 'boom')),
+    [[/RETURNING attempts, codes/, [{ attempts: 1, codes: ['boom'] }]]]]]),
+  ...variants('clearGenerationAttempts', [['default', (e) => e.transaction((tx: any) => tx.clearGenerationAttempts('hold-1'))]]),
+  ...variants('readGenerationValve', [['default', (e) => e.readGenerationValve({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'run:r1'), [[/AS owned/, [{ retired: 2, owned: 5 }]]]]]),
+  ...variants('bumpGenerationValve', [['default', (e) => e.transaction((tx: any) => tx.bumpGenerationValve({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, 'run:r1', 2))]]),
+  ...variants('scrubGenerationPageRows', [['default', (e) => e.transaction((tx: any) => tx.scrubGenerationPageRows(SRC, ['fact_fence', 'take_fence'], 'people/alice-example'))]]),
+  ...variants('scrubGenerationTextRows', [['default', (e) => e.transaction((tx: any) => tx.scrubGenerationTextRows(SRC, ['alice example']))]]),
+  ...variants('recordGenerationActivation', [['default', (e) => e.transaction((tx: any) => tx.recordGenerationActivation({ sourceId: SRC, kind: 'atoms', ownerKey: 'input:x' },
+    { activationId: '00000000-0000-8000-a000-00000000ab01', expectedGeneration: 0, inputPin: 'p', setHash: 'h', members: [{ slug: 'people/alice-example', action: 'create', identity: 'i', before: null }] }))]]),
+  ...variants('markGenerationActivated', [['default', (e) => e.transaction((tx: any) => tx.markGenerationActivated('00000000-0000-8000-a000-00000000ab01', 1))]]),
+  ...variants('readGenerationActivationState', [['default', (e) => e.readGenerationActivationState('00000000-0000-8000-a000-00000000ab01', 'people/alice-example', SRC)]]),
+  ...variants('settleGenerationMember', [['default', (e) => e.transaction((tx: any) => tx.settleGenerationMember('00000000-0000-8000-a000-00000000ab01', 'people/alice-example'))]]),
+  ...variants('listGenerationOrphanCandidates', [['default', (e) => e.listGenerationOrphanCandidates([SRC], null)], ['kind', (e) => e.listGenerationOrphanCandidates([SRC], 'atoms')]]),
+  ...variants('readGenerationItemsByIds', [['default', (e) => e.readGenerationItemsByIds([1, 2])]]),
+  ...variants('listUnmatchedGenerationRows', [['default', (e) => e.listUnmatchedGenerationRows([SRC], 'synthesis', {})], ['filtered', (e) => e.listUnmatchedGenerationRows([SRC], 'synthesis', { runId: 'r1', since: '2026-01-01T00:00:00Z', ownerKey: 'input:x', id: 1 })]]),
+  ...variants('listRestorableGenerationRows', [['default', (e) => e.listRestorableGenerationRows([SRC], 'atoms', {})], ['filtered', (e) => e.listRestorableGenerationRows([SRC], 'atoms', { runId: 'r1', since: '2026-01-01T00:00:00Z', ownerKey: 'input:x', id: 1 })]]),
+  ...variants('listHeldGenerationRows', [['default', (e) => e.listHeldGenerationRows([SRC], 'atoms', {})], ['filtered', (e) => e.listHeldGenerationRows([SRC], 'atoms', { runId: 'r1', since: '2026-01-01T00:00:00Z', ownerKey: 'input:x', id: 1 })]]),
+  ...variants('readHeldGenerationProposal', [['default', (e) => e.readHeldGenerationProposal(1)]]),
+  ...variants('listGenerationSourceIncarnations', [['default', (e) => e.listGenerationSourceIncarnations([SRC])]]),
+  ...variants('listRecordedFenceItemKeys', [['default', (e) => e.listRecordedFenceItemKeys({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' }, ['row:1:x'])]]),
+  ...variants('hasBodylessPageVersion', [['default', (e) => e.hasBodylessPageVersion(SRC, 'people/alice-example')]]),
+  ...variants('listFenceVersionBodies', [['default', (e) => e.listFenceVersionBodies(SRC, 'people/alice-example', null, 50)], ['before', (e) => e.listFenceVersionBodies(SRC, 'people/alice-example', 9, 50)]]),
+  ...variants('moveKeptFactRows', [['default', (e) => e.transaction((tx: any) => tx.moveKeptFactRows(SRC, 'people/alice-example', [1, 2], [1, 7]))]]),
+  ...variants('readGenerationFenceBlocks', [['default', (e) => e.readGenerationFenceBlocks([1, 2])]]),
+  ...variants('listOwnedGenerationItems', [['default', (e) => e.listOwnedGenerationItems([1, 2])]]),
+  ...variants('readLiveGenerationId', [['default', (e) => e.readLiveGenerationId({ sourceId: SRC, kind: 'fact_fence', ownerKey: 'page:people/alice-example' })]]),
+  ...variants('readWriteRequest', [['default', (e) => e.readWriteRequest('local_cli', 'writer-1', JOURNAL_REQUEST)]]),
+  ...variants('readWriteRequestsByRequestId', [['default', (e) => e.readWriteRequestsByRequestId(JOURNAL_REQUEST)]]),
+  ...variants('readWriteRequestById', [['default', (e) => e.readWriteRequestById(JOURNAL_REQUEST)]]),
+  ...variants('listWriteRequestRows', [
+    ['default', (e) => e.listWriteRequestRows('local_cli', 'writer-1', SRC, { before: null, limit: 51, slugPrefixes: null, operations: null, slugAllowList: null })],
+    ['fenced', (e) => e.listWriteRequestRows('local_cli', 'writer-1', SRC, { before: '7', limit: 3, slugPrefixes: ['notes/'], operations: ['put_page'], slugAllowList: ['notes/*'] })],
+  ]),
+  ...variants('lockPersistenceCounters', [['default', (e) => e.transaction((tx: any) => tx.lockPersistenceCounters(JOURNAL_KEYS))]]),
+  ...variants('insertWriteRequest', [['default', (e) => e.transaction((tx: any) => tx.insertWriteRequest({
+    principalKind: 'local_cli', principalId: 'writer-1', requestId: JOURNAL_REQUEST, operation: 'put_page', sourceId: SRC,
+    sourceIncarnation: JOURNAL_REQUEST, pageId: null, slug: SLUG, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64),
+    intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page',
+    protocolVersion: 1, admitterVersion: 'test', admitterHostId: null, counterKeys: JOURNAL_KEYS, clientRequestId: null, state: 'queued',
+    deferredRefreshId: null,
+  }))]]),
+  ...variants('insertWriteRequestGroup', [['default', (e) => e.transaction((tx: any) => tx.insertWriteRequestGroup({
+    principalKind: 'local_cli', principalId: 'writer-1', operation: 'put_page', sourceId: SRC, sourceIncarnation: JOURNAL_REQUEST, worktreeId: null,
+    topologyGeneration: null, authority: { scopes: ['write'] }, admitterVersion: 'test', admitterHostId: null, counterKeys: JOURNAL_KEYS,
+    items: [{ requestId: JOURNAL_REQUEST, pageId: null, slug: SLUG, digest: 'd'.repeat(64), intent: { kind: 'put_page' }, intentBytes: 100,
+      terminalReservation: 4096, clientRequestId: null }],
+  }))]]),
+  ...variants('readWriteRequestsByRequestIds', [['default', (e) => e.readWriteRequestsByRequestIds('local_cli', 'writer-1', [JOURNAL_REQUEST])]]),
+  ...variants('readOwnerHostBinding', [['default', (e) => e.readOwnerHostBinding(JOURNAL_REQUEST)]]),
+  ...variants('listTopologyRecoveries', [['default', (e) => e.listTopologyRecoveries(JOURNAL_REQUEST, null, 16)], ['after', (e) => e.listTopologyRecoveries(JOURNAL_REQUEST, JOURNAL_REQUEST, 16)]]),
+  ...variants('stampWriteClaim', [['default', (e) => e.transaction((tx: any) => tx.stampWriteClaim(JOURNAL_REQUEST, JOURNAL_REQUEST, 60_000, '{}'))]]),
+  ...variants('lockWriteRequest', [['default', (e) => e.transaction((tx: any) => tx.lockWriteRequest(JOURNAL_REQUEST))]]),
+  ...variants('requireSynchronousCommit', [['default', (e) => e.transaction((tx: any) => tx.requireSynchronousCommit())]]),
+  ...variants('completeWriteRow', ([false, true] as const).map((probePurges) => [probePurges ? 'purge-probe' : 'default', (e: any) => e.transaction((tx: any) => tx.completeWriteRow({
+    id: JOURNAL_REQUEST, state: 'committed', outcome: { status: 'ok' }, errorCode: null, errorMessage: null, consumerVersion: 'test',
+    consumerHostId: null, errorDetail: null, resultBytes: 10, counterKeys: JOURNAL_KEYS, intentBytes: 100, retainedBytes: 110,
+    terminalReservation: 4096, probePurges,
+  }))])),
+  ...variants('cancelWriteRow', [['default', (e) => e.transaction((tx: any) => tx.cancelWriteRow({
+    id: JOURNAL_REQUEST, state: 'cancelled', outcome: {}, errorCode: 'cancelled', errorMessage: 'Cancelled before publication.',
+    consumerVersion: 'test', consumerHostId: null, errorDetail: null, resultBytes: 10, counterKeys: JOURNAL_KEYS, intentBytes: 100,
+    retainedBytes: 110, terminalReservation: 4096, probePurges: false, expectState: 'queued', expectExecutionToken: null,
+  }))]]),
+  ...variants('insertPublicationEffects', [['default', (e) => e.transaction((tx: any) => tx.insertPublicationEffects({ requestId: JOURNAL_REQUEST,
+    revision: null, sourceId: SRC, sourceIncarnation: JOURNAL_REQUEST, worktreeId: null,
+    effects: [{ kind: 'embedding', data: { slug: SLUG } }, { kind: 'links', data: { slug: SLUG }, gated: true }] }))]]),
+  ...variants('insertWithdrawalEffects', [['default', (e) => e.transaction((tx: any) => tx.insertWithdrawalEffects({ requestId: JOURNAL_REQUEST,
+    sourceId: SRC, targets: [{ slug: SLUG, page_id: 1, revision: JOURNAL_REQUEST }] }))]]),
+  ...variants('readMentionLastPass', [['default', (e) => e.readMentionLastPass()], ['sourceId', (e) => e.readMentionLastPass(SRC)]]),
+  ...variants('countPagesDueForMentions', [
+    ['default', (e) => e.countPagesDueForMentions({ sourceId: null, mentionVersion: 1 })],
+    ['sourceId+aliases', (e) => e.countPagesDueForMentions({ sourceId: SRC, mentionVersion: 1, aliases: { types: ['person'], version: 1 } })],
+    ['sourceId+aliases+private', (e) => e.countPagesDueForMentions({ sourceId: SRC, mentionVersion: 1, aliases: { types: ['person'], version: 1 }, excludePrivate: true })],
+  ]),
+  ...variants('countPagesDueForMentionsAt', [
+    ['sourceId+aliases', (e) => e.countPagesDueForMentionsAt({ sourceId: SRC, mentionVersion: 1, aliases: { types: ['person'], version: 1 } })],
+  ]),
+  ...variants('upsertGuestSource', [['default', (e) => e.upsertGuestSource('default', ['a-z', 'ab'], 'external_untrusted')]]),
+  ...variants('listGuestNotes', [['all', (e) => e.listGuestNotes('notes/a')], ['one source', (e) => e.listGuestNotes('notes/a', 'default')]]),
+  ...variants('claimGuestNotePublication', [['default', (e) => e.claimGuestNotePublication('guests', '00000000-0000-4000-8000-000000000001')]]),
+  ...variants('insertGuestMark', [['default', (e) => e.insertGuestMark({ sourceId: 'guests', slug: 'notes/a', audienceMember: 'alice-example',
+    groupSlug: 'team-a', senderLabel: 'Agent One', writerKind: 'oauth_client', writerId: 'broker-a', requestId: '00000000-0000-4000-8000-000000000001' })]]),
+  ...variants('readGuestMarks', [['default', (e) => e.readGuestMarks([1, 2])]]),
+  ...variants('readGuestPromotionKept', [['default', (e) => e.readGuestPromotionKept(1, 'default', 'notes/a')]]),
+  ...variants('linkGuestPromotion', [['default', (e) => e.linkGuestPromotion({ guestPageId: 1, targetSource: 'default', targetSlug: 'notes/a', by: { kind: 'cli', id: 'local' }, requestId: null })]]),
+  ...variants('readGuestDeleteCheck', [['default', (e) => e.readGuestDeleteCheck('guests', 'notes/a')]]),
+  ...variants('readGuestRefPages', [['default', (e) => e.readGuestRefPages([1], [{ source_id: 'guests', slug: 'notes/a' }], false)],
+    ['excludePrivate', (e) => e.readGuestRefPages([1], [{ source_id: 'guests', slug: 'notes/a' }], true)]]),
+  ...variants('readIdentitySiblingCandidates', [
+    ['default', (e) => e.readIdentitySiblingCandidates(SRC, { types: ['person'], subject: 'alice', limit: 5 })],
+    ['excludePrivate+excludeQuarantined', (e) => e.readIdentitySiblingCandidates(SRC, { types: ['person'], subject: 'alice', limit: 5, excludePrivate: true, excludeQuarantined: true })],
+  ]),
+  ...variants('readSiblingGroupRows', [
+    ['default', (e) => e.readSiblingGroupRows(SRC, ['companies/a', 'companies/b'])],
+    ['excludePrivate', (e) => e.readSiblingGroupRows(SRC, ['companies/a', 'companies/b'], { excludePrivate: true })],
+  ]),
+  ...variants('findExactSlug', [
+    ['default', (e) => e.findExactSlug(SRC, [SLUG], { retired: false })],
+    ['retired', (e) => e.findExactSlug(SRC, [SLUG], { retired: true })],
+    ['any', (e) => e.findExactSlug(SRC, [SLUG, 'other/slug'])],
+  ]),
+  ...variants('findFuzzyEntityCandidates', [['default', (e) => e.findFuzzyEntityCandidates(SRC, 'alice example', 'alice-example')]]),
+  ...variants('findExactBasenameCandidates', [['default', (e) => e.findExactBasenameCandidates(SRC, ['people/alice-example', 'concepts/alice-example'])]]),
+  ...variants('readRetirementHop', [
+    ['none', (e) => e.readRetirementHop(SRC, SLUG, 'none')],
+    ['caller', (e) => e.readRetirementHop(SRC, SLUG, 'caller')],
+    ['floor', (e) => e.readRetirementHop(SRC, SLUG, 'floor')],
+    ['member_access', (e) => e.readRetirementHop(SRC, SLUG, 'member_access')],
+  ]),
+  // Doctor reads of the checks from the main join (engine-sql/doctor-join.ts).
+  ...variants('listAccessMemberStatuses', [['default', (e) => e.listAccessMemberStatuses()]]),
+  ...variants('listAccessGroupMemberships', [['default', (e) => e.listAccessGroupMemberships()]]),
+  ...variants('listPagesReadByNobody', [['default', (e) => e.listPagesReadByNobody(['member:alice-example', 'group:team-a'], { timeoutMs: 5000 })]]),
+  ...variants('listRulePagesReadByNobody', [['default', (e) => e.listRulePagesReadByNobody(SRC, 'people/', 1, ['member:alice-example'], { timeoutMs: 5000 })]]),
+  ...variants('listGoogleSourceMembers', [['default', (e) => e.listGoogleSourceMembers()]]),
+  ...variants('listOwnerMemberLinks', [['default', (e) => e.listOwnerMemberLinks('alice-example')]]),
+  ...variants('listSourceOwnerRecordRows', [
+    ['all_sources', (e) => e.listSourceOwnerRecordRows('owner-identity-entity', null)],
+    ['one_source', (e) => e.listSourceOwnerRecordRows('owner-identity-entity', SRC)],
+  ]),
+  ...variants('listSourceBoundMemberIds', [['default', (e) => e.listSourceBoundMemberIds(SRC)]]),
+  ...variants('listActiveDerivedOwnerEntities', [['default', (e) => e.listActiveDerivedOwnerEntities(SRC, ['people/alice-example', 'people/alice-example'])]]),
+  // The mention pass, the gazetteer, the extract walk's snapshot and explain (engine-sql/mention-pass.ts, mention-reads.ts).
+  ...variants('readSegmentedPageSealed', [['default', (e) => e.readSegmentedPageSealed(SRC, SLUG)]]),
+  ...variants('storeSegmentDerivationsIfLive', [['default', (e) => e.storeSegmentDerivationsIfLive(1, 2, [{ pipeline: 'mentions', occurrence_id: 3, pipeline_version: 1, segment_sha256: '00', context_hash: '00', output: {} }])]]),
+  ...variants('listMentionSourceIds', [['default', (e) => e.listMentionSourceIds()]]),
+  ...variants('writeMentionIndexStatus', [['default', (e) => e.writeMentionIndexStatus('default', { state: 'pending', pending: null, lastPassAt: null, error: null, bumpGeneration: true, fingerprint: null, setFingerprint: false })]]),
+  ...variants('lockMentionSources', [['shared', (e) => e.lockMentionSources(['default'], true)], ['exclusive', (e) => e.lockMentionSources(['default'], false)]]),
+  ...variants('listMentionLinkOrigins', [['default', (e) => e.listMentionLinkOrigins('default')]]),
+  ...variants('deleteSourceMentionLinks', [['default', (e) => e.deleteSourceMentionLinks('default', null)]]),
+  ...variants('clearMentionSourceIndex', [['default', (e) => e.clearMentionSourceIndex('default')]]),
+  ...variants('listStaleDerivedAliasSlugs', [['default', (e) => e.listStaleDerivedAliasSlugs('default', ['person'])]]),
+  ...variants('deleteDerivedAliasesForSlugs', [['default', (e) => e.deleteDerivedAliasesForSlugs('default', ['people/alice-example'])]]),
+  ...variants('listAliasDuePages', [['default', (e) => e.listAliasDuePages('default', ['person'], 0, 4, 200)]]),
+  ...variants('listDerivedAliasRows', [['default', (e) => e.listDerivedAliasRows('default', ['people/alice-example'])]]),
+  ...variants('readMentionPageRevisions', [['plain', (e) => e.readMentionPageRevisions([1], { forShare: false })], ['for_share', (e) => e.readMentionPageRevisions([1], { forShare: true })]]),
+  ...variants('insertDerivedAliasRows', [['default', (e) => e.insertDerivedAliasRows('default', [{ slug: 'people/alice-example', alias_norm: 'alice', origin: 'declared', case_sensitive: false, alias_text: 'Alice' }])]]),
+  ...variants('upsertPageAliasState', [['default', (e) => e.upsertPageAliasState('default', [{ id: 1, revision: '00000000-0000-4000-8000-000000000001' }], 4)]]),
+  ...variants('listMentionCandidatePages', [['ascii', (e) => e.listMentionCandidatePages(['default'], 0, 500, ['%alice%'])], ['all', (e) => e.listMentionCandidatePages(['default'], 0, 500, null)]]),
+  ...variants('listGazetteerEntryKeys', [['default', (e) => e.listGazetteerEntryKeys('default')]]),
+  ...variants('listMentionLinkersOfTargets', [['default', (e) => e.listMentionLinkersOfTargets('default', ['people/alice-example'])]]),
+  ...variants('lockMentionEntries', [['default', (e) => e.lockMentionEntries('default')]]),
+  ...variants('applyGazetteerEntryChanges', [['both', (e) => e.applyGazetteerEntryChanges('default', [{ source_id: 'default', name_norm: 'bob', target_slug: 'people/bob-example', case_sensitive: false }], [{ source_id: 'default', name_norm: 'alice', target_slug: 'people/alice-example', case_sensitive: false }])]]),
+  ...variants('resetMentionRevisions', [['sources', (e) => e.resetMentionRevisions({ sourceIds: ['default'] })], ['pages', (e) => e.resetMentionRevisions({ pageIds: [1] })], ['tail', (e) => e.resetMentionRevisions({ pageIds: [1], sourceIds: ['default'], afterPageId: 1 })]]),
+  ...variants('readMentionGenerations', [['plain', (e) => e.readMentionGenerations(['default'], false)], ['for_share', (e) => e.readMentionGenerations(['default'], true)]]),
+  ...variants('listMentionDuePages', [['default', (e) => e.listMentionDuePages('default', 7, 0, 200)]]),
+  ...variants('listPageOutLinks', [['default', (e) => e.listPageOutLinks([1])]]),
+  ...variants('deleteLinksById', [['default', (e) => e.deleteLinksById([1])]]),
+  ...variants('upsertPageMentionState', [['default', (e) => e.upsertPageMentionState('default', [{ id: 1, revision: '00000000-0000-4000-8000-000000000001' }], 7, '0')]]),
+  ...variants('readMentionStatusStates', [['default', (e) => e.readMentionStatusStates(['default'])]]),
+  ...variants('readMentionPolicyFingerprints', [['default', (e) => e.readMentionPolicyFingerprints(['default'])]]),
+  ...variants('resetSourceMentionIndexRevisions', [['default', (e) => e.resetSourceMentionIndexRevisions('default')]]),
+  ...variants('listLivePageSourceIds', [['default', (e) => e.listLivePageSourceIds()]]),
+  ...variants('listGazetteerPages', [['default', (e) => e.listGazetteerPages(['person'], ['x_handle', 'twitter', 'twitter_handle', 'x'])]]),
+  ...variants('listGazetteerAliases', [['default', (e) => e.listGazetteerAliases(['person'])]]),
+  ...variants('readPageStampTimes', [['default', (e) => e.readPageStampTimes(['people/alice-example'], ['default'])]]),
+  ...variants('readPageRevisionForShare', [['default', (e) => e.readPageRevisionForShare('default', 'people/alice-example')]]),
+  ...variants('readExplainPage', [['default', (e) => e.readExplainPage('default', 'people/alice-example')]]),
+  ...variants('readExplainScanPage', [['default', (e) => e.readExplainScanPage('default', 'notes/x', 7)]]),
+  ...variants('countMentionLinksTo', [['default', (e) => e.countMentionLinksTo(1, 'default', ['people/alice-example'])]]),
+  ...variants('readPageNameText', [['default', (e) => e.readPageNameText('default', 'people/alice-example')]]),
+  ...variants('listFrontmatterAliasNorms', [['default', (e) => e.listFrontmatterAliasNorms('default', 'people/alice-example')]]),
+  ...variants('listRejectedDeclarationPages', [['default', (e) => e.listRejectedDeclarationPages('default', ['person'], '%alice%')]]),
+  ...variants('readEntityCardRows', [
+    ['name', (e) => e.readEntityCardRows(SRC, { titleLc: 'alice example', slugs: [SLUG], slugLike: '%/alice-example' })],
+    ['name+private', (e) => e.readEntityCardRows(SRC, { titleLc: 'alice example', slugs: [SLUG], slugLike: '%/alice-example' }, { excludePrivate: true })],
+    ['slugs', (e) => e.readEntityCardRows(SRC, { slugs: [SLUG] })],
+    ['slugs+private', (e) => e.readEntityCardRows(SRC, { slugs: [SLUG] }, { excludePrivate: true })],
+  ]),
+  ...variants('readEntityAliasRows', [['default', (e) => e.readEntityAliasRows(SRC, [SLUG, 'people/bob-example'])]]),
+  ...variants('listSlugAliases', [['default', (e) => e.listSlugAliases(SRC)]]),
+  ...variants('readLiveSlugAliases', [['default', (e) => e.readLiveSlugAliases(SRC, ['a', 'b'])]]),
+  ...variants('readSourceSlugProbe', [['default', (e) => e.readSourceSlugProbe(SRC, 0)]]),
+  ...variants('readStoredSlugSpellings', [['unscoped', (e) => e.readStoredSlugSpellings('notesab', {}, '')], ['source', (e) => e.readStoredSlugSpellings('notesab', { sourceId: SRC }, '')], ['sources', (e) => e.readStoredSlugSpellings('notesab', { sourceIds: [SRC] }, 'notes/a')]]),
+  ...variants('readRowSecurityTables', [['default', (e) => e.readRowSecurityTables(['pages'])]]),
+  ...variants('listSlugSpellingCandidates', [['default', (e) => e.listSlugSpellingCandidates(0)]]),
+  ...variants('readServerEncoding', [['default', (e) => e.readServerEncoding()]]),
+  ...variants('readRowSecurityBrainTables', [['default', (e) => e.readRowSecurityBrainTables()]]),
+  ...variants('readSlugRepairSource', [['default', (e) => e.readSlugRepairSource(SRC)]]),
+  ...variants('listSourceSlugSpellingCandidates', [['default', (e) => e.listSourceSlugSpellingCandidates(SRC, 0)]]),
+  ...variants('readSpellingKeyPages', [['keys', (e) => e.readSpellingKeyPages(SRC, ['notes/caf\u00e9'], 'notescaf', 0)], ['scan', (e) => e.readSpellingKeyPages(SRC, null, 'notescaf', 0)]]),
+  ...variants('readPageSlugInSource', [['default', (e) => e.readPageSlugInSource(1, SRC)]]),
+  ...variants('readSlugRepairPage', [['default', (e) => e.readSlugRepairPage(1, SRC)]]),
+  ...variants('readFederationExposedPages', [['hidden', (e) => e.readFederationExposedPages(SRC, true)], ['relaxed', (e) => e.readFederationExposedPages(SRC, false)]]),
+  ...variants('readEntityOpenLoops', [['default', (e) => e.readEntityOpenLoops(SLUG, SRC, 3)]]),
+  ...variants('linkEntityIdentityRow', [
+    ['canonical', (e) => e.linkEntityIdentityRow({ entityId: 'alice', slug: SLUG, sourceId: SRC, confidence: 1, establishedBy: 'manual', canonical: true }), [pageId]],
+    ['keep', (e) => e.linkEntityIdentityRow({ entityId: 'alice', slug: SLUG, sourceId: SRC, confidence: 0.5, establishedBy: 'manual', canonical: null }), [pageId]],
+    // No page row: the lookup runs, the expected page-not-found error ends the call before any write.
+    ['missing', (e) => e.linkEntityIdentityRow({ entityId: 'alice', slug: SLUG, sourceId: SRC, confidence: 1, establishedBy: 'manual', canonical: null })
+      .catch((err: unknown) => { if (!String(err).includes('page not found')) throw err; })],
+  ]),
+  ...variants('unlinkEntityIdentityRow', [['default', (e) => e.unlinkEntityIdentityRow({ entityId: 'alice', slug: SLUG, sourceId: SRC })]]),
+  ...variants('listEntityIdentityRows', [
+    ['all', (e) => e.listEntityIdentityRows({})],
+    ['entity', (e) => e.listEntityIdentityRows({ entityId: 'alice' })],
+    ['seed+grant+private', (e) => e.listEntityIdentityRows({ entityId: 'alice', slug: SLUG, slugSourceId: SRC, allowedSources: SRCS, excludePrivate: true })],
+  ]),
+  ...variants('readEntityIdentityIdsForPages', [['default', (e) => e.readEntityIdentityIdsForPages([{ sourceId: SRC, slug: SLUG }, { sourceId: 'src-b', slug: SLUG2 }])]]),
+  ...variants('readCanonicalTwin', [['default', (e) => e.readCanonicalTwin(SRC, SLUG)]]),
+  ...variants('readEntityInboundEdges', [
+    ['local', (e) => e.readEntityInboundEdges(SLUG, SRC, { excludePrivate: false, originSameSource: false })],
+    ['remote+private', (e) => e.readEntityInboundEdges(SLUG, SRC, { excludePrivate: true, originSameSource: true })],
+  ]),
+  ...variants('readExtractionLagCounts', [['default', (e) => e.readExtractionLagCounts({ sourceId: SRC, versionTs: '2000-01-01T00:00:00Z', attendance: true, held: true })]]),
+  ...variants('readIgnoredPrivacyLabelPages', [
+    ['slugs', (e) => e.readIgnoredPrivacyLabelPages(SRC, { slugs: [SLUG] })],
+    ['since', (e) => e.readIgnoredPrivacyLabelPages(SRC, { since: '2000-01-01T00:00:00Z' }, { limit: 5 })],
+  ]),
+  ...variants('listUnretiredPagesBySlugPattern', [['default', (e) => e.listUnretiredPagesBySlugPattern(SRC, ['people/dr-%'], 5)]]),
+  ...variants('listNameVariantCandidates', [['default', (e) => e.listNameVariantCandidates(SRC,
+    { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5 })]]),
+  ...variants('listVisibleNameVariantCandidates', [
+    ['all', (e) => e.listVisibleNameVariantCandidates(SRC, { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5 })],
+    ['caller', (e) => e.listVisibleNameVariantCandidates(SRC, { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5 }, { excludePrivate: true })],
+  ]),
+  ...variants('listNameVariantCardCandidates', [
+    ['all', (e) => e.listNameVariantCardCandidates(SRC, { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5 })],
+    ['caller', (e) => e.listNameVariantCardCandidates(SRC, { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5 }, { excludePrivate: true })],
+  ]),
+  ...variants('readVisibleVariantPages', [
+    ['all', (e) => e.readVisibleVariantPages(SRC, [SLUG])],
+    ['caller', (e) => e.readVisibleVariantPages(SRC, [SLUG], { excludePrivate: true })],
+  ]),
+  ...variants('countDistinctInboundLinkers', [['default', (e) => e.countDistinctInboundLinkers([SRC], [SLUG])]]),
+  ...variants('readSourceMembership', [
+    ['default', (e) => e.readSourceMembership(SRC)],
+    ['lock', (e) => e.transaction((tx: any) => tx.readSourceMembership(SRC, { lock: true }))],
+  ]),
+  ...variants('findTopologyChanges', [['default', (e) => e.transaction((tx: any) => tx.findTopologyChanges(JOURNAL_REQUEST, [JOURNAL_REQUEST]))]]),
+  ...variants('readTopologyChangeDigest', [['default', (e) => e.readTopologyChangeDigest(JOURNAL_REQUEST, 'default')]]),
+  ...variants('renewWriteClaim', [['default', (e) => e.renewWriteClaim({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, leaseMs: 30_000, phaseJson: null })]]),
+  ...variants('releaseUnpublishedClaim', [['default', (e) => e.releaseUnpublishedClaim({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, reason: 'parity', charge: false })]]),
+  ...variants('expireStaleWriteClaims', ([false, true] as const).map((direct) => [direct ? 'direct' : 'default',
+    (e: any) => e.expireStaleWriteClaims({ hostId: JOURNAL_REQUEST, charge: true, deadOwners: [] }, { direct })])),
+  ...variants('hasClaimableWrite', ([null, true] as const).map((priority) => [priority === null ? 'default' : 'priority',
+    (e: any) => e.hasClaimableWrite(JOURNAL_REQUEST, [], { priority })])),
+  ...variants('selectClaimableWrite', ([[null, false], [true, false], [false, true]] as const).map(([priority, holder]) => [
+    `${priority === null ? 'default' : priority ? 'priority' : 'fifo'}${holder ? '-holder' : ''}`,
+    (e: any) => e.transaction((tx: any) => tx.selectClaimableWrite({ hostId: JOURNAL_REQUEST, excludeRoots: [], fifoRoots: [], laneRoots: [], nonce: 'n', syncSeen: {},
+      priority, leaseHolder: holder ? { lockPrefix: 'gbrain-sync:', pid: 1, host: 'h' } : null }))])),
+  ...variants('selectClaimableLaneHead', ([null, true, false] as const).map((priority) => [priority === null ? 'default' : priority ? 'priority' : 'fifo',
+    (e: any) => e.transaction((tx: any) => tx.selectClaimableLaneHead({ hostId: JOURNAL_REQUEST, worktreeId: JOURNAL_REQUEST, run: 'run', seenSequence: null, nonce: 'n', priority }))])),
+  ...variants('stampLaneHeadClaim', [['default', (e) => e.transaction((tx: any) => tx.stampLaneHeadClaim({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, leaseMs: 60_000, phaseJson: '{}' }))]]),
+  ...variants('reclaimReleasedWrite', [['default', (e) => e.reclaimReleasedWrite({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, leaseMs: 60_000, phaseJson: '{}' })]]),
+  ...variants('chargeTransientInterruption', [['default', (e) => e.chargeTransientInterruption({ id: JOURNAL_REQUEST, token: JOURNAL_REQUEST, baseMs: 1000, maxMs: 15000 })]]),
+  ...variants('readTopologyChange', [['default', (e) => e.readTopologyChange(JOURNAL_REQUEST, JOURNAL_REQUEST)]]),
+  ...variants('insertTopologyChange', [['default', (e) => e.transaction((tx: any) => tx.insertTopologyChange({
+    principalId: JOURNAL_REQUEST, requestId: JOURNAL_REQUEST, digest: 'd'.repeat(64), operation: 'remove', sourceId: SRC,
+    sourceIncarnation: JOURNAL_REQUEST, worktreeIds: [], state: 'recovering', recovery: { step: 1 }, recoveryBytes: 12,
+    intentBytes: 34, terminalBytes: 4096, outcome: null,
+  }))]]),
+  ...variants('claimHousekeepingTurn', ([false, true] as const).map((direct) => [direct ? 'direct' : 'default',
+    (e: any) => e.claimHousekeepingTurn({ op: 'parity-housekeeping', hostId: JOURNAL_REQUEST, intervalMs: 60_000, leaseMs: 3_600_000,
+      consumerKinds: ['serve', 'sync'], consumerLiveMs: 30_000 }, { direct })])),
+  ...variants('claimNotifierLease', [['default', (e) => e.claimNotifierLease({ hostId: JOURNAL_REQUEST, ownerId: INCARNATION, kind: 'serve', pid: 4242, leaseMs: 30_000 })]]),
+  ...variants('listNotifierHostSourceRows', [['default', (e) => e.listNotifierHostSourceRows()]]),
+  ...variants('readNotifierLease', [['default', (e) => e.readNotifierLease(JOURNAL_REQUEST)]]),
+  ...variants('holdsNotifierLease', [['default', (e) => e.holdsNotifierLease(JOURNAL_REQUEST, INCARNATION, 3)]]),
+  ...variants('releaseNotifierLease', [['default', (e) => e.releaseNotifierLease(JOURNAL_REQUEST, INCARNATION)]]),
+  ...variants('readNotifierSources', [['ids', (e) => e.readNotifierSources([JOURNAL_REQUEST])], ['all', (e) => e.readNotifierSources(null)]]),
+  ...variants('writeNotifierState', [['default', (e) => e.writeNotifierState(JOURNAL_REQUEST, { state: 'retry', reason: 'sync_failed', firstDue: 'keep', attempts: 2,
+    nextRetryInMs: 60_000, progress: true, error: { code: 'E_SYNC', message: 'failed', tracePath: null } })]]),
+  ...variants('writeNotifierCoverage', [['default', (e) => e.writeNotifierCoverage(JOURNAL_REQUEST, { head: 'abc123', mode: 'watch', ownerHostId: JOURNAL_REQUEST,
+    ownerKind: 'serve', ownerPid: 4242 })]]),
+  ...variants('recordNotifierSyncerHost', [['default', (e) => e.recordNotifierSyncerHost(JOURNAL_REQUEST, INCARNATION)]]),
+  ...variants('readNotifierStatusRows', [['ids', (e) => e.readNotifierStatusRows([JOURNAL_REQUEST])], ['all', (e) => e.readNotifierStatusRows(null)]]),
+  ...variants('hasNotifierCoverage', [['default', (e) => e.hasNotifierCoverage()]]),
+  ...variants('upsertWantedMarker', [['default', (e) => e.upsertWantedMarker({ sourceId: JOURNAL_REQUEST, intent: 'freshness', wantedHead: 'abc123', requestedBy: 'webhook', jobId: 7 })]]),
+  ...variants('attachWantedMarkerJob', [['default', (e) => e.attachWantedMarkerJob(JOURNAL_REQUEST, 'pull', 2, 7)]]),
+  ...variants('readWantedMarkers', [['ids', (e) => e.readWantedMarkers([JOURNAL_REQUEST])], ['all', (e) => e.readWantedMarkers(null)]]),
+  ...variants('readDueWantedMarkers', [['ids', (e) => e.readDueWantedMarkers([JOURNAL_REQUEST])], ['all', (e) => e.readDueWantedMarkers(null)]]),
+  ...variants('pruneSatisfiedWantedMarkers', [['default', (e) => e.pruneSatisfiedWantedMarkers([JOURNAL_REQUEST])]]),
+  ...variants('clearWantedMarker', [['default', (e) => e.clearWantedMarker(JOURNAL_REQUEST, 'pull', 2)]]),
+  ...variants('settleFreshnessMarker', [['default', (e) => e.settleFreshnessMarker(JOURNAL_REQUEST, 2, 'abc123')]]),
+  ...variants('listSourceWantedMarkers', [['default', (e) => e.listSourceWantedMarkers(JOURNAL_REQUEST)]]),
+  ...variants('readFirstDue', [['default', (e) => e.readFirstDue([JOURNAL_REQUEST])]]),
+  ...variants('readSourceSyncShape', [['default', (e) => e.readSourceSyncShape(JOURNAL_REQUEST)]]),
+  ...variants('readNotifierFirstDue', [['default', (e) => e.readNotifierFirstDue([JOURNAL_REQUEST])]]),
+  ...variants('readDrainHolderProgress', [['default', (e) => e.readDrainHolderProgress(JOURNAL_REQUEST, '1970-01-01T00:00:00.000Z')]]),
+  ...variants('completeHousekeepingTurn', [['default', (e) => e.completeHousekeepingTurn({ op: 'parity-housekeeping', hostId: JOURNAL_REQUEST })]]),
+  ...variants('readReceiptBudget', [['default', (e) => e.readReceiptBudget('persistence.receipt_retention_days', 30)]]),
+  ...variants('listCompactableReceipts', [['default', (e) => e.listCompactableReceipts(30)]]),
+  ...variants('readReceiptCompactionWindow', [['default', (e) => e.readReceiptCompactionWindow(720)]]),
+  ...variants('listReceiptCompactionCandidates', [['default', (e) => e.listReceiptCompactionCandidates(['committed'], '2026-01-01T00:00:00.000000Z', '10')]]),
+  ...variants('countKeptFailedReceipts', [['default', (e) => e.countKeptFailedReceipts('2026-01-01T00:00:00.000000Z')]]),
+  ...variants('listReservationsAfter', [['default', (e) => e.listReservationsAfter('0', 100)]]),
+  ...variants('listTrueUpRequests', [['default', (e) => e.listTrueUpRequests([JOURNAL_REQUEST])]]),
+  ...variants('trueUpReservations', [['default', (e) => e.transaction((tx: any) => tx.trueUpReservations([{ id: JOURNAL_REQUEST, old: 4096, kept: 800, effects: '0' }]))]]),
+  ...variants('readWriterVersionCutoff', [['default', (e) => e.readWriterVersionCutoff()]]),
+  ...variants('listWriterVersions', [['default', (e) => e.listWriterVersions(50)]]),
+  ...variants('recentWriterVersions', [['default', (e) => e.recentWriterVersions(7)]]),
+  ...variants('readSegmentedGateEvidence', [['default', (e) => e.readSegmentedGateEvidence(7)]]),
+  ...variants('readCapacityForecastInputs', ([false, true] as const).map((light) => [light ? 'light' : 'default',
+    (e: any) => e.readCapacityForecastInputs({ light })])),
+  ...variants('listPendingSegmentedProjections', [['default', (e) => e.listPendingSegmentedProjections({ limit: 10, reasons: ['segmented_projecting'] })]]),
+  ...variants('selectProjectionWindowJobs', [['default', (e) => e.selectProjectionWindowJobs({ after: { source_incarnation: JOURNAL_REQUEST, slug: SLUG }, highWater: null }, true)]]),
+  ...variants('claimSegmentedProjection', [['default', (e) => e.claimSegmentedProjection({ sourceId: 'default', slug: SLUG }, 'segmented_projecting:parity')]]),
+  ...variants('renewSegmentedProjectionClaim', [['default', (e) => e.renewSegmentedProjectionClaim({ sourceId: 'default', slug: SLUG }, 'segmented_projecting:parity')]]),
+  ...variants('releaseSegmentedProjectionClaim', [['default', (e) => e.releaseSegmentedProjectionClaim({ sourceId: 'default', slug: SLUG }, 'segmented_projecting:parity')]]),
+  ...variants('deleteProjectionJob', [['default', (e) => e.deleteProjectionJob({ sourceIncarnation: JOURNAL_REQUEST, slug: SLUG, revision: JOURNAL_REQUEST })]]),
+  ...variants('markProjectionRebuildFailed', [['default', (e) => e.markProjectionRebuildFailed({ sourceIncarnation: JOURNAL_REQUEST, slug: SLUG, revision: JOURNAL_REQUEST })]]),
+  ...variants('listGatedMirrorRequests', [['default', (e) => e.listGatedMirrorRequests(JOURNAL_REQUEST, 'segmented_mirror_writer_gate', ['segmented_mirror_writer_gate', 'withdrawal_mirror_failed'])]]),
+  ...variants('listEffectRecoveries', [['default', (e) => e.listEffectRecoveries(JOURNAL_REQUEST, null, 10)], ['after', (e) => e.listEffectRecoveries(JOURNAL_REQUEST, '12', 10)]]),
+  ...variants('selectClaimableEffect', [['default', (e) => e.transaction((tx: any) => tx.selectClaimableEffect(JOURNAL_REQUEST, []))], ['dead', (e) => e.transaction((tx: any) => tx.selectClaimableEffect(JOURNAL_REQUEST, ['1:n:2']))]]),
+  ...variants('readRequestEffects', [['default', (e) => e.readRequestEffects(JOURNAL_REQUEST)], ['git', (e) => e.readRequestEffects(JOURNAL_REQUEST, 'git')]]),
+  ...variants('listEmbeddingCandidates', [['default', (e) => e.listEmbeddingCandidates([SRC], ['targets_parked', 'embedding_zero_norm'])]]),
+  ...variants('readPlainSyncSource', [['default', (e) => e.readPlainSyncSource(SRC)]]),
+  ...variants('readOwnerOnlySourcesPresent', [['default', (e) => e.readOwnerOnlySourcesPresent()]]),
+  ...variants('readOwnerOnlySourceConfig', [['default', (e) => e.readOwnerOnlySourceConfig(SRC)]]),
+  ...variants('listOverdueHeldWrites', [['refresh', (e) => e.listOverdueHeldWrites(JOURNAL_REQUEST, 60_000, 'refresh')], ['import', (e) => e.listOverdueHeldWrites(JOURNAL_REQUEST, 60_000, 'import')]]),
+  ...variants('lockOverdueHold', [['refresh', (e) => e.transaction((tx: any) => tx.lockOverdueHold({ kind: 'refresh', refreshId: JOURNAL_REQUEST }))],
+    ['import', (e) => e.transaction((tx: any) => tx.lockOverdueHold({ kind: 'import', id: JOURNAL_REQUEST, importFrom: 'abc', maxWaitMs: 60_000 }))]]),
+  ...variants('listOwnerRecoveryHeads', [['default', (e) => e.listOwnerRecoveryHeads(JOURNAL_REQUEST, [])], ['excluded', (e) => e.listOwnerRecoveryHeads(JOURNAL_REQUEST, [JOURNAL_REQUEST])]]),
+  ...variants('listResumableRefreshes', [['default', (e) => e.listResumableRefreshes(JOURNAL_REQUEST, 60_000)]]),
+  ...variants('listSourceLastCommits', [['default', (e) => e.listSourceLastCommits(['default'])], ['none', (e) => e.listSourceLastCommits([])]]),
+  ...variants('readRequestEffects', [['default', (e) => e.readRequestEffects(JOURNAL_REQUEST)], ['git', (e) => e.readRequestEffects(JOURNAL_REQUEST, 'git')]]),
+  ...variants('stampEffectClaim', [['default', (e) => e.transaction((tx: any) => tx.stampEffectClaim({ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1', ownerJson: '{}' }))]]),
+  ...variants('claimEffectRecovery', [['default', (e) => e.claimEffectRecovery({ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1', ownerJson: '{}' })]]),
+  ...variants('renewEffectClaim', [['default', (e) => e.renewEffectClaim({ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' })]]),
+  ...variants('advanceEffectRow', [['default', (e) => e.advanceEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, slug: SLUG })]]),
+  ...variants('completeEffectRow', [['default', (e) => e.completeEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, outcomeJson: '{}' })]]),
+  ...variants('retryEffectRow', [['default', (e) => e.retryEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, reason: 'r', delayMs: 1000 })]]),
+  ...variants('retryBusyEffectRow', [['default', (e) => e.retryBusyEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, dataJson: '{}', delayMs: 1000 })]]),
+  ...variants('requeueEffectRow', [['default', (e) => e.requeueEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, dataJson: '{}', reason: 'r', delayMs: 1000 })]]),
+  ...variants('parkEffectRow', [['default', (e) => e.parkEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, dataJson: '{}' })]]),
+  ...variants('failEffectRow', [['default', (e) => e.failEffectRow({ ...{ id: '7', token: 'f0000000-0000-4000-8000-0000000000e1' }, reason: 'r' })]]),
+  ...variants('readMirrorGateRows', [['default', (e) => e.readMirrorGateRows([JOURNAL_REQUEST])]]),
+  ...variants('lockEffectGuard', [['brain', (e) => e.transaction((tx: any) => tx.lockEffectGuard(null))], ['worktree', (e) => e.transaction((tx: any) => tx.lockEffectGuard(JOURNAL_REQUEST))]]),
+  ...variants('hasRearmableTargets', [['default', (e) => e.hasRearmableTargets([JOURNAL_REQUEST], 'withdrawal_mirror_failed')]]),
+  ...variants('probeIdleWork', [['default', (e) => e.probeIdleWork({ hostId: 'f0000000-0000-4000-8000-0000000000e2', excludedRoots: [], publishing: false, retryingTopologies: [], laneRoots: [], cursor: { after: { source_incarnation: JOURNAL_REQUEST, slug: '' }, highWater: null }, abandonedBefore: '2026-11-19T00:00:00.000Z', foregroundPriority: true })]]),
+  ...variants('probeNoopEmbeddingSettle', [['default', (e) => e.probeNoopEmbeddingSettle('0')]]),
+  ...variants('lockNoopEmbeddingWindow', [['default', (e) => e.transaction((tx: any) => tx.lockNoopEmbeddingWindow({ from: '0', limit: 50 }))]]),
+  ...variants('readNoopEmbeddingCandidates', [['default', (e) => e.transaction((tx: any) => tx.readNoopEmbeddingCandidates({ hostId: 'f0000000-0000-4000-8000-0000000000e2', signature: 'sig', expectedModel: 'model-a', column: 'embedding', window: ['1'], pageIds: [1] }))]]),
+  ...variants('settleNoopEmbeddingRows', [['default', (e) => e.transaction((tx: any) => tx.settleNoopEmbeddingRows(['1']))]]),
+  ...variants('readSegmentedEmbedPage', [['id', (e) => e.readSegmentedEmbedPage({ id: 1 })], ['slug', (e) => e.readSegmentedEmbedPage({ sourceId: 'default', slug: 'notes/a' })]]),
+  ...variants('upsertChronicleRow', [['default', (e) => e.upsertChronicleRow({ sourceId: 'default', pageId: 1, contentHash: 'h', extractorVersion: 2, slug: 'p', state: 'skipped', reason: 'too_short', trigger: 'auto', principalKind: null, principalId: null, requestId: null, noExtract: false, nextAttemptAt: null })]]),
+  // the write-time chronicle decision's other statements (engine-sql/chronicle-ledger.ts)
+  ...variants('readChronicleRow', [['default', (e) => e.readChronicleRow({ sourceId: 'default', pageId: 1, contentHash: 'h', extractorVersion: 2 })]]),
+  ...variants('hasPendingAutoChronicleRow', [['default', (e) => e.hasPendingAutoChronicleRow('default', 1, 2)]]),
+  ...variants('countRecentChronicleReservations', [['default', (e) => e.countRecentChronicleReservations()]]),
+  ...variants('reserveChronicleJudgeSlot', [['default', (e) => e.reserveChronicleJudgeSlot(2, { sourceId: 'default', pageId: 1, contentHash: 'h' })]]),
+  ...variants('pruneChronicleReservations', [['default', (e) => e.pruneChronicleReservations()]]),
+  ...variants('insertConfigIfAbsent', [['default', (e) => e.insertConfigIfAbsent('chronicle.activated_at', '2026-01-01T00:00:00.000Z')]]),
+  ...variants('readPageTruthLead', [['default', (e) => e.readPageTruthLead(1)]]),
+  // the reads a page write makes before admission (engine-sql/page-mutation-reads.ts)
+  ...variants('readStoredPageHead', [['default', (e) => e.readStoredPageHead('default', 'notes/a')]]),
+  ...variants('readVersionSourcePath', [['default', (e) => e.readVersionSourcePath(1, 1)]]),
+  ...variants('readStoredPageLabels', [['default', (e) => e.readStoredPageLabels('default', 'notes/a')]]),
+  ...variants('readMemberPageReadable', [['default', (e) => e.readMemberPageReadable('default', 'notes/a', [], [], false)]]),
+  ...variants('readSlugFolderRules', [['default', (e) => e.readSlugFolderRules('default', 'notes/a')]]),
+  ...variants('readHiddenPageSlugs', [['default', (e) => e.readHiddenPageSlugs(['notes/a'], [])]]),
+  // get_page's chunk reads (engine-sql/page-window-chunks.ts)
+  ...variants('readWindowChunk', [['default', (e) => e.readWindowChunk(1, 1)]]),
+  ...variants('countPageChunks', [['default', (e) => e.countPageChunks(1)]]),
 ];

```

### a555 classification additions (full file diff)
```diff
diff --git a/test/helpers/postgres-engine-sql-cases.ts b/test/helpers/postgres-engine-sql-cases.ts
index db3a2b117f..19f6015269 100644
--- a/test/helpers/postgres-engine-sql-cases.ts
+++ b/test/helpers/postgres-engine-sql-cases.ts
@@ -333,19 +333,21 @@ export const DOMAIN_OF: Record<string, string> = {
   'countPageChildOrphans': OOS.doctorReads,
   'listSchemaPackSourceOverrides': OOS.doctorReads,
   'countContextualCoverage': OOS.doctorReads,
   'countAbandonedTakes': OOS.doctorReads,
   'countAppliedTakeGrades': OOS.doctorReads,
+  'readIgnoredPrivacyLabelCounts': OOS.doctorDerived,
   'countSafeIndexPending': OOS.doctorDerived,
   'countCredentialProjectionPending': OOS.doctorDerived,
   'countPagesByTypeAndOwner': OOS.doctorDerived,
   'listRecordedTombstones': OOS.doctorDerived,
   'countDerivedVisibility': OOS.doctorDerived,
   'listUntiledSegmentedPageRows': OOS.doctorDerived,
   'listTimelineHistoryBatch': OOS.doctorDerived,
   'readPageCompiledTruths': OOS.doctorDerived,
   'readEmbeddingBacklogAge': OOS.doctorDerived,
+  'readEmbedBacklogRows': OOS.doctorDerived,
   'listBudgetLimitedRows': OOS.doctorDerived,
   'readBudgetHoldAge': OOS.doctorDerived,
   'listImageAssetFiles': OOS.doctorDerived,
   'listAmbiguousExtractionInputs': OOS.doctorDerived,
   'listExtractionInputReceipts': OOS.doctorDerived,
@@ -355,11 +357,16 @@ export const DOMAIN_OF: Record<string, string> = {
   'listLiveGenerationRetirements': OOS.doctorDerived,
   'listHeldGenerations': OOS.doctorDerived,
   'listOrphanGenerationCandidates': OOS.doctorDerived,
   'listOntologyFactCandidates': OOS.doctorDerived,
   'readAtomProvenanceCounts': OOS.doctorDerived,
+  'listBodyRecheckGroups': OOS.doctorDerived,
+  'countReusedManagedAtoms': OOS.doctorDerived,
+  'readBodyRecheckPage': OOS.doctorDerived,
+  'listBodyRecheckVersions': OOS.doctorDerived,
   'readExtractRollup7d': OOS.doctorDerived,
+  'readExtractKindRollup7d': OOS.doctorDerived,
   'listRecordedHaltReasons7d': OOS.doctorDerived,
   'listCapacityCounters': OOS.doctorPersistence,
   'listOutstandingHolders': OOS.doctorPersistence,
   'countPersistenceRequestRows': OOS.doctorPersistence,
   'listLifetimeCounters': OOS.doctorPersistence,
@@ -396,10 +403,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'listCallerRefusalRows': OOS.doctorPersistence,
   'countCompactedCallerRefusals': OOS.doctorPersistence,
   'listLocalEditAdoptions': OOS.doctorPersistence,
   'listDerivationPurgeSweeps': OOS.doctorPersistence,
   'listOversizedPages': OOS.doctorPages,
+  'listScraperJunkCandidates': OOS.doctorPages,
   'countMarkedPages': OOS.doctorPages,
   'countOversizedCorePages': OOS.doctorPages,
   'readRawProvenanceGaps': OOS.doctorPages,
   'countUnverifiedExtractions': OOS.doctorPages,
   'listContentHashDuplicates': OOS.doctorPages,
@@ -413,20 +421,22 @@ export const DOMAIN_OF: Record<string, string> = {
   'countImageModalityMismatches': OOS.doctorPages,
   'readImagePageCoverage': OOS.doctorPages,
   'listFactsPageBodies': OOS.doctorPages,
   'listBracketPathPages': OOS.doctorPages,
   'listSlugPathCandidates': OOS.doctorPages,
+  'probeSlugSources': OOS.doctorPages,
   'listOrphanedAliasCounts': OOS.doctorSearch,
   'readSoftDeletedAliasCounts': OOS.doctorSearch,
   'listPageTypePairs': OOS.doctorSearch,
   'listTruncatedMarkdownBodies': OOS.doctorSearch,
   'countSegmentedMarkdownBodies': OOS.doctorSearch,
   'listRecentPageBodies': OOS.doctorSearch,
   'countSegmentedRecentPages': OOS.doctorSearch,
   'countPagesHiddenByPrefix': OOS.doctorSearch,
   'listGitImageHoldCounts': OOS.doctorSearch,
   'readProjectionBacklog': OOS.doctorSearch,
+  'countAtomExtractionBacklog': OOS.doctorSearch,
   'listAtomBacklogSourceIds': OOS.doctorSearch,
 
   'isAccessStateUnreadable': OOS.doctorAcc,
   'listRawOnlyRules': OOS.doctorAcc,
   'listAudienceMemberIds': OOS.doctorAcc,
@@ -489,10 +499,12 @@ export const DOMAIN_OF: Record<string, string> = {
   'listWorktreeBlockerRequests': OOS.doctorTerminal,
   'listInterimStoredObjectCounts': OOS.doctorBrain,
   'readOldestSourceCreatedAt': OOS.doctorBrain,
   'listVisibilityCandidatePages': OOS.doctorBrain,
   'countVisibilityNoncanonicalHolds': OOS.doctorBrain,
+  'countReadersNoncanonicalHolds': OOS.doctorBrain,
+  'listReaderCandidatePages': OOS.doctorBrain,
   'listContentBlockedReceipts': OOS.doctorBrain,
   'listPassAdmittedReceipts': OOS.doctorBrain,
   'listOrphanConnectorCheckpoints': OOS.doctorBrain,
   'listManagedSyncCursorFailureRows': OOS.doctorSync,
   'listManagedSyncOrphanRowsets': OOS.doctorSync,
@@ -546,10 +558,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'listExpirableFactIdsOfDeletedPage': OOS.factsCycleSites, 'readDeletedPageBody': OOS.factsCycleSites, 'expireFactsByIds': OOS.factsCycleSites,
   'listOntologyObservationSlugs': OOS.factsCycleSites, 'listDeletedPageSlugsWithActiveFacts': OOS.factsCycleSites,
   'scanUnfencedFactRows': OOS.factsCycleSites, 'listHeldFactRows': OOS.factsCycleSites, 'listFencedFactsOfMissingPages': OOS.factsCycleSites,
   'readFenceRowNumHint': OOS.factsCycleSites, 'readSourceCheckoutPath': OOS.factsCycleSites, 'readLiveStoredBody': OOS.factsCycleSites,
   'listPageStates': OOS.factsCycleSites, 'countSegmentedVersionsOfPage': OOS.factsCycleSites,
+  'deleteFactRelinkMemos': OOS.factRelinkAttempts,
   'expireFactsByWithdrawal': OOS.factsPurge,
   'insertFactPurge': OOS.factsPurge,
   'upsertPagePurges': OOS.factsPurge,
   'listRequestsCarryingClaim': OOS.factsPurgePlan,
   'listRequestsHoldingStagings': OOS.factsPurgePlan,
@@ -676,10 +689,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'listOrphanedFenceRows': OOS.factsRepair,
   'readFactSnapshots': OOS.factsRepair,
   'listConceptLineageRows': OOS.factsRepair,
   'listConceptInputRows': OOS.factsRepair,
   'listNamedVisibilityRows': OOS.factsRepair,
+  'listFactRelinkOutcomes': OOS.factRelinkAttempts,
   'listFactsForPage': OOS.factsCycle,
   'listFactsForRelevance': OOS.factsTrust,
   'listFactsReconcileBacklog': OOS.factsPurge,
   'settleFactsReconcile': OOS.factsPurge,
   'lockReconcileRevision': OOS.factsPurge,
@@ -857,10 +871,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'listQualifiedSymbolNames': OOS.chunkReads,
   'listSymbolLanguages': OOS.refusalSwallowSites,
   'listSupportedChunkIds': OOS.refusalSwallowSites,
   'listSymbolChunkIds': OOS.refusalSwallowSites,
   'listWalkChunkRows': OOS.refusalSwallowSites,
+  'readReindexSpendInputs': OOS.refusalSwallowSites,
   'listWithdrawalChunks': OOS.chunkReads,
   'deleteChunksForPages': OOS.chunkReads,
   'listContextualModeCandidates': OOS.chunkReads,
   'resolveFrozenHits': OOS.chunkReads,
   'timelineRead': OOS.helper,
@@ -982,10 +997,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'readMcpRollupPrunedBefore': OOS.telemetry,
   'readMcpRequestLogPage': OOS.telemetry,
   'logMcpRequest': OOS.telemetry,
   'readMcpLogPruneCutoff': OOS.telemetry,
   'pruneMcpRequestLogBatch': OOS.telemetry,
+  'upsertFactRelinkAttempt': OOS.factRelinkAttempts,
   'readMcpLifetimeUsage': OOS.telemetry,
   'logChatUsage': OOS.chatUsage,
   'readChatUsage': OOS.chatUsage,
   'readFieldUsageSamples': OOS.fieldUsage,
   'aliasFanoutRead': OOS.helper,
@@ -1132,10 +1148,41 @@ export const DOMAIN_OF: Record<string, string> = {
   'listPendingContradictions': OOS.trustProposals,
   'hasPersistenceTable': OOS.connectGate,
   'listManagedRootBindings': OOS.connectGate,
   'readGraduationGateRow': OOS.connectGate,
   'listRetiredDeactivations': OOS.connectGate,
+  'readNewestConversationFactId': OOS.factsConversation,
+  'findSpentConversationRequest': OOS.factsConversation,
+  'listConversationBatchRequests': OOS.factsConversation,
+  'readStoredConversationEntry': OOS.factsConversation,
+  'readPrincipalCounters': OOS.factsConversation,
+  'countConversationPagesToExtract': OOS.factsConversation,
+  'listMergedEntityAliases': OOS.factsConversation,
+  'moveConversationSourceWindows': OOS.factsConversation,
+  'stampConversationSourceWindows': OOS.factsConversation,
+  'countActiveConversationFacts': OOS.factsConversation,
+  'readConversationSlotValueHash': OOS.factsConversation,
+  'deleteConversationOutcomeRows': OOS.factsConversation,
+  'listPurgeTombstoneMatches': OOS.factsConversation,
+  'maxConversationRowNum': OOS.factsConversation,
+  'listHeldFactSlots': OOS.factsConversation,
+  'countPageConversationFacts': OOS.factsConversation,
+  'countConversationWindowFacts': OOS.factsConversation,
+  'countConversationFactsOutsideWindows': OOS.factsConversation,
+  'clearConversationPageFacts': OOS.factsConversation,
+  'narrowConversationExpiredCopies': OOS.factsConversation,
+  'findSameClaimFenceRow': OOS.factsConversation,
+  'findOntologyTwin': OOS.factsConversation,
+  'readRelinkSource': OOS.factsConversation,
+  'factRelinkAttemptsTableExists': OOS.factsConversation,
+  'readReextractOutcomeRow': OOS.factsConversation,
+  'listUnbackedConversationRows': OOS.factsConversation,
+  'listUnlinkedConversationRows': OOS.factsConversation,
+  'listEntityHintPages': OOS.factsConversation,
+  'lockPageById': OOS.factsConversation,
+  'listClearedRelinkedFacts': OOS.factsConversation,
+  'countEmbeddedFactsAmong': OOS.factsConversation,
   // Group A (decide store)
   'readDecideState': OOS.decideStore,
   'upsertDecideState': OOS.decideStore,
   'deleteDecideState': OOS.decideStore,
   'ensureDecideState': OOS.decideStore,
@@ -1332,10 +1379,11 @@ export const DOMAIN_OF: Record<string, string> = {
   'completeSubagentToolExecution': OOS.minionJobs,
   'failSubagentToolExecution': OOS.minionJobs,
   // group D (takes, salience and code-edge reads)
   'countOffGridTakeWeights': OOS.takesReads,
   'countTakes': OOS.takesReads,
+  'insertImpactLogRow': OOS.refusalSwallowSites,
   'planFactPurgeTakes': OOS.takesReads,
   'listTakeRowsForPage': OOS.takesReads,
   'readTakePreimages': OOS.callerRawSql, 'listHeldFenceTakeRows': OOS.takesReads, 'readLivePageIdBySlug': OOS.extractTakes, 'readPageTierRef': OOS.extractTakes, 'readPageTierRows': OOS.extractTakes, 'pageHasFrontmatterKey': OOS.extractTakes,
   'listTakeIdsLeavingFence': OOS.extractTakes, 'listTakePreimages': OOS.extractTakes, 'deleteTakesByIds': OOS.extractTakes, 'findTakeId': OOS.extractTakes,
   'readTakeRowTrust': OOS.takesReads, 'readTakeTrustRef': OOS.takesReads,

```

## Full per-member payloads

The companion JSON contains every changed golden object before/after (lane, SQL display, parameter shapes, full textSha256), all 1971 classification additions/78 reassignments, every driver addition, later classification additions, source locations, source diffs and the hypotheses above. Bun elision remains marked rather than invented.
