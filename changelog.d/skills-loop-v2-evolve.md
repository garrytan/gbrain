**Change a live skill with a diff, and undo it: gbrain skills evolve, diff, undo and versions.**

<!-- behavior-change: skills_loop_evolve_undo -->

### Added
- `gbrain skills evolve <name>` copies a live skill into a draft to edit; `gbrain skills diff <name>` shows what activating the draft would change; `gbrain skills activate` then replaces the live skill, but only while it still matches the copy evolve took.
- `gbrain skills undo <name> [--to <version>]` puts an earlier version back, byte for byte, from a local history kept outside every harness folder (the newest 20 versions per skill, none older than 90 days except the newest two). It refuses a live skill edited by hand since gbrain last wrote it, unless `--force`, which keeps the hand edit as a version first. `gbrain skills versions <name> --json` lists what is kept.
- Each activation and undo writes one line to the skill save log (saver `gbrain-activate` or `gbrain-undo`, event `restored` for an undo), with the replaced SKILL.md's hash and the check's verdict.

### Changed
- `gbrain skills activate` finds its folder the way `gbrain skills save-dir` does when `--skills-dir` is not given, refuses a folder inside a managed brain checkout, keeps a script's executable bit, and treats a folder that appears at the destination mid-activation as a conflict.
- `gbrain skills check` reads `.gbrain-scan-allow` only from your gbrain folder (one inside the skill folder is ignored, since the skill's author wrote it) and names routing misses and taken phrases by number instead of quoting them. A digit-only draft name is quoted in the template, so it stays a name.
