**On the Rust engine, what a backup says to do about a clone made with `--filter` lasts, and a folder you are done with no longer makes each backup fail.**

### Fixed
- For a clone made with `--filter`, `gbrain engine backup` named a command that got the older files once. After the next pull the backup could lack that repository's commits again. Now the command also takes the filter out of the clone, so later pulls get everything.
- Once a source is archived and its folder deleted, `gbrain engine backup` no longer ends with exit code 1, and `gbrain doctor` doesn't warn. The backup still names the source, and the last one that has its commits stays. If the backups in that folder don't have all of its commits, both warn as before.

Contributed by @DaCal90.
