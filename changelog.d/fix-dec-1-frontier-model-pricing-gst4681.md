**Budget meters, pinned-question refreshes, and model recipes now price and support Gemini 4, Gemini 3.8 Flash, Claude Fable 5.2, GPT-6.1 Terra, DeepSeek V4.1 Flash, Grok 4.7, and Muse Spark 1.3 using verified vendor rates.**

### Fixed

- Added official vendor pricing and recipe entries for Gemini 4 (Neon, Carbon, Argon, and Hydrogen), Gemini 3.8 Flash, Claude Fable 5.2, GPT-6.1 Terra, DeepSeek V4.1 Flash, Grok 4.7, and Muse Spark 1.3, and refreshed cached-input rates so `google:gemini-4-neon` and other current frontier models meter accurately without `BUDGET_METER_NO_PRICING` warnings.
- Resolved bare direct-provider model names (such as `gemini-4-neon`) during pricing lookup while keeping router and proxy prefixes isolated and blocking prototype-key lookups.
- Added Gemini 4 and Gemini 3.8 Flash thinking-floor and default-thinking headroom support in the gateway and skill-resolver HTTP client, kept `gpt-6.1-terra` metered-only in OpenAI tier discovery so existing defaults stay unchanged, and added Claude Fable 5.2 to brainstorm judge output caps.
