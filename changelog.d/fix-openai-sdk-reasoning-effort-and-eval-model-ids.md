**Upgrade `@ai-sdk/openai` to 3.0.147 so GPT-6 models preserve `reasoningEffort`, and remove hard-coded old model IDs from eval and skill files.**

<!-- behavior-change: openai_sdk_gpt6_eval_defaults_gst4936 -->

### Fixed
- Upgrade `@ai-sdk/openai` from 3.0.58 to 3.0.147 (and `@ai-sdk/provider-utils` to 4.0.69) so GPT-6 models are recognized as reasoning models, preserve `reasoningEffort` on the Responses API, and emit `developer` system messages without unsupported warnings.
- Wire GPT-6 thinking-off rows in `src/core/ai/thinking-off.ts` (`none` for `gpt-6-luna`, `gpt-6-sol`, and `gpt-6.1-terra`; `low` for `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6-astra`, and `gpt-6.2-astra`).
- Replace hard-coded 4.x and 5.2 model IDs in eval runners, harnesses, and active skills with `model-config.ts` defaults (`DEFAULT_ALIASES` and `TIER_DEFAULTS`) and current 5.5/6.2 examples, then regenerate the plugin trees and skills lockfile.
