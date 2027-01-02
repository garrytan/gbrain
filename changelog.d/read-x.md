**GBrain keeps your X posts and mentions, and your agent can search X live.**

### Added
- `gbrain sources add x --kind x --account <name>` reads an account's own posts and its mentions with your app's key, one private page a day each, with the public numbers. Edits, deletions, long gaps and history are handled; `--start` reads further back. What you write on such a page stays, also when the posts on it are deleted. Thanks to @DaCal90, who tried it out before it landed and reported nineteen faults.
- `x_search` (`gbrain x-search`) searches public posts at X live and saves nothing. Agents see it once a key is saved, unless their connection may only read.
- GBrain counts what X charges for, and `--limit-usd` sets a limit a month: searching stops first, then collecting. The first sync says beforehand what it will read. See [docs/guides/x.md](docs/guides/x.md).
- `gbrain sources status` says of every source such as X or Slack as yourself what its last run did, why it ended early, and what is missing.
- All of this needs a brain on PGLite or Postgres for now. The Rust engine gets it in a later version; until then its commands say so, and `gbrain doctor` names each source of a moved brain that gets nothing new, Slack included.

<!-- public-surface: no-behavior-change: one new tool, offered only once a key for X is saved; nothing that exists changes -->
