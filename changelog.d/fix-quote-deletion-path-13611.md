---
important: data-loss
---
**The delete command that `gbrain doctor` prints names the right folder when its path has a space.**

### Fixed

- After a move to Postgres, `gbrain doctor` prints the `rm -rf` for the old PGLite copy. When the gbrain folder was inside a folder with a space in its name, such as `/Users/me/Brain backup/`, the pasted command deleted `/Users/me/Brain` instead. The path is now quoted, there and in the `du -sh` and `gbrain config set database_path` commands of the same message, and in the `rm` for an old autopilot lock file. Reported by @DaCal90. (#13611)
