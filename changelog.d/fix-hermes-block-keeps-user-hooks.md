---
important: data-loss
---
**`gbrain setup hermes` no longer deletes hooks you added to Hermes's `config.yaml`.**

`config.yaml` has room for one `hooks:` key, and gbrain's marked block carries it, so your own hooks have to go inside that block or right under it. Setup rebuilt the block from its own commands, or removed it whole, and kept no copy.

<!-- behavior-change: hermes_keeps_your_hooks_13784 -->

### Fixed
- Your hooks, comments and settings inside gbrain's block, or right under it, stay when you run `gbrain setup hermes` again, with `--no-instructions`, `--remove` or `--skill-loading`, and while setup calls Hermes's own commands, also when such a run is cut short. gbrain changes only entries whose command it wrote itself. (#13784, reported by @DaCal90)
- A hook under the block no longer ends up in the section above it, and `config.yaml` no longer stops parsing, when gbrain's own hook is taken out. The `hooks:` key stays while a hook of yours needs it.
- When gbrain can't change its own entry without changing something of yours, it leaves the file as it is and names the entry to add or delete.
- A timeout you changed on gbrain's entry, and your notes on its lines, stay.
- A rule or a skill-resolver command you extended, reworded or wrapped is yours: gbrain keeps it and its approval, and tells you it keeps running when you turn gbrain's own off.
- Turning gbrain's hook off withdraws its approval also when you pasted the entry yourself or its markers are damaged, and tells you what to delete.

### Check your own hooks
- **A guard that is gone gives no sign.** If you kept hooks of your own in or right under gbrain's block and ran `gbrain setup hermes` since, look for them with `hermes hooks list`. Hermes keeps the approval of a hook that is no longer in `config.yaml`, so commands you once approved are still listed in `~/.hermes/shell-hooks-allowlist.json` (or in `$HERMES_HOME`). Add the missing ones to `config.yaml` again; matcher and timeout aren't in that list.
