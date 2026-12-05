**claude-cli calls that land while Claude Code is updating itself are retried after a short pause instead of failing (#10892).**

### Fixed
- claude-cli provider: Claude Code installed through npm rewrites its binary in place while it updates itself, so a spawn in that window failed with `Executable not found in $PATH: "claude"` (ENOENT) or `ENOEXEC`, and the item failed until a later pass. These spawn failures are now retried after pauses of 1, 2, 5 and 10 seconds, because the process never started. A missing install still fails within about 18 seconds, an abort or chat timeout ends the wait at once, and a `claude` that started and then failed is not retried. Bun throws ENOEXEC from `spawn` itself instead of emitting `error`, and that path now carries the same `claude-cli spawn failed:` message.
- Reported by @davidfragnoli-lang.

<!-- behavior-change: claude_cli_spawn_retry_10892 -->
