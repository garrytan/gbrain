# Part 8 handoff 3 (ruling H, brief EMBER-p8-successor-6)

Written 2026-12-12 (PST) by part 8 owner session fa3708dd-c26e-4ed3-8b5c-52aa198ce6a9 after its 4th compaction.

TL;DR: `vorflux/part8` = `vorflux/part8-ckpt6` = `76ff565473` is the accepted checkpoint (ruling EMBER-p8-ckpt6-1).
Item 7 (EMBER-p8-imp-links-1, replaceDerivedLinks options) is test-first at the RED step only: the red test is
pushed on `vorflux/part8-links` = `a4b21b4222`. No source change is made yet. We learned that the Rust arm also
refuses `getLinks`/`getBacklinks` with a `temporal` read policy, so ruling item 4 ("byte-identical temporal getLinks")
needs that read served too. You should build the store change below, then the temporal read, then checkpoint.

Earlier notes still hold: HANDOFF-p8-2.md on `vorflux/part8-handoff-2` (a985ede5a8; rulings in `handoff-p8-2/rulings/`)
and HANDOFF-p8-1.md on `vorflux/part8-handoff-1` (bf0fdcfa63; rulings A-L).

## 1. Branch heads (origin, verified 2026-12-12)

| Branch | Head | State |
|---|---|---|
| vorflux/part8 | 76ff565473 | Accepted checkpoint: 7b 9f7deeca95 + flagreg + imp six adapters + fxa/fxc/fxe + store-boundary fix + getRawData fix. |
| vorflux/part8-ckpt6 | 76ff565473 | Same as part8. |
| vorflux/part8-links | a4b21b4222 | 76ff565473 + red test `test/engine-parity/derived-link-options.test.ts` (+ postgres-unit-arms entry). |
| vorflux/part8-ckpt6-fr | 25143e4e50 | Worker line used for the checkpoint; merged. |
| vorflux/part8-ckpt6-7b | b4b57d92b0 | Worker line used for the checkpoint; merged. |
| vorflux/part8-handoff-3 | this note | 76ff565473 + this note only. Never merge it. |

Do not merge: vorflux/p9-init-red, vorflux/part8-backup-914f9cfd1b, any fu-5.3 branch, vorflux/part7b 982bea5062.

## 2. Checkpoint 76ff565473 evidence

- Gates all 0 (`handoff-p8-3/logs/ckpt-76ff565473-gates-status.txt`): master-preserved, module-size, function-size,
  raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes, tsc, verify.
- Targeted 3-arm run on the 28-file list (`handoff-p8-3/testlist-imp.txt`): 617 pass, 1 skip, 1 fail. The one fail is
  the import-command tally pin (1 equal, 3 refused; pin wants 4/0/0). That pin is item 7.
- B1 at the checkpoint: own +38/-15; carried imp +177/-45, flagreg +66/-18; inherited 7b +6100/-828.
- Keep `handoff-p8-3/logs/RAW-revert-red.log` (getRawData revert-red) and `TPDL-*.log` for READY (A1 proofs).

## 3. Item 7 state: replaceDerivedLinks options (EMBER-p8-imp-links-1 = A)

Red test: `test/engine-parity/derived-link-options.test.ts`, 10 parity cases + a Rust tally pin {compared:10, refused:0,
diverged:0}. Red log: `handoff-p8-3/logs/DLO-red.log` (Rust: 0 equal, 8 refused; 3 fails). Refusal list:
`handoff-p8-3/logs/DLO-dbg.log` (`[DEBUG-REFUSAL]` lines, from a temporary harness print that was reverted):

- no options: `getLinks (option temporal)` refused (the publication itself runs; the read refuses).
- lineGrammar (x2), temporalBody, wanted, batch: `replaceDerivedLinks[Batch] (option ...)` refused.
- name row with no readAt: `getLinks (option temporal)` refused.
- caller transaction: `replaceDerivedLinks (a caller-read origin snapshot)` refused.
- the two "moved generation" cases fail on Rust with the typed refusal instead of DerivedLinkSettingsChangedError.

import-command evidence: `handoff-p8-3/logs/IMPCMD-dbg.log`. Its 3 refused cases (markdown import + unchanged re-import,
modified re-import, folder source) all stop on `replaceDerivedLinks (option lineGrammar)`.
Caller: `src/core/link-reconciliation.ts` (~140-200) passes lineGrammar, wanted {producers ['body','frontmatter'], rows,
readAt}, expectedEndpoints and temporalBody, and maps DerivedLinkSettingsChangedError to `revision_conflict`.

### 3a. Design (reuses part 8's relationship refresh; no second refresh path, so no DECISION)

The donor (848ca507b7: store-members/link-refresh.ts `atomically`/`temporalStore`) rewrites core
link-temporal-apply.ts and link-relationships.ts onto engine members and deletes `relationship_refresh.rs`. That is a
second refresh path and heavy against master. Do not follow it wholesale; hand-port pieces and name 848ca507b7.

Rust (`rust/crates/gbrain-store/src/link_queries.rs`):
- `DerivedItem` (~160-200): add `wanted: Option<{rows, producers, read_at, read_at_missing}>` and
  `temporal: Option<{tense_rows, transitions, explicit_targets}>`.
