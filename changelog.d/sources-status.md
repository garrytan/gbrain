**You can see which of your sources sync, and what is wrong with one that doesn't.**

### Added
- `GET /admin/api/sources` says for every source what it is (Google, Slack, X, a Git repository, a folder), which account it reads, whether its sync works, when it last went well, and in plain words what went wrong since and what helps. Where GBrain also reads an account's history, `older_items` says whether it is still loading. It needs the owner's admin sign-in and works on PGLite, Postgres and the Rust engine.

### Changed
- The owner's pages open faster on a busy server. `GET /admin/api/sources` no longer counts the pages of every source, and `GET /admin/api/v1/connections` reads the brain's settings and sources once instead of once for each provider. On a made-up brain with 835,000 pages in 13 sources and a database 20 ms away, the first went from 358 to 60 ms and the second from 321 to 28 ms.

### Fixed
- The start of a session and reading resources no longer count as requests of a key. Since 0.60.899.0 they stood in the owner's dashboard, its error rate and the totals of each key; they stay in the request log. Reported by @DaCal90.
