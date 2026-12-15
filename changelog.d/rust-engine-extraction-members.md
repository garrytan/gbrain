**Link extraction, the extract bookkeeping and the extraction doctor counts now run on a Rust brain through engine calls.**

### Changed
- The per-page extraction watermark and receipt, the extract receipt slot and seal checks, the 7-day extract rollup day write, the links-extraction lag census, the ontology rival read, the live-at-revision filter, the attendance name lookup, the pending-extraction page list, the atom backlog count and the one-kind rollup read are engine calls instead of raw SQL. Postgres and PGLite send the same statements as before.
- A Rust brain answers each of them, so `extract`, `extract --explain`, the extract receipt and rollup writes and the extract doctor counts no longer stop at their first raw statement there.
- Tests: `test/engine-parity/page-extraction-state.test.ts`, `extract-bookkeeping.test.ts`, `entity-reads.test.ts`, `cli-reads-import.test.ts`, `cli-reads-ops.test.ts`, `attendance-pages.test.ts` and `doctor-search.test.ts` check each on every engine arm.
- `gbrain import` on a Rust brain runs its link and timeline extraction to the end: the timeline rows it writes right after the import read each page's trust tier through an engine call, and automatic link resolution reads its page batch from the Rust store instead of falling back one page at a time. Postgres and PGLite send the same statements as before.
