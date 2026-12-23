**Keyword search on a local PGLite brain is faster again, and a sync running at the same time no longer waits as long.**

### Fixed
- Since v0.60.867.0, every `search` with `match: "keyword"` also looked for pages whose title starts with the words, and that nearly doubled its time on a PGLite brain with 10,000 pages. GBrain now does that only when such a title exists. Results stay the same. Postgres brains were not affected in the same way and are unchanged (#7338).
