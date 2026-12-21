**Keep paraphrased and non-lexical contradictory evidence when search tail trimming is enabled.**

### Fixed
- Guard `trimEvidenceTail` (`search.evidence_tail_trim`) against dropping lower-ranked conversation rows that carry zero-lexical-overlap contradictions, retractions, supersession links, strong semantic similarity, or diverging facts anchored to higher-ranked evidence.
- Preserve existing top-3 protection, non-conversation retention, score-threshold trimming, explicit `token_budget` / `budget_tokens` and `search.return_budget_*` caps, non-diverging echo filtering, and `injection_suspected` fail-closed behavior.
- Expose an optional `kept_by_semantic_guard` counter on `TailTrimMeta` when the non-lexical retention guard retains rows, keeping the serialized metadata shape unchanged when zero rows are guarded.
