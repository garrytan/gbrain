**Upgrade `@ai-sdk/openai` to 3.0.147 so GPT-6 models preserve `reasoningEffort`, and remove hard-coded old model IDs from eval and skill files.**

<!-- behavior-change: openai_sdk_gpt6_eval_defaults_gst4936 -->

### Fixed
- Upgrade `@ai-sdk/openai` from 3.0.58 to 3.0.147 (and `@ai-sdk/provider-utils` to 4.0.69) so GPT-6 models are recognized as reasoning models, preserve `reasoningEffort` on the Responses API, and emit `developer` system messages without unsupported `reasoningEffort` warnings.
- Wire GPT-6 thinking-off rows in `src/core/ai/thinking-off.ts` (`none` for exact undated `gpt-6-luna`, `gpt-6-sol`, and `gpt-6.1-terra`; `low` at the caller's requested output cap for other non-chat GPT-6 models including dated snapshots) and align synopsis budget reservations and sweep previews with `thinkingOffOutputCap`.
- Replace hard-coded 4.x and 5.2 model IDs in active eval runners, harnesses, and skills with `model-config.ts` defaults (`DEFAULT_ALIASES` and `TIER_DEFAULTS`), use low-effort adaptive thinking headroom for native Anthropic Opus 5.5 judges and classifiers, and regenerate the plugin trees and skills lockfile.
