---
important: data-loss
---
**Backups to Git go on after a killed commit, and wait for you during a rebase.**

<!-- behavior-change: git_backup_branch_lock_detached_head_14114 -->

### Fixed
- **A commit that was killed no longer stops every backup.** When Git dies while it moves a branch, for example at a restart, it leaves `HEAD.lock` and a lock on the branch behind. `git status` looks fine, but every later page write failed to reach Git, and `gbrain sources refresh` could write the incoming files and then stop halfway. GBrain now removes such a lock once it can prove that no process holds it, as it already did for `index.lock`, and writes that an older version set aside are tried again. If it can't prove that, or the repository has linked worktrees, it names the file and leaves it.
- **Page writes during a rebase or a bisect are no longer committed to no branch.** With no branch checked out, a page write was committed where no branch keeps it, or set aside after five tries, so it could miss from your Git history. Now the page is saved, its backup waits with `git_detached_head`, and runs by itself once you are back on a branch. A sync of that folder stops until then, so an aborted rebase can't put the old text back.

Contributed by @DaCal90
