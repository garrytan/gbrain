---
important: data-loss
---
**After an agent's workspace folder is renamed or moved, the next session start and `gbrain doctor` say that its notes are no longer pushed, and name the command that starts the pushes again.**

### Fixed
- GBrain pushes only the folder it set the workspace up in. After a rename or a move nothing was pushed any more, the session start said nothing, and `bootstrap_push_health` in `gbrain doctor` answered ok. Both now warn and name `gbrain bootstrap attach`. GBrain still doesn't push the new folder by itself: a folder can't name itself as the one to push (#14045).
- `gbrain bootstrap attach` in the moved folder keeps the record of what bootstrap created, so `gbrain bootstrap uninstall` still removes it, and it prints `gbrain sources set-path` for the source instead of a `sources add` that fails.

Contributed by @DaCal90
