---
important: data-loss
---
**gbrain no longer damages or replaces your crontab, your agent's startup script or your own instruction files.**

### Fixed

- `gbrain autopilot --install` and `gbrain sources harden` no longer replace your whole crontab with their own line when `crontab -l` fails. They leave it unchanged and show the error. A comment that is not saved as UTF-8 is no longer damaged, by these two, by `gbrain autopilot --uninstall` or by `gbrain maintain --schedule` and `--unschedule`. `gbrain sources harden` also keeps your blank lines.
- `gbrain autopilot --uninstall` exits with an error when it could not read or change the crontab. Before, it reported success.
- `gbrain skillpack migrate-fence`, `gbrain skillpack scrub-legacy-fence-rows`, `gbrain skillify scaffold`, `gbrain sources harden` and the OpenClaw part of `gbrain autopilot` leave a file that is not UTF-8 as it is, before they write anything else. Before, they replaced each letter they could not read, for good. They also leave a file alone that someone saved while they were working on it.
- `gbrain sources harden` refuses an `AGENTS.md` whose durability markers are damaged. Before, a second run could delete your own text between a stray marker and the real block.
- `gbrain compile-context` with `--target claude-code`, `openclaw` or `hermes` refuses to replace a file it did not write. Before, `--out CLAUDE.md` replaced a `CLAUDE.md` you had written yourself. `--remove-core` refuses a file with damaged markers, where it could delete your text between them.
- The command `gbrain doctor` and a held purge name to finish that purge now carries the page's revision, so it works as printed. The purge's own answer names the command that shows the revision.
- An older gbrain on the same computer still does all this, so update every copy. gbrain cannot restore letters or lines an earlier version already replaced. Look for them in your own backup.

<!-- behavior-change: user_files_read_exactly_13632 -->
