---
important: regression
---

**`gbrain embed --stale` now runs text embeddings before stale images under one shared cycle deadline and holds confirmed corrupt image bytes by content hash.**

### Fixed
- Text embedding runs before the stale image sweep on `gbrain embed --stale` and both phases share the `GBRAIN_EMBED_TIME_BUDGET_MS` deadline so slow or failing images cannot starve text progress or overrun the budget window.
- Multimodal provider HTTP 4xx rejections fail fast without retry while transient 429 and 5xx retries stay unchanged. Confirmed content-specific invalid or corrupt image responses enter a persistent per-content-hash hold so unchanged bad bytes are skipped on later cycles and retried automatically once the source file changes. Generic HTTP 400 responses never enter the hold.
- Original image files stay untouched on disk, and new image hold, budget, and provider failure diagnostics emit bounded counts and reason codes without private paths, filenames, slugs, or sample payloads.
