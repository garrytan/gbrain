**Search on the opt-in Rust engine can use a reranker, with the settings and providers you know from Postgres.**

### Added
- On a brain with `"engine": "rust-next"`, a reranker sorts the first results of `query`, `search` and `recall`. It is on where it is on in Postgres: in the modes `balanced` and `tokenmax`, once its key is there (`VOYAGE_API_KEY` for the usual one). It sends the question and the first passages to that provider, which costs a little for each search. `gbrain config set search.reranker.enabled false` turns it off. If the provider is down or slow, you get the answer in its old order.
- `gbrain config get`, `set` and `unset` work there for the search mode, the reranker and contextual retrieval. A value that means nothing is refused.
- `gbrain engine copy` names the search settings of the Postgres brain, as commands to run on the copy.

### Changed
- On the Rust engine, a passage is embedded with its page's title before it, as on Postgres. Embeddings that are there stay as they are.

### Fixed
- On every engine, a reranker that names a passage which isn't there (a fraction as its number) can't fail a search any more.

<!-- public-surface: no-behavior-change: the opt-in Rust engine only; other brains keep their settings and answers -->
