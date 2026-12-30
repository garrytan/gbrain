**Your agent can read who links to a busy page, and what changed since it last looked, in Claude Code and Codex.**

### Fixed
- `get_backlinks`, `get_links`, `traverse_graph` and `delta` answer in parts that Claude Code and Codex show, on PGLite and Postgres as on the Rust engine. For a company that 600 notes link to, `get_backlinks` came back as 149,000 bytes and a walk as 223,000, so the agent got a file path or a text with its middle cut out. The link reads and `delta` go on with their cursor, and together the parts are the whole list; a walk shows its nearest links first, says how many there are and names the call that narrows it (#13137).

Contributed by @DaCal90.

<!-- behavior-change: link_reads_and_delta_fit_agent_client -->
