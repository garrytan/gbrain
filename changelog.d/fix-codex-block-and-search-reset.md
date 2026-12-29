---
important: data-loss
---
**gbrain no longer deletes your own settings in two commands: `bootstrap harness` for Codex, and `search modes --reset`.**

### Fixed
- Running `gbrain bootstrap harness` again, or with `--remove`, keeps the MCP servers, trusted folders and hook trust that Codex wrote inside gbrain's part of `config.toml`. If they cannot be separated from gbrain's own settings, the command stops and changes nothing there. (#13410)
- It also keeps what you added to gbrain's own server there, such as `startup_timeout_sec`, `enabled` or `env`. If you added an HTTP header, it stops and names it. (#13410)
- Switching that server to a headers helper under a new name no longer leaves the old token in `config.toml.bak`. (#13410)
- Setting Codex up again with another `--name` keeps the new server. Before, the cleanup of the old name deleted the connection it had just made. (#13410)
- `gbrain search modes --reset` clears only the overrides of the search mode and prints their old values before it clears them. Source boosts, intent patterns, budgets, timeouts and other search settings stay, and `gbrain doctor` no longer counts them as overrides. (#13404)

Contributed by @DaCal90
