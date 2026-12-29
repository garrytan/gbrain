---
kind: breaking
exception: security
---
gbrain now obeys the `pre-commit` and `pre-push` hooks you put into a brain repository, also for page writes and for pushes with `--keep-checkout`, which skipped them before. A hook that refuses stops that commit or push with `git_hook_refused` and its own message. After a refused push the commits stay in the checkout. After a refused commit on a source where Git is canonical, the save is refused; on other sources the page is saved and only its commit waits. To go on, change what the hook names or change the hook, then run `gbrain sources writer retry-effects <source> --parked-pushes`. A hook file the repository itself tracks is still skipped on those two paths, because everyone who can push there could change it. A Git LFS hook needs `git-lfs` on the PATH of the gbrain process.
