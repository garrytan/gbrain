**`gbrain post-upgrade` keeps the brain you pinned for Claude Code.**

### Fixed
- After `gbrain setup claude-code` pinned a brain, such as a team or household brain, the next `gbrain post-upgrade` removed the pin without saying so. Sessions then used whichever brain their directory picks, usually the personal one. The pin now stays, both when the entry is already current and when an older entry moves onto the hook launcher. An entry without a pin does not gain one. Contributed by @DaCal90 (#13289).
- A pinned project-scope setup no longer gets a message at every upgrade asking you to run setup again.

### To pin a brain again
- An earlier upgrade may already have removed your pin. Check the `gbrain` entry in `~/.claude.json` (or under `CLAUDE_CONFIG_DIR`). Without `GBRAIN_BRAIN_ID` it is not pinned.
- Run `gbrain --brain <name> setup claude-code` with the flags you first used, such as `--serves several --members <id,...>`. The setup receipt no longer names the brain, so gbrain cannot restore it for you. `gbrain mounts list` shows the mounted brains, and `host` is this computer's own brain.
- Notes saved while the pin was missing stay in the brain that session opened.

<!-- behavior-change: post_upgrade_keeps_brain_pin_13289 -->
