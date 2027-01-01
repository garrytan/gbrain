**You can see which of your sources sync, and what is wrong with one that doesn't.**

### Added
- `GET /admin/api/sources` says for every source what it is (Google, Slack, a Git repository, a folder), which account it reads, whether its sync works, when it last went well, and in plain words what went wrong since and what helps. It needs the owner's admin sign-in and works on PGLite, Postgres and the Rust engine.
