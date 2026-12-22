---
important: regression
---
<!-- behavior-change: hermes_turn_hook_service_path_13160 -->
**The per-turn hook `gbrain setup hermes` writes works again when Hermes runs as a gateway service, and `gbrain doctor` runs it before calling it wired (#13160).**

### Fixed
- Since v0.60.877.0, `gbrain setup hermes` wrote a hook that looks for `bun` on Hermes's PATH. The service `hermes gateway install` creates has no `~/.bun/bin` on its PATH, so every turn failed with exit 127 and the model got neither the brain-first rule nor the active task. The hook now names `bun` by its absolute path, after setup has seen it start with that service's PATH, and still adds the rule when that `bun` is later removed. (#13160, reported with a reproduction by @DaCal90)
- Re-running `gbrain setup hermes` no longer swaps a working hook for a broken one. From a shell without `bun` it keeps the `bun` the installed hook already uses.
- `gbrain doctor` and `gbrain setup hermes` now run gbrain's own Hermes hook once with the gateway service's PATH. A hook that cannot start is reported as `hook_failed`, and one that lost its `bun` as `rule_only`; both used to read `wired`.

If you ran `gbrain setup hermes` on v0.60.877.0 or later, run `gbrain setup hermes --instructions-only` once after upgrading.
