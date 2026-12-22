**`gbrain post-upgrade` keeps the team or household brain you pinned for Claude Code.**

### Fixed
- After `gbrain setup claude-code` pinned a mounted brain, the next `gbrain post-upgrade` removed the pin without saying so, and sessions read and wrote the personal brain instead. The pin now stays, both when the entry is already current and when an older entry moves onto the hook launcher. An entry without a pin does not gain one. Reported by @DaCal90 (#13289).
- A pinned project-scope setup no longer gets a message at every upgrade asking you to run setup again.

### To pin a brain again
- An earlier upgrade may already have removed your pin. Check the `gbrain` entry in `~/.claude.json`. Without `GBRAIN_BRAIN_ID` it is not pinned.
- Run `gbrain --brain <mount> setup claude-code` with the flags you first used, such as `--serves several --members <id,...>`. The setup receipt no longer names the brain, so gbrain cannot restore it for you. `gbrain mounts list` shows the names.
- Notes saved while the pin was missing stay in the brain that session opened.

<!-- behavior-change: post_upgrade_keeps_brain_pin_13289 -->
