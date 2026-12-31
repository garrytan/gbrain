**A plugin install in Claude Code or Codex gives GBrain's first help from the first session on.**

### Added
- The gbrain plugin and its `gbrain-coding` and `gbrain-daily` variants now bring the start hook that `gbrain setup` writes, not only the per-turn hook. A new session starts with what GBrain has ready: core memory, what you worked on last and what needs you. Claude Code runs it right away. Codex runs it once you trust it in `/hooks`.
- The start hook waits up to 4 seconds for the `gbrain serve` the plugin starts beside it, so the very first session gets it too. Codex starts the server that early only with `mcp_lazy_stdio_startup = false` under `[features]` in its `config.toml`; without that line the hook doesn't wait, and a session gets GBrain's part only when a `gbrain serve` is already running. Without a brain it is done at once.
- When a session's folder uses another source than the one the running gbrain serves, the start text now says so and names `GBRAIN_SOURCE`, instead of saying that GBrain did not answer.
- Where `gbrain setup`, `gbrain bootstrap` or a workspace already wires a start hook, the plugin's stays silent, so each session gets the help once. That now also holds, for both hooks, after Claude Code rewrote its settings file without gbrain's marker, and for hooks an administrator put in Claude Code's managed settings. `--no-hooks` and `GBRAIN_HOOKS=0` turn it off as before.
- `gbrain doctor` warns with `start_hook_missing` only for a plugin installed before this change, and names the update commands.

### Tests
- Three tests no longer fail by chance on a slow machine: the 10,000-page delete is judged against work on the same machine instead of 5 seconds, the killed repair reads a file once instead of twice, and the pooled Postgres test keeps the engine's 15-second readiness answer from running out in the middle.

<!-- behavior-change: plugin_start_hook -->
