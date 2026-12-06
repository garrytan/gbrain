**Retry transient claude-cli spawn failures during Claude Code npm self-updates instead of failing the call immediately.**

### Fixed
- Retry `claude-cli` provider spawns that fail before process start with `ENOENT` or `ENOEXEC` while Claude Code reinstalls itself over npm, pausing 1, 2, 5, and 10 seconds before surfacing `ClaudeCliSpawnError` (partially addresses #10892, supersedes #11094).
- Catch synchronous `ENOEXEC` throws from Bun's `spawn` alongside asynchronous child `error` events, abort pauses immediately when the caller's `AbortSignal` fires, and leave non-transient errors (`EACCES`, auth errors, and non-zero exits) unretried.
- Reported by @davidfragnoli-lang and contributed by @SaneSanders.
