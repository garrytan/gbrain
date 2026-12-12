**Long prompts now stay inside existing spend caps across daily repair jobs and evaluation runs.**

### Fixed
- Daily spend tracking, LongMemEval judging, takes-quality runs, and cross-modal evaluation batches now apply existing long-prompt pricing tiers before sending requests and when settling each call, including retries and correction rounds.
- Oversized prompts that would exceed the configured dollar cap are rejected before any model call is sent, while short prompts, cache-read pricing, and explicit per-model price overrides keep their existing behavior.
