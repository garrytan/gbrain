<!-- behavior-change: facts_dedup_veto_gst5459 -->
**Prevent silent memory loss when similar facts differ in technical identifiers, versions, file paths, signed numbers, comparison operators, or mid-sentence proper names.**

### Added
- Pure-TypeScript zero-database discriminator guard in `src/core/facts/idf-veto.ts` behind `facts.dedup_veto` (default `on`, also supports `shadow` and `off`) covering position-anchored comparison and equality operators and signed numbers on differently worded cosine pairs, case-preserving technical identifiers and file paths without plain-English prose false positives, aligned paired slot labels, subject-aware mid-sentence proper nouns that exempt true Title-Case headings, and the exported pure Fellegi-Sunter corpus-IDF predicate.
- Allowlisted `dedup_vetoed` counters across `writeback_dedup` heartbeats, unmanaged `backstop.ts` inline results, managed `facts-prepare.ts` receipts and `extract_facts` responses, and `consolidate` details (with per-reason `dedup_veto_reasons` tallies) so `shadow` mode measures every guarded write and merge lane cleanly.

### Fixed
- Guard automatic extraction cosine drops (both unmanaged `backstop.ts` and managed `facts-prepare.ts` with OCC revalidation), untyped `consolidate` clustering, different-kind silent drops in `decideSingleFact`, capture-lane near-duplicate telemetry, and `#6333` same-page rewording shadows against merging distinct entities, versions, paths, operators, or signed values while keeping manual `remember` same-kind supersession, exact-text deduplication, entity page deduplication, and post-`forget` recall untouched.
- Filter candidate visibility and expiry defensively in unmanaged `backstop.ts` and pass `excludeMemberPages` in `findNearDuplicate` and `samePageRewording` so private or member-page facts never displace or drop world facts.
