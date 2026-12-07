**Use live-calibrated per-model cosine floors with no upper cap by default for System One contradiction sweeps.**

<!-- behavior-change: s9_conflict_cosine_band_defaults_gst5434 -->

### Changed
- System One contradiction sweeps (`decide` slot `conflict`) now default to unbounded lower floors of 0.70 for `voyage:voyage-4@1024` and 0.65 for `openai:text-embedding-3-large@1536` (including bare legacy labels and Azure or OpenRouter aliases), lifting recall on subtle contradictions while keeping high-similarity explicit negations eligible.
- Explicit `decide.slots.conflict.cosine_bands` overrides take precedence over calibrated defaults, uncalibrated models and other vector widths keep the 0.80 unbounded fallback, and post-`forget` `similar-active.ts` plus `review-lane.ts` remain at 0.80.
