**Budget-capped calls can use OpenAI's GPT-6.3 Astra (`gpt-6.3-astra`).**

### Fixed
- Added `openai:gpt-6.3-astra` to the canonical pricing table at OpenAI's published standard rates ($8 input, $0.40 cached input, $40 output per 1M tokens; $16 input and $60 output when the prompt is above 272K tokens). Before, a capped call naming it failed with `no_pricing`. `CANONICAL_PRICING_VERSION` moves to `2026-12-12.v1`.
