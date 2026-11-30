**`gbrain setup claude-code` works on native Windows: it accepts `C:\\...` launcher paths and writes an MCP entry Claude Code can start.**

### Fixed
- Setup no longer exits 2 on every Windows launcher path. It accepts drive and UNC paths, and turns a Git Bash `/c/...` path into `C:\\...` so Bun can start it. Reported by @Men-aka (#10775).
- On Windows, the MCP entry that `gbrain setup claude-code` and `gbrain setup codex` write starts the hook launcher through Git Bash (`CLAUDE_CODE_GIT_BASH_PATH`, the Git install on PATH, or the default install), because Windows cannot start a `#!/bin/sh` script directly. Setup stops with a clear message when no `bash.exe` is found.
- Claude Code hook commands written by setup name the launcher in the `/c/...` form its own check accepts, and `gbrain doctor` recognizes the Windows MCP entry as starting through the launcher.
