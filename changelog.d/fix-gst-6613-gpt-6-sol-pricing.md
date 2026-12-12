**Explicitly pinned GPT-6 Sol calls now enforce spend caps and record usage costs without changing automatic model selection.**

### Fixed
- Added canonical OpenAI standard pricing for `openai:gpt-6-sol` at $2.00 input, $10.00 output, and $0.20 cached input per 1M tokens up to 272,000 input tokens, and $4.00 input, $15.00 output, and $0.40 cached input above 272,000 input tokens, so explicitly pinned calls no longer fail closed with `no_pricing` under user cost caps and budget meters and usage ledgers price them accurately (reported by @Masashi-Ono0611 in #11470).
- Marked `gpt-6-sol` as metered-only in OpenAI model discovery so automatic tier defaults and static fallbacks remain unchanged across full and sparse OpenAI account catalogs.
- Omitted cache-write rates for `openai:gpt-6-sol` because OpenAI publishes distinct 30-minute and 12-hour write retention tiers, keeping usage-ledger events with measured cache writes fail-closed as unknown.
