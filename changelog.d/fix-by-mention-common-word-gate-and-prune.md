**Suppress single-word common English words and default-ignored titles from gazetteer auto-mentions, and add a safe batched prune repair.**

<!-- behavior-change: by_mention_common_word_gate -->

### Fixed
- Gate single-word titles, aliases, and handles in `buildGazetteer` (shared across plain-text auto-mentions, typed NER extraction, and meeting-timeline mentions) against a punctuation-normalized English common-word, stopword, contraction, quarter, and numeric filter (`src/core/mentions/common-words.ts`), suppressing common single-word titles even when capitalized in headings or sentences unless opted in via `mentions.allow` while keeping multi-word declared aliases and unchanged policy fingerprints intact (GST-5451).
- Enforce `DEFAULT_IGNORE_LIST` and `mentions.ignore` even when a page with that exact title exists (`mentions.ignore` overrides `mentions.allow` and existing pages; `mentions.allow` overrides `DEFAULT_IGNORE_LIST` and the common-word gate) while leaving explicit `[[wikilinks]]`, `[markdown](links)`, manual `add_link`, and multi-word aliases unaffected.
- Add explicit-only, dry-run-first `gbrain repair prune-noisy-mentions` (`--batch-size`, default 10,000, max 100,000) to preview and prune stale plain-text derived auto-mention edges (`link_type='mentions' AND link_source='mentions'`) originating from sources in scope in bounded short-transaction batches via `idx_links_to` with strict alias reads, TOCTOU fencing, and per-batch belief coverage, without modifying explicit links, typed NER mentions, pages, or git files.
