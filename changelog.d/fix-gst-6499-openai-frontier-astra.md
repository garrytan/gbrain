**Select GPT-6.3 Astra for OpenAI cross-modal judge substitutions and register its canonical pricing.**

### Changed
- Use `openai:gpt-6.3-astra` (`CROSS_MODAL_OPENAI_FRONTIER_MODEL`) instead of `openai:gpt-6.2-sol` when cross-modal evaluation substitutes OpenAI for an unkeyed default judge slot, while keeping `DEFAULT_SLOTS`, explicit pins, configured chat fallbacks, and regular OpenAI tier defaults unchanged.
- Add `gpt-6.3-astra` to the OpenAI recipe chat model list and record canonical short-context pricing of $8.00 input, $40.00 output, and $0.40 cached input per 1M tokens in `CANONICAL_PRICING`, bumping `CANONICAL_PRICING_VERSION` to `2026-12-11.v1`.
