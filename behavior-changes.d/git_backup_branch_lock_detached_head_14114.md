---
kind: fix
---
The Git backup of page writes, and `gbrain sources refresh`, now also clear an abandoned `HEAD.lock` or lock on the checked-out branch, under the same proof as `index.lock`; one they can't prove abandoned is named (`git_index_stale`) and stays. While no branch is checked out (a rebase, a bisect, `git switch --detach`), page writes are saved but no longer committed: the backup waits with `git_detached_head` without using up attempts and runs once a branch is checked out. A sync of a checkout with such waiting writes stops with the same code. Finish or abort the rebase, or run `git switch <branch>`.
