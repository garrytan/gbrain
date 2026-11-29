**Agents now have one known folder to save new skills in, and a local record of every skill GBrain's skill-creator and skillify save.**

<!-- behavior-change: skill_saves_log_g5 -->
<!-- behavior-change: skillify_scaffold_save_dir_g5 -->
<!-- behavior-change: skills_unknown_verb_usage_g5 -->

### Added
- `gbrain skills save-dir [--harness claude-code|codex|openclaw] [--agent <id>] [--skills-dir <folder>] [--json]` prints the folder to save a new skill in. It picks the project's indexed `skills/` folder, the OpenClaw workspace (per agent with `--agent`), `skills.save_dir` or the harness's own folder, in that order. Only the folder goes to stdout, nothing is created, and no brain is opened. `--skill <name>` also records a pending save.
- `gbrain skills saved <folder> --saver <name>` records a finished save (created, then updated) in a local, owner-only log under GBRAIN_HOME: folder, skill name, SKILL.md SHA-256 and file list, never file contents.
- `gbrain skills saves --after <cursor> --json` reads the log without a lock, with versioned cursors, `gap` and a rescan list when lines were rotated away or damaged. Schemas: docs/schemas/skill-save-dir.v1.json and skill-saves.v1.json.
- `gbrain config set skills.save_dir <absolute folder>` (file plane, engine-free; an unreadable config.json is refused, never replaced).
- skill-creator and skillify save into that folder, index it only in a project layout, and record each save.

### Changed
- `gbrain skillify scaffold` resolves its folder the same way. In a harness folder or `skills.save_dir` it writes only the skill's own files and says what it skipped; new files are created exclusively; on a project path the files and the resolver row are written under the skillpack workspace lock.
- `gbrain skills <unknown word>` exits 2 with usage instead of listing skills.
