---
important: data-loss
---
**When GBrain can't commit a page change to your Git folder right away, its next commit takes it along, also after a stopped update or an open merge.**

### Fixed
- **Page changes in a folder that GBrain commits for you.** GBrain keeps a list of its own page changes that it couldn't commit, for example while another program held Git's lock, and adds them to its next commit. Three reasons were missing: a merge, rebase or cherry-pick of yours was still open, an update of the folder had been stopped and Git couldn't say what it left, or a filter such as Git LFS couldn't start. And when Git couldn't read the folder's state, the list was emptied. Such a change stayed in the folder and never reached the remote. Now these changes go on the list too, and it keeps them until they're committed. `gbrain git commit-push --pending` commits and pushes the list at once.

**If you think a change is still waiting from before:** `git status` in the folder names it, and `gbrain git commit-push -m "<message>" -- <file>` commits and pushes it.

Contributed by @DaCal90.
