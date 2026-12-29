---
bump: patch
---

**Recency ranking no longer breaks when a page is dated in the future.**

### Fixed

- The Brain Pulse (`get_recent_salience`), in its default flat ranking and in the per-prefix recency mode (`recency_bias: "on"`), now clamps a page's age to zero before the recency decay. A page with an `effective_date` in the future (a planned meeting, a post-dated note) no longer crashes the query with a division by zero at exactly one halflife out, inflates its recency and outranks every real recent note just short of it, or is penalised with a negative score beyond it. A future page gets the maximum boost, matching the Rust engine. Contributed by @Barack-zero-to-one.

<!-- behavior-change: recency_decay_clamp_future_dates -->
