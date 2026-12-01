**Skills you edit by hand are recorded too, and other tools can hear about each skill save the moment it happens.**

<!-- behavior-change: skills_loop_observe_hooks -->

### Added
- `gbrain skills saves --refresh` records skills created, changed or deleted by hand or by another tool in the folders Claude Code or Codex loads, with saver `observed`, so the save log holds every change and not only the saves GBrain makes. With skill loading on, every session start runs it in the background (at most once a minute). Its first look at a folder records nothing, a save GBrain already recorded is never recorded again, a folder a save is still filling is left alone, and a symlinked skill installed by another tool is skipped.
- A hook folder, `GBRAIN_HOME/.gbrain/hooks/skill-saved.d/`: each owner-only executable there gets every finished save line on stdin right after the save, with only `PATH`, `HOME`, `GBRAIN_HOME` and `GBRAIN_SKILL_SAVE_CURSOR` set and a 5-second limit. A hook never fails or delays a save and never runs twice for one save; nothing runs until a file is placed there. `gbrain skills hooks` lists the hooks and each one's last outcome, and `gbrain doctor` reports them as `skill_save_hooks`.
- Each finished save line now carries `tree_sha256`, a hash over every file in the skill folder, so a change to a helper file shows up.

### Fixed
- `gbrain skills retire` (and activate and undo) now write the kept copy of a skill to disk (fsync) before the live folder is removed or replaced, so a crash right after cannot lose both.
- Two `gbrain skills candidates --dismiss` runs at the same time no longer overwrite each other's dismissals.
