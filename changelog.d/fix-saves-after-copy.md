---
important: regression
---
**A brain keeps saving after its folder was copied, restored, moved or cloned again (#7671).**

### Fixed
- After a restored backup, a copied home, a renamed notes folder or a fresh clone, the next save works by itself when the folder agrees with the database and no other computer can be writing. Before, every save was refused, and what an agent had handed in was gone.
- A PGLite home copied to a new path opens its own database. Before, the first save went into a new, empty brain at the old path.
- Where GBrain cannot tell by itself that the folder is the right one, the save says that nothing was saved and names one command, `gbrain sources set-path <source>`, which puts it right. `remember` names it too; before, it only said that the write failed.
- On a shared Postgres, a copied home on another computer is still refused, and so is a folder older than its database. Confirming an older folder loses no page.

### Changed
- `gbrain sources set-path <source>` works without a folder (it means the recorded one) and reports `folder_check`. It also follows a moved folder without a symlink.

<!-- behavior-change: saves_after_copy_7671 -->
