---
important: regression
---
<!-- behavior-change: hermes_turn_hook_service_path_13160 -->
**The per-turn hook `gbrain setup hermes` writes works again when Hermes runs as a gateway service, and `gbrain doctor` runs it before calling it wired (#13160).**

### Fixed
- Since v0.60.877.0, `gbrain setup hermes` wrote a hook that looks for `bun` on Hermes's PATH. The service `hermes gateway install` creates has no `~/.bun/bin` on its PATH, so every turn failed with exit 127 and the model got neither the brain-first rule nor the active task. The rule now needs only `/bin/sh`, so it reaches every turn whatever is on that PATH. (#13160, reported with a reproduction by @DaCal90)
- `gbrain doctor` and `gbrain setup hermes` now run gbrain's own Hermes hook once with the gateway service's PATH. A hook that cannot start is reported as `hook_failed`, one written by v0.60.877.0 to v0.60.881.0 that still runs as `outdated`, and one that can no longer add the active task as `rule_only`. All three used to read `wired`.

### Changed
- On Hermes, the active task is now added to turns you type in Hermes's own terminal, on a brain that serves one person, while the gbrain server Hermes started is running. Turns from Telegram, Slack and other chat apps get the brain-first rule alone, because Hermes does not tell a hook who is in the chat. The brain is the one Hermes's own MCP entry names. ([when the task is added](docs/mcp/HERMES.md))

If you ran `gbrain setup hermes` on v0.60.877.0 or later, run `gbrain setup hermes --instructions-only` once after upgrading.
