**Atom extraction now follows your own list of conversations to keep away from a model.**

<!-- behavior-change: conversation_exclusions_13603 -->

### Fixed

- `extract_atoms` now skips conversations that match your `dream.synthesize.exclude_patterns`. Before, it ignored the list and sent them to the configured model. This covers the scheduled cycle, runs by hand, the atom drain, the batch route and an explicit retry, and every kind of conversation: transcript files, imported transcripts, and meeting, Slack, email and iMessage pages. Notes with the same words are still used. The list is read again right before each call. (#13603)
- A word on your list now also counts in a file name, a folder, a page's slug or its title, for synthesis and for atoms. (#13603)
- Synthesis no longer shows the model conversation pages your list excludes from the rest of the brain, neither in the prompt nor through its read tools. Synthesis work that was queued before the list changed is refused instead of sent. (#13603)
- If the list can't be read, isn't a list, or holds an invalid pattern, synthesis and atom extraction send nothing and say how to correct the setting. Before, a list that couldn't be parsed was ignored, and an invalid pattern was skipped with only a warning. Plain words separated by commas now count as a list. (#13603)
- If `cycle.extract_atoms.budget_usd` can't be read or isn't an amount, atom extraction sends nothing. Before, it went on with the default budget of $0.30, even if the setting was `0`. (#13603)
- The run's output and `gbrain doctor` show how many pages your list left out, by type. (#13603)

Nothing changes if you have no list: atoms come from every conversation, and synthesis skips the same two words, `medical` and `therapy`, as before. These steps don't use the list yet and can still send conversation text: facts from saved sessions, compacted sessions and pages, `propose_takes`, `grade_takes`, `calibration_profile`, the Life Chronicle, `synthesize_concepts`, `patterns`, `edge_contradictions`, email open loops, standing questions, fence and content repair, embeddings, search reranking, TypeSafe checks, the steps that are off by default (`conversation_facts_backfill`, `enrich_thin`, `synthesize_people`, `drift`, the parser fallback, the takes bootstrap, `GBRAIN_F6` and chunk summaries in `tokenmax` mode), and commands or tools you run yourself, such as `gbrain think`.

Contributed by @DaCal90.
