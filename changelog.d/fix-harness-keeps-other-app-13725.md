**Connecting a second agent app with `gbrain bootstrap harness --harness <app>` leaves the first one connected.**

### Fixed

- `gbrain bootstrap harness --harness codex` used to disconnect Claude Code when that was already connected, and the other way round: its MCP entry, hooks and token were removed. A run for one app now changes only that app; this covers Claude Code, Codex and opencode (#13725).
- `gbrain bootstrap harness` (all apps) and `--remove` work as before. If a run already disconnected an app, connect it again with `gbrain bootstrap harness --harness <app>`.
- After the update, look at the limits of an app you connect again: `gbrain auth rescope --id <id>` shows them. When the install record has no entry for that app, the run prints what its new token may do and the command that narrows it.

Reported by @DaCal90, with a suggested fix.

<!-- behavior-change: harness_run_keeps_other_apps -->
