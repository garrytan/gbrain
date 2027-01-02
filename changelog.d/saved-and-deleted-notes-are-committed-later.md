---
important: data-loss
---
**When GBrain can't commit a page change to your Git folder right away, its next commit now always takes it along.**

### Fixed
- **Page changes in a folder that GBrain commits for you.** GBrain keeps a list of its own page changes that it couldn't commit, for example while another program held Git's lock, and adds them to its next commit. Some reasons were missing: a merge, rebase or cherry-pick of yours was still open, an update of the folder had been stopped and Git couldn't say what it left, or Git couldn't add the file. And when Git couldn't read the folder's state, the list could be emptied. Such a change stayed in the folder and never reached the remote. Now every page change that couldn't be committed goes on the list, whatever the reason, and it stays there until it's committed. `gbrain git commit-push --pending` commits and pushes the list at once.

**If you think a change is still waiting from before:** `git status` in the folder names it, and `gbrain git commit-push -m "<message>" -- <file>` commits and pushes it.

Contributed by @DaCal90.
