---
important: security
---
**Atom extraction no longer sends conversations to a model that an exclusion should have kept out, and the built-in exclusions stay on when you have your own list.**

<!-- behavior-change: conversation_exclusions_13603 -->

### Fixed

- `extract_atoms` now skips transcript files, meeting transcripts and imported conversation pages that match an exclusion. Before, it sent them to the configured model even when they contained `medical` or `therapy`, which are excluded by default. This covers the scheduled cycle, runs by hand, the atom drain, the batch route and an explicit retry. (#13603)
- Your own `dream.synthesize.exclude_patterns` now adds to `medical` and `therapy`. Before, it replaced them, so `gbrain dream` could send conversations with those words. Existing lists get this without any action. To turn a built-in word off, name it in `dream.synthesize.disabled_default_exclusions`. (#13603)
- If the exclusions can't be read, aren't a list, or hold an invalid pattern, synthesis and atom extraction send nothing and say how to correct the setting. Before, a list that couldn't be parsed was ignored, and an invalid pattern was skipped with only a warning. Plain words separated by commas now count as a list. (#13603)
- If `cycle.extract_atoms.budget_usd` can't be read or isn't an amount, atom extraction sends nothing. Before, it went on with the default budget of $0.30, even if the setting was `0`. (#13603)

Contributed by @DaCal90.
