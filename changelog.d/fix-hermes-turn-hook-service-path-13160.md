---
important: regression
---
<!-- behavior-change: hermes_turn_hook_service_path_13160 -->
**The per-turn hook `gbrain setup hermes` writes works again when Hermes runs without `bun` on its PATH, as its gateway service does, and `gbrain doctor` runs the hook before calling it wired (#13160).**

**To repair an existing install, run `gbrain setup hermes --instructions-only` once after upgrading. Upgrading alone does not change a Hermes hook that is already installed.** If you gave `--name` or `--surface` at setup, add them; `gbrain doctor` prints the exact command. If you pasted the hook into your own `hooks:` section, setup prints a new entry; put it in place of the old one.

### Fixed
- Since v0.60.877.0, `gbrain setup hermes` wrote a hook that looks for `bun` on Hermes's PATH. The service `hermes gateway install` creates has no `~/.bun/bin` there, so every turn failed with exit 127 and the model did not get the brain-first rule. The hook is a plain `/bin/echo` of the rule again, so it works whatever is on that PATH. (#13160, reported with a reproduction by @DaCal90)
- `gbrain doctor` and `gbrain setup hermes` now run gbrain's own Hermes hook once with the gateway service's PATH. A hook that cannot start is reported as `hook_failed`, and one written by v0.60.877.0 to v0.60.882.0 that still runs as `outdated`. Both used to read `wired`.

### Changed
- The Hermes hook no longer adds the active task. If `bun` was on Hermes's PATH, for example when you started Hermes from a terminal, the hook used to put your active task next to each turn; that stops when you run setup again, until a later release brings it back. ([Hermes setup](docs/mcp/HERMES.md))

### Known limits
- Upgrading doesn't change a hook that is already installed: run `gbrain setup hermes --instructions-only` once in every Hermes home. `gbrain doctor` can't see a Hermes home that was copied by hand or set up with another `GBRAIN_HOME`, so it gives no warning about an old hook there.
