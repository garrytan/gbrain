---
important: data-loss
---
**When GBrain can't commit a page change to your Git folder right away, its next commit now always takes it along.**

### Fixed
- **Page changes in a folder that GBrain commits for you.** GBrain keeps a list of its own page changes that it couldn't commit, for example while another program held Git's lock, and adds them to its next commit. Two cases were missing from that list: an update of the folder was stopped and Git can't yet say what it left, and a merge, rebase or cherry-pick of yours is still open. Such a change stayed in the folder and never reached the remote. Now it's on the list too, and `gbrain git commit-push --pending` commits and pushes it at once.

**If you think a change is still waiting from before:** `git status` in the folder names it, and `gbrain git commit-push -m "<message>" -- <file>` commits and pushes it.

Contributed by @DaCal90.
