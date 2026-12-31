**`gbrain doctor` says when Claude Code sessions run without GBrain's help, and names the command that brings it back.**

### Fixed
- Hooks that find no running `gbrain serve` stay silent, and doctor called them "healthy" however long that went on. `bootstrap_hooks_heartbeat` now warns in one line when three or more hooks in a row found no serve in the last 14 days, says since when, and gives the way out. If a serve is running but for another database address than the one in `config.json`, it says that instead.
- The start hook now notes in the hook log when no serve was found (`no_serve`).
- Claude Code can end up with gbrain's prompt hook and no start hook, for example after `gbrain setup claude-code --instructions-only`. Its sessions then never get GBrain's first help. `harness_wiring` now warns and names the command that adds it.
- `gbrain bootstrap harness --harness claude-code` refused to add its hooks when that prompt hook was already there. It now adds them beside it; the rule still reaches each prompt once.
