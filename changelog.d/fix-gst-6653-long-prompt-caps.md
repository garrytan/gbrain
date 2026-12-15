**Long prompts on priced models now apply long-context tiers in daily repair and evaluation cap checks.**

### Fixed
- Daily spend ledgers, LongMemEval judging, takes-quality evaluation, and cross-modal evaluation batches now apply existing long-prompt pricing tiers for priced models before dispatch, during measured correction admission, and when settling known or partial usage.
- Oversized prompts on priced models that exceed the configured cap are refused before dispatch, while short prompts, cache-read pricing, daily model aliases, and explicit per-model price overrides preserve their existing pricing semantics.
