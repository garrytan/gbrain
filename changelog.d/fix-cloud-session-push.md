---
important: data-loss
---
**A cloud session that does not push your agent workspace says so, and names the one command that starts it.**

<!-- behavior-change: cloud_session_says_it_does_not_push_13412 -->

### Fixed
- In a new cloud sandbox session, the push after every turn does not start until `gbrain bootstrap attach` has run there, and nothing said so, so work was lost with the machine. The session now says it at its start and with the next prompt, with the command to run. A session does not attach by itself. If gbrain manages the pages in the workspace, files such as `MEMORY.md` are still not pushed after a turn, and the session does not say so. (#13412)
- The background push no longer needs a brain on the machine. Before, it failed without a message in a sandbox that had none, even after `gbrain bootstrap attach`. It also works now while `gbrain serve` has a local brain open, and a push that fails is shown with the next prompt. (#13412, #13492)
- The push of the agent workspace after a turn now changes nothing while a merge, rebase, cherry-pick or `git stash pop` isn't finished, and says in one line what is unfinished and where. Before, it committed the files with their `<<<<<<<` markers and pushed them. Finishing the merge stays up to you or your agent, and the next push after that goes through. If this happened to you, both versions are still in the Git history. The guide for a stuck rebase now warns that `git rebase --abort` deletes uncommitted changes. (#13741)

Contributed by @DaCal90
