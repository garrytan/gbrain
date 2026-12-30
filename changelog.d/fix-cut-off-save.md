---
important: data-loss
---
**A save that a crash or kill cut off no longer stops every later sync of its source.**

<!-- behavior-change: cut_off_save_given_back_6841 -->

### Fixed
- When gbrain was killed in the middle of saving a page and someone then edited or committed that page's file, every later write and sync of the source waited until a person ran `gbrain repair stuck-recovery`. gbrain now settles it: at once when the file is committed in Git as it is, otherwise two minutes after the file's last change. The file stays as it is, the interrupted save ends as a `source_changed` conflict, and both versions and the save's own text are kept under `~/.gbrain/backups/stuck-recovery/`. The next sync imports the committed file and everything behind it.
- A staging file that a crash left empty or incomplete no longer blocks its folder: after two minutes it is removed and the save runs again.
- `gbrain doctor` (`persistence_write_stall`) names every save that is unfinished for more than five minutes, with the command that settles it.
- A stopped sync names an interrupted write of several pages whose file was edited, instead of saying it is making progress.
