**Removing a source tells you when your commits are still being pushed.**

### Fixed
- If a source is a folder inside a larger Git repository, removing it left the automatic push on without a word. `gbrain sources remove`, `unharden`, `purge` and `set-path` now say so in the first line, name the hook, the credential and who else uses them, and give you the commands to turn it off. gbrain doesn't turn it off by itself there, because others may rely on it. `gbrain doctor` shows it until it's off. Reported by @DaCal90 (#13111).
- `gbrain sources unharden` no longer says "no gbrain hook" while the repository still pushes, for example after the folder was renamed or deleted. When it can't tell, it says that.
- Removing a source keeps the push hook when another source gbrain knows still uses it.
- A scheduled pull script or macOS job that you changed is moved aside when its source is removed, instead of being deleted.

### Known limits
- `gbrain sources harden` still replaces a pull script or crontab line that you changed, and removing a source still removes a crontab line that you changed.
- Removing a source still deletes its pull script if the branch is all you changed in it. A macOS job that you changed so it no longer names that script stays, but the script goes.
- `gbrain sources harden` still writes through a `post-commit` hook that is a link to a missing file.
- If two `gbrain sources harden` runs happen at the same moment, one of the two scheduled pulls can still be missing from your crontab afterwards. Run `harden` again for that source.
- After you turn backup off with the commands, a hook of your own that gbrain had saved as `post-commit.bak` stays under that name. Move it back if you want it.

<!-- behavior-change: source_removal_says_backup_on_13111 -->
