---
important: security
---
**Atom extraction no longer sends conversations to a model that an exclusion should have kept out, and the built-in exclusions stay on when you have your own list.**

<!-- behavior-change: conversation_exclusions_13603 -->

### Fixed

- `extract_atoms` now skips transcript files, meeting transcripts and imported conversation pages that match an exclusion. Before, it sent them to the configured model even when they contained `medical` or `therapy`, which are excluded by default. This covers the scheduled cycle, runs by hand, the atom drain, the batch route and an explicit retry. The exclusions are read again right before each call. (#13603)
- **A meeting with a medical company no longer gives automatic atoms by default.** The exclusions cover every kind of conversation: transcript files, imported transcripts, and meeting, Slack, email and iMessage pages. Notes with the same words are still used. The run's output and `gbrain doctor` show how many pages were left out, by type, and the command that turns a built-in word off. (#13603)
- An excluded word now also counts in a file name, a folder, a page's slug or its title, for synthesis and for atoms. (#13603)
- Synthesis no longer shows the model excluded conversation pages from the rest of the brain, neither in the prompt nor through its read tools. Synthesis work that was queued before the exclusions changed is refused instead of sent. (#13603)
- Your own `dream.synthesize.exclude_patterns` now adds to `medical` and `therapy`. Before, it replaced them, so `gbrain dream` could send conversations with those words. Existing lists get this without any action. To turn a built-in word off, name it in `dream.synthesize.disabled_default_exclusions`; anything else in that setting stops the step. (#13603)
- If the exclusions can't be read, aren't a list, or hold an invalid pattern, synthesis and atom extraction send nothing and say how to correct the setting. Before, a list that couldn't be parsed was ignored, and an invalid pattern was skipped with only a warning. Plain words separated by commas now count as a list. (#13603)
- If `cycle.extract_atoms.budget_usd` can't be read or isn't an amount, atom extraction sends nothing. Before, it went on with the default budget of $0.30, even if the setting was `0`. (#13603)

These steps don't use the exclusions yet and can still send conversation text: facts from saved sessions, compacted sessions and pages, `propose_takes`, `grade_takes`, `calibration_profile`, the Life Chronicle, `synthesize_concepts`, `patterns`, `edge_contradictions`, email open loops, standing questions, fence and content repair, embeddings, search reranking, TypeSafe checks, the steps that are off by default (`conversation_facts_backfill`, `enrich_thin`, `synthesize_people`, `drift`, the parser fallback, the takes bootstrap, `GBRAIN_F6` and chunk summaries in `tokenmax` mode), and commands or tools you run yourself, such as `gbrain think`.

Contributed by @DaCal90.
