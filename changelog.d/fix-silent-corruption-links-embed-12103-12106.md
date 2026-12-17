---
important: data-loss
---

**Prevent silent wikilink deletion on database interruptions and align embedding vectors by response index.**

### Fixed
- Rethrow database connection drops, transient network and DNS errors, stale cached plans, lock or statement timeouts in basename indexing, PGLite lifecycle interruptions, and Rust owner-IPC or store interruption errors in `src/core/link-target-metadata.ts` and `src/core/link-extraction.ts` so `runLinksEffect` and `prepareAutomaticLinks` fail and retry instead of caching an empty basename index or null target and silently deleting valid wikilinks (Fixes #12103, Supersedes #12111).
- Reorder OpenAI-shaped embedding responses by `data[].index` in `src/core/ai/embedding-response-order.ts` and `src/core/ai/gateway.ts` across native OpenAI, OpenAI-compatible text (including Voyage and Perplexity base64 shims), Voyage multimodal, and OpenAI-compatible multimodal paths, preserving positional order only when `index` is omitted or zero on every row while failing loudly on mixed, duplicate, non-integer, or out-of-range indexes and charging multimodal `BudgetTracker` spend when post-HTTP validation fails (Fixes #12106, Supersedes #12118).
- Added dual-backend PGLite and PostgreSQL regression coverage in `test/links-resolution-connection-loss.test.ts` (registered in `test/postgres-unit-arms.txt`) and loopback HTTP regression coverage in `test/embedding-response-index-order.test.ts` (Contributed by @DaCal90).