- `publish()` (~755), right after `let id = page.id;`: if `read_at_missing` and producers non-empty ->
  `invalid_state("wanted_read_at", ...)`; drop rows whose foreign `target_source_id` is not registered; call
  `wanted_links::replace_rows_in(tx, now, id, &page.source_id, ...)` (`wanted_links.rs` ~340). This keeps PGLite's
  order (replaceWantedLinks runs first in publishDerivedLinks' pipeline).
- After the write: extract a tx-level `pub(crate) fn apply_temporal_rows(tx, &ApplyTemporalInput, now)` from the
  `apply_link_temporal_rows` closure (`link_queries/link_temporal.rs` ~1860) and call it with producers =
  DERIVED_PRODUCERS ['timeline','explicit','frontmatter','dream','inline'] and link_types = `ctx.temporal_types()`.
  Return keys_after from publish and add it to `touched` before `relationship_refresh::refresh`
  (`replace_derived_links_with_refresh` ~1072). PGLite ALWAYS applies temporal evidence, even with no options.

TS (`src/core/rust-engine/store-members/link-queries.ts`, `derivedItem()` ~137, `publish()` ~169):
- Accept lineGrammar, wanted, temporalBody, `origin.snapshot`. Keep lockTimeoutMs refused.
- Run inside `this.transaction(async tx => ... (await (tx as unknown as RustEngine).storeFor(...)).brain ...)`
  (pattern: store-members/jobs.ts admitJob; savepoint when nested).
- Order: primeRelationSemantics unless every item is semanticsPrimed; then for all lineGrammar items check
  `getConfig(LINK_EXTRACTION_GENERATION_KEY) === lineGrammar.generation` else throw DerivedLinkSettingsChangedError
  (batch: once, before any publish); then per item: snapshot = origin.snapshot ?? tx.readPageSnapshot(lowercased slug,
  {sourceId}); temporal rows from a new pure helper exported by `src/core/link-temporal-apply.ts` (use it inside
  applyTemporalEvidence too, so the SQL engines stay byte-identical) with inlineRanges = lineGrammar?.effectiveRanges
  ?? effectiveRangesEnabled(tx); wanted rows filtered by producer and slug shape, sanitizeForJsonb(context),
  read_at_missing computed over ALL rows (as replaceWantedLinks does).
- DERIVED_ERRORS: `wanted_read_at` -> `new Error('replaceWantedLinks: name rows need the readAt taken before the extraction read')`.
- Update the file header comment; rust/docs/store/link_queries.md 207-210 already says the options are served.

### 3b. New finding: temporal reads

`getLinks(slug, {temporal})` and `getBacklinks(slug, {temporal})` refuse on Rust (`option temporal`). The donor also
refused them. Ruling item 4 names "temporal getLinks", so serve them: the walk members already filter with
`edge_passes(read, link, temporal, today)` (link_queries.rs ~1596, ~1689). Plumb `temporal` into the getLinks/
getBacklinks store inputs the same way, test-first (the red test already covers status live/ended, asOf, and backlinks
status all/live).

### 3c. Then

1. Green on 3 engines, then revert-red per option; logs as `DLO-green.log`, `DLO-revert-red.log`, and import-command
   1/3 -> 4/0.
2. Rebuild addon; cargo fmt --check; clippy -D warnings (flock); tsc under flock with 12 GB.
3. `ckpt.sh /code/garrytan/gbrain-p8-imp <tag> <addon> gbrain_test_p8_N <testlist-imp.txt + derived-link-options>`.
4. Fast-forward vorflux/part8 to the new head; push; report CHECKPOINT <sha> with the own B1 line.

## 4. Queue after item 7 (unchanged order)

1. Item 8, EMBER-p8-mf6-1 = A: hand-port listExactIdentityCandidates, rankEntities, readRankCoverage from fu-5.3-rust
   2a03914192; then `git cherry-pick -x 313c718d2d 541ecd0a38`. Own B1 line.
2. Item 11, MF-RECUT-P8 (handoff-p8-2/rulings/ruling-recut-c1-1.md): 21 adapters from the backup branch.
3. Item 12, G5-40: harness.ts checkRustArm (~521-549), test-first.
4. Items 9-10: merge w82m ac76ed1dc3 (44-file list), then w85 8318f20ff5 Part C, then w85b 8069d49a3f
   (page-body-readers rows may only shrink; DECISION otherwise).
5. READY items: HANDOFF-p8-2.md section 5; must-fix 2 (8.5 privacy); P8-G4-5/G4-6; embedding-plane.ts doctor PGLite
   hint (check whether fxe 35d345eeaa/d4cb30c830 closed it); A1 proofs; B1 report; one batched master merge
   (origin/master ffab42f2bb at this writing).

## 5. Machine notes (this machine; a new owner's machine will differ)

- Scripts: `handoff-p8-3/scripts/` (ckpt.sh, gates.sh, postmerge.sh, pt.sh, run-sweep.sh). pt.sh sets
  GBRAIN_TEST_RUST_ARM=1 and the addon env and runs 3 arms. ckpt.sh does not run cargo fmt or clippy.
- Postgres: one database per parallel job. Addon build:
  `flock <lock> env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`.
- tsc needs `NODE_OPTIONS=--max-old-space-size=12288` (8 GB exits 134). `regen:all` can exit 137; run it again.
- Donor commit 914f9cfd1be2ee81ed331dbdb113391de4fc1679: use the SHA; read files with `git show <sha>:<path>`.
