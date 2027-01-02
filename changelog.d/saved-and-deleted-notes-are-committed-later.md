---
important: data-loss
---
**When GBrain can't commit a page change to your Git folder right away, its next commit takes it along, also after a stopped update or an open merge.**

### Fixed
- **Page changes in a folder that GBrain commits for you.** GBrain keeps a list of its own page changes that it couldn't commit, for example while another program held Git's lock, and adds them to its next commit. Four reasons were missing: a merge, rebase or cherry-pick of yours was still open, an update of the folder had been stopped and Git couldn't say what it left, a filter such as git-crypt or Git LFS couldn't start, or Git couldn't write into its own folder. And when Git couldn't read the folder's state, the list was emptied. Such a change stayed in the folder and never reached the remote. Now these changes go on the list too, and it keeps them until they're committed. `gbrain git commit-push --pending` commits and pushes the list at once. A file that Git can't store no longer holds up the others: they're committed, and the command names the one that's left.
- **A waiting page that you edit stays yours to commit.** The list now also records what GBrain wrote. GBrain commits a page from the list only while the file still holds exactly that; `gbrain git commit-push --pending` names the others, and you commit them by name when your edit is finished.

**If you think a change is still waiting from before:** `git status` in the folder names it, and `gbrain git commit-push -m "<message>" -- <file>` commits and pushes it.

Contributed by @DaCal90.
