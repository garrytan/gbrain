**`gbrain recall` works while `gbrain serve` holds a local brain, and no gbrain message tells you to kill a healthy server.**

### Fixed
- **Recall answers beside a running server.** Every form of `gbrain recall` (an entity, `--question`, `--query`, `--grep`, `--since`, `--today`, `--since-last-run`, `--watch` and the rest) used to fail with `pglite_busy` while a server held a PGLite brain. It now reads through that server and prints the same facts, notes and exit code as with no server running, private facts included. `--question` and `--query` still refuse when a provider key or search setting differs between the two environments, and name it (#13254).
- **A busy brain no longer suggests `kill <pid>`.** A command that needs the database to itself now says that the server is healthy, points to the server's own MCP tool where one exists, and asks when the server can be closed. The fix carries `next: ask_user` and no command for that step (#13254).

<!-- behavior-change: recall_beside_live_serve_13254 -->
