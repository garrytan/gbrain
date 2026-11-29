**Test a new skill before it goes live: gbrain skills draft, check and activate.**

<!-- behavior-change: skills_loop_verbs_route -->

### Added
- `gbrain skills draft <name>` starts a skill outside every harness folder, with a short template and a file for 3 to 5 example requests.
- `gbrain skills check <draft>` lints the skill, scans it for secrets (reporting file, line and pattern, never the value), and runs its trigger phrases and example requests through gbrain's word ranker against the skills the harness loads. It names the nearest installed skills and the phrases the draft would take from them. The verdict is pass, advisory or fail. Overlap is advisory for now. Needs no brain, key or repository.
- `gbrain skills activate <draft> --skills-dir <folder>` re-checks a changed draft and refuses a failing one. It copies only the checked files into place through a staging folder. Replacing a live skill rewrites its checked files in place and keeps the folder's `skillopt/` history and dot files. It never replaces a live skill it was not told to replace, or a symlinked skill folder without `--write-through`, and never writes into plugin or marketplace folders.

### Changed
- `gbrain skills evolve`, `diff`, `undo`, `versions`, `retire`, `candidates`, `follow-dir`, `personal-source` and `share` (coming in later releases) now exit 2 with `skills_subcommand_unavailable` instead of printing the skill list. Plain `gbrain skills` and `gbrain skills list` still list skills.
