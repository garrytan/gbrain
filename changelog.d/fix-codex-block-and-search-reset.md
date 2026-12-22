---
important: data-loss
---
**gbrain no longer deletes your own settings in two commands: `bootstrap harness` for Codex, and `search modes --reset`.**

### Fixed
- Running `gbrain bootstrap harness` again, or with `--remove`, keeps the MCP servers, trusted folders and hook trust that Codex wrote inside gbrain's part of `config.toml`. If they cannot be separated from gbrain's own settings, the command stops and changes nothing there. (#13410)
- `gbrain search modes --reset` clears only the overrides of the search mode and prints their old values. Source boosts, intent patterns, budgets, timeouts and other search settings stay, and `gbrain doctor` no longer counts them as overrides. (#13404)

Contributed by @DaCal90
