---
important: data-loss
---
**Backups to Git go on after a killed commit, and wait for you during a rebase.**

<!-- behavior-change: git_backup_branch_lock_detached_head_14114 -->

### Fixed
- **A commit that was killed no longer stops every backup.** When Git dies while it moves a branch, for example at a restart, it leaves `HEAD.lock` and a lock on the branch behind. `git status` looks fine, but every later page write failed to reach Git, and `gbrain sources refresh` could write the incoming files and then stop halfway. GBrain now removes such a lock once it can prove that no process holds it, as page writes already did for `index.lock`, and writes that were set aside because of it are tried again, also when `gbrain sources refresh` is what removed it. A refresh now removes an abandoned `index.lock` too. If it can't prove that, or the repository has linked worktrees, it names the file and leaves it.
- **Page writes during a rebase or a bisect no longer get lost on the way back.** With no branch checked out, a page write was committed where no branch keeps it, and reported as `committed`. After `git rebase --abort` or `git switch` its text was gone from your files, and a later sync could bring the old text back into the brain. Now that backup waits with `git_detached_head` until you are back on a branch, puts back what the way back dropped, and then commits and pushes it. It leaves a file alone that you or the branch changed since. A sync of that folder stops until then, and `gbrain doctor` says so when a page has waited for more than 10 minutes.

Contributed by @DaCal90
