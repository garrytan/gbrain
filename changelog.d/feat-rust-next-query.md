**Answer `gbrain query` and MCP `query` from the opt-in native Rust engine.**

### Added

- Set `"engine": "rust-next"` in `config.json` to answer `gbrain query` from a brain kept by the native Rust engine: keyword and vector search over the pages the caller may read, combined by rank, each result with its source, page, revision and bytes. PostgreSQL and PGLite stay GBrain's engines, and nothing changes for a brain that uses them.
- `gbrain query --as <member>` and `gbrain serve --stdio-member <member>` answer as that member. `gbrain serve --http` takes the member from the bearer token. A rule that changes, or a page that is purged, counts from the next question on, also in a running server.
- Every answer says which searches ran, what may be missing and why, and which engine and commit gave it. A question the engine can't answer is an error; no other engine answers in its place.
- Add the `gbrain-query` crate and its program `gbrain-engine`, which creates, loads, serves and stops a brain. Every command other than `query` and `serve` refuses a `rust-next` brain with `engine_capability_missing`.
- A question for a list says whether the reply is the whole list. `complete` is true only if a set that was checked to its end is all there; otherwise the answer says what cut it (the limit, the token budget, a shortened passage) or that a ranked search can't prove it. Paging reaches every match.

<!-- public-surface: no-behavior-change: `gbrain serve` starts the rust-next engine's server only when config.json names that opt-in engine; every other brain starts as before -->
