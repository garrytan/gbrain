**Keep paraphrased and non-lexical contradictory evidence when search tail trimming is enabled.**

### Fixed
- Guard `trimEvidenceTail` (`search.evidence_tail_trim`) against dropping lower-ranked conversation rows that carry zero-lexical-overlap contradictions, retractions, transitive supersession links, calibrated semantic similarity, or diverging facts anchored to higher-ranked evidence.
- Preserve existing top-3 protection, non-conversation retention, score-threshold trimming, explicit `token_budget` / `budget_tokens` and `search.return_budget_*` caps, same-day exact verbatim echo filtering, and fail-closed non-rescue for `injection_suspected` and `instruction_like` flagged rows.
- Expose an optional `kept_by_semantic_guard` counter on `TailTrimMeta` when the non-lexical retention guard retains rows, keeping the serialized metadata shape unchanged when zero rows are guarded.
