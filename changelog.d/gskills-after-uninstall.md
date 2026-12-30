**After `gskills uninstall`, `gbrain setup` no longer says that GSkills is still on the computer.**

### Fixed
- `gskills uninstall` keeps one small file, your choice about usage counts. `gbrain setup claude-code` and `gbrain setup codex` took that file for an installed GSkills. They now say that GSkills was removed and name the command that adds it again: `gbrain setup claude-code --gskills` (or `codex`). Setup doesn't put it back by itself, and an upgrade doesn't mention it.
