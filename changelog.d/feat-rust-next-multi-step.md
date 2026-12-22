**The opt-in Rust engine now answers questions that take several steps, shows the evidence for each step, and says when it can't support an answer.** PostgreSQL and PGLite stay GBrain's engines.

### Added

- Add `gbrain-steps` under `rust-next/stage1-integrated/`. A question like "Which founder did I meet in Lisbon last year working on something like the battery company we just funded?" is taken apart into links, names, times and likeness. Each step cites the sentence it rests on. If a part has no support in what the caller may read, the answer says which part.
- Names are matched exactly, through titles, slugs and aliases. A name that fits two pages is reported as unclear.
- Notes that call a meeting off, or that are from another year, are listed under `nearly` with the reason they don't count.
- A question that asks for a list gets `complete` and `list`: whether every readable item is in the answer, and why not. Only a set that was gone through to its end counts, such as every page of a type in March 2025. `finished` says whether the search itself ran to its end.
- Following how a belief changed over time isn't finished: the engine doesn't yet read the statements that a brain keeps, so such a question gets the notes that search finds.
- `search_stages` in `config.json`, or `GBRAIN_SEARCH_STAGES`, chooses which of `links`, `names`, `time` and `beliefs` may run.
- `search_rerank`, or `GBRAIN_SEARCH_RERANK`, lets a reranker on the same machine read the first 25 results again. It is off unless set, and the order stays as it was if it fails or is too slow.
- Pages the caller can't read change nothing in the answer: not its results, scores, trace, counts or reasons.
