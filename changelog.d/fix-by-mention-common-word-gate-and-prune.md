**Suppress single-word common English words and default-ignored titles from plain-text auto-mentions, and add a safe batched prune repair.**

<!-- behavior-change: by_mention_common_word_gate -->

### Fixed
- Gate single-word titles, aliases, and handles in `buildGazetteer` against a shared punctuation-normalized English common-word, stopword, contraction, quarter, and numeric filter (`src/core/mentions/common-words.ts`), suppressing common single-word page titles even when capitalized in headings or sentences unless explicitly opted in via `mentions.allow` (GST-5451).
- Enforce `DEFAULT_IGNORE_LIST` and `mentions.ignore` even when a page with that exact title exists (`mentions.ignore` overrides `mentions.allow` and existing pages; `mentions.allow` overrides `DEFAULT_IGNORE_LIST` and the common-word gate) while leaving explicit `[[wikilinks]]`, `[markdown](links)`, manual `add_link`, and multi-word aliases unaffected.
- Add explicit-only, dry-run-first `gbrain repair prune-noisy-mentions` (`--batch-size`, default 10,000, max 100,000) to preview and prune stale plain-text derived auto-mention edges (`link_type='mentions' AND link_source='mentions'`) in bounded short-transaction batches via `idx_links_to` without sorting or modifying explicit links, typed mentions, pages, or git files.
