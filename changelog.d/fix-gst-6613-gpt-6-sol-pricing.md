**Explicitly pinned GPT-6 Sol calls now enforce spend caps and record usage costs across every budget gate without changing automatic model selection.**

### Fixed
- Added canonical OpenAI standard pricing for `openai:gpt-6-sol` at $2.00 input, $10.00 output, and $0.20 cached input per 1M tokens up to 272,000 input tokens, and $4.00 input, $15.00 output, and $0.40 cached input above 272,000 input tokens, so explicitly pinned calls no longer fail closed with `no_pricing` under user cost caps and budget meters and usage ledgers price them accurately (reported by @Masashi-Ono0611 in #11470).
- Marked `gpt-6-sol` as metered-only in OpenAI model discovery so automatic tier defaults and static fallbacks remain unchanged across full and sparse OpenAI account catalogs.
- Applied per-request long-prompt tier selection in the daily spend ledger, takes-quality evaluation pricing and rendered prompt and correction pre-flight checks, and shared LLM judge cost tracking so prompts over 272,000 tokens cannot bypass user caps at short-tier rates.
- Stopped falling back to ordinary input rates when a paid model has unpriced measured cache writes, keeping unknown retention unknown in actual spend and failing closed on capped write reservations and unexpected measured writes without penalizing ordinary zero-write calls.
