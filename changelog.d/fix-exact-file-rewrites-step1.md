---
important: data-loss
---
**gbrain no longer damages or replaces your crontab, your agent's startup script or your own instruction files.**

### Fixed

- `gbrain autopilot --install` and `gbrain sources harden` no longer replace your whole crontab with their own line when `crontab -l` fails or reports an error beside its list. They leave it unchanged and show the error. `gbrain maintain --schedule` now does the same. A comment that is not saved as UTF-8 is no longer damaged, by these two, by `gbrain autopilot --uninstall` or by `gbrain maintain --schedule` and `--unschedule`. `gbrain sources harden` also keeps your blank lines.
- These commands read your crontab again right before they write it. If you added a job meanwhile, they change nothing and ask you to run them again.
- `gbrain autopilot --uninstall` only removes a crontab line whose one command is `gbrain autopilot` or gbrain's start script. That still includes a line you wrote yourself, such as `gbrain autopilot pause`, so look at your list afterwards (#12798 is open for this). Before, it also removed a line of yours that named gbrain autopilot in a comment, in quotes or beside another command. Such a line now stays, and it names the line and tells you to remove it yourself if it starts autopilot. `gbrain upgrade`, `--status` and `--install` still count a line that starts gbrain through `nice`, `flock` or a pipe. It exits with an error when it could not read or change the crontab; before, it reported success. When OpenClaw's bootstrap script can't be changed and still runs gbrain's start script, that start script and the script it runs stay, so your agent keeps starting and a second uninstall can finish.
- `gbrain skillpack migrate-fence` no longer deletes your skill rows after a broken `Installed by gbrain` line.
- `gbrain skillpack migrate-fence`, `gbrain skillpack scrub-legacy-fence-rows`, `gbrain skillify scaffold`, `gbrain sources harden` and the OpenClaw part of `gbrain autopilot` leave a file that is not UTF-8 as it is, before they write anything else. Before, they replaced each letter they could not read, for good. They also leave a file alone that someone saved while they were working on it. When you run gbrain as root, the files it rewrites keep their owner.
- `gbrain sources harden` refuses an `AGENTS.md` whose durability markers are damaged. Before, a second run could delete your own text between a stray marker and the real block. It also no longer replaces a sentence of yours that names both markers. The other blocks gbrain keeps in your files are now refused as well when a marker has extra spaces or words beside it.
- `gbrain compile-context` with `--target claude-code`, `openclaw` or `hermes` refuses to replace a file it did not write. Before, `--out CLAUDE.md` replaced a `CLAUDE.md` you had written yourself. It also refuses when you changed its own file since it wrote it. After you pull a newer copy of that file from Git, or change its line ends, delete it once and run the command again. When gbrain has no record of what it last wrote, it keeps the old text in `~/.gbrain/replaced-files` and names the copy. `--remove-core` refuses a file with damaged markers, where it could delete your text between them.
- The command `gbrain doctor` and a held purge name to finish that purge now carries the page's revision, so it works as printed. Doctor names it only for the deletion you asked to purge, not after you restored the page and deleted it again. The purge's own answer names the command that shows the revision.
- An older gbrain on the same computer still does all this, so update every copy. gbrain cannot restore letters or lines an earlier version already replaced. Look for them in your own backup.

Fixes #13523
Contributed by @DaCal90
Co-Authored-By: Daniele Caliò <305854994+DaCal90@users.noreply.github.com>

<!-- behavior-change: user_files_read_exactly_13632 -->
