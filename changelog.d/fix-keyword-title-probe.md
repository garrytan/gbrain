**Keyword search on a local PGLite brain is as fast as it was before v0.60.867.0, and a sync running at the same time no longer waits as long.**

### Fixed
- Since v0.60.867.0, every `search` with `match: "keyword"` also looked for pages whose title starts with the words, and that nearly doubled its time on a PGLite brain with 10,000 pages (from about 90 to about 150 ms). GBrain now does that only when such a title exists, and after a big import it merges the new index entries that every lookup had to read one by one. Results stay the same. This changes PGLite brains only; Postgres brains didn't get slower (#7338).
