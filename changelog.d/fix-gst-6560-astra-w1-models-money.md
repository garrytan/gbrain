**Keep local models local and enforce real USD spend limits across embed, chat caching, reindex, and Postgres backfills (GST-6560).**

<!-- behavior-change: embed_backfill_real_usd_cap_gst6560 -->
<!-- behavior-change: prompt_cache_budget_pricing_gst6560 -->
<!-- behavior-change: embed_image_consent_no_images_gst6560 -->

### Fixed
- Unified provider and model ID parsing on the earliest delimiter across gateway boot, model resolution, consent checks, init notices, and error recovery so slash-delimited local IDs such as `ollama/llama3` and `ollama/qwen3-embedding:8b` stay on Ollama while unknown slash prefixes fail with a configuration error instead of falling back to a hosted provider.
- Scoped active paid multimodal image and OCR work into `gbrain embed --stale` estimates, non-TTY exit-3 consent prompts, and preflight exit-1 `--max-usd` caps even on free local text providers, kept `--background --images` metered in the foreground, and added `--no-images` to skip the automatic image sweep.
- Replaced job-row counting in Postgres `embed-backfill` 24-hour spend enforcement with real-USD rolling charge-time accounting serialized under a per-source advisory transaction lock across submission and worker startup, preserving paid failure attempts, in-flight reservations, and interrupted unknown-cost holds distinctly while honoring disabled caps and `spend.posture=tokenmax`.
- Derived effective Anthropic prompt-cache TTL policy before `BudgetTracker.reserve()` and unified chat usage normalization and pricing across `BudgetTracker`, `ChatCallMeter`, `chat_usage_log`, and delegated spend for 5-minute and 1-hour cache writes, cache reads, long-prompt boundaries, `pricing.overrides`, and unknown usage.
- Propagated `pricing.overrides` through `createBudgetTracker`, `reindex`, `reindex-code` (including canonical `--max-usd` support in both direct and owner-delegated CLI paths), `embed`, `remediation`, and `facts/backstop`, and formatted positive sub-cent caps without rounding them to `$0.00`.
