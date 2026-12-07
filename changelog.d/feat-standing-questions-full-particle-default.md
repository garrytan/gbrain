<!-- behavior-change: standing_questions_full_particle_default_gst5627 -->
**Default full-mode standing-question refreshes to `particle:particle-1` when `PARTICLE_API_KEY` is configured.**

### Changed
- Full-mode standing-question refreshes (`mode: 'full'` across the `standing_questions` cycle phase, initial `questions_pin` answers, `gbrain questions refresh --full`, MCP `questions_refresh`, and automatic full recomputes after deletions, withdrawals, contradictions, or non-monotonic questions) now select `particle:particle-1` when unpinned and `PARTICLE_API_KEY` is set, matching Claude Opus 5.5 within noise at ~0.057x answer cost (gbrain-evals#724).
- Installs without `PARTICLE_API_KEY` fall back seamlessly to the existing deep tier default (Anthropic, OpenAI, or configured file pin) with no error or regression, and keyless brains keep their existing `no_model_key` receipt.
- Incremental standing-question refreshes (`mode: 'incremental'`) stay on the deep tier default, and explicit overrides (per-pin model, `models.standing_questions`, `models.auto_think`, `models.tier.deep`, `models.default`, `GBRAIN_MODEL`, and a servable `chat_model` pin in `~/.gbrain/config.json` when no Anthropic or OpenAI key is set) always take precedence.
- Updated `gbrain models` (`models.standing_questions` row) and pinned-question receipts (`buildReceipt`) to use the same mode-aware resolver so reporting, budget metering, and key availability checks stay in lockstep with runtime execution.
