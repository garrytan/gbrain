**Add a `provider_thinking` config map so a proxy-backed model that reasons by default (e.g. a reasoning model served via `litellm:`) gets the full output cap instead of truncating.**

### Added
- `provider_thinking`: a config map keyed by recipe id or `recipe:modelId` (the same selector grammar as `provider_chat_options`). Setting an entry to `true` marks that model as thinking-by-default, so the gateway gives it `THINKING_MODEL_MAX_OUTPUT_TOKENS` instead of the conservative 4096 default; the override wins over the recipe's `thinking_by_default`. This fixes empty, `LLM_OUTPUT_TRUNCATED` answers from `think`/`dream` when the chat model is a reasoning model behind an openai-compatible proxy whose model ids a recipe cannot enumerate — previously only reachable by editing recipe source.
