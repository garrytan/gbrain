**Answer `gbrain query` and MCP `query` from the opt-in native Rust engine.**

### Added

- Set `"engine": "rust-next"` in `config.json` to answer `gbrain query` from a brain kept by the native Rust engine: keyword and vector search over the pages the caller may read, combined by how well each page fits. A passage is found by its own words and those of its page's title, and counts for more the more of the question's words it has. Each result comes with its source, page, revision and bytes. PostgreSQL and PGLite stay GBrain's engines, and nothing changes for a brain that uses them.
- Ask as a member with `--as`, `serve --stdio-member`, or over HTTP with a token that `http_tokens` in `config.json` gives a member. A member who is disabled reads nothing from then on, also in a session that is open.
- A member reads the sources the owner has given him, except pages and facts marked `private`: those are only for whoever their source belongs to. The owner alone switches the engine on, in `config.json` on the brain's machine.
- A source that is taken away, or a page that is made private or purged, counts at once, also in a running server and for a question that is being answered.
- A purge names the pages that were made from the purged one and are deleted with it. They can be purged by name too.
- Every answer says which searches ran, what may be missing and why, and which engine and commit gave it. A question the engine can't answer is an error; no other engine answers in its place.
- Add the `gbrain-query` crate and its program `gbrain-engine`, which creates, loads, serves and stops a brain. `gbrain-engine waiting` counts what the indexes still lack, and `gbrain-engine finish` puts it in or names the pages it can't. A page marked `embed_skip` is found by its words and isn't counted as missing an embedding. Every command other than `query` and `serve` refuses a `rust-next` brain with `engine_capability_missing`.
- Paging reaches every match, up to 1,100.

<!-- public-surface: no-behavior-change: `gbrain serve` starts the rust-next engine's server only when config.json names that opt-in engine; every other brain starts as before -->
