**GBrain keeps your X posts and mentions, and your agent can search X live.**

### Added
- `gbrain sources add x --kind x --account <name>` reads an account's own posts and its mentions with your app's key, one private page a day each, with the public numbers. Edits, deletions, long gaps and history are handled; `--start` reads further back. What you write on such a page stays, also when the posts on it are deleted. Thanks to @DaCal90, who tried it out before it landed and found ten faults. Works with PGLite and Postgres; the Rust engine gets it in its own change.
- `x_search` (`gbrain x-search`) searches public posts at X live and saves nothing, on all three engines. Agents see it once a key is saved, unless their connection may only read.
- GBrain counts what X charges for, and `--limit-usd` sets a limit a month: searching stops first, then collecting. See [docs/guides/x.md](docs/guides/x.md).

<!-- public-surface: no-behavior-change: one new tool, offered only once a key for X is saved; nothing that exists changes -->
