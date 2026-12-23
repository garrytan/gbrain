---
important: security
---
**A cloud sandbox session that does not push your agent workspace now says so and names the command to run.**

### Fixed
- In a new cloud sandbox session, the push after every turn does not start until `gbrain bootstrap attach` has run there, and nothing said so. The session now says it at its start and with the next prompt, with the command to run. A new session still does not push by itself, and `attach` has not been tried in a real cloud sandbox yet. If gbrain manages the pages in the workspace, files such as `MEMORY.md` are still not pushed after a turn, and the session does not say so. (#13412)
- The background push no longer needs a brain on the machine. Before, it failed without a message in a sandbox that had none, even after `gbrain bootstrap attach`. It also works now while `gbrain serve` has a local brain open, and a push that fails is shown with the next prompt. (#13412, #13492)
- The checks before a workspace push are stricter. If the Git settings of `origin` name more than one repository, gbrain stops and says so. (#13412)
- A push of the agent workspace now stops while a merge, rebase, cherry-pick or `git stash pop` isn't finished, and says so. Nothing is staged, committed or pushed. Before, it finished the merge itself and pushed the files with their `<<<<<<<` markers; for a binary file, the other computer's version was gone from the newest commit. The next push after you finish goes through. If this happened to you, the other version is still in the Git history. (#13741)

<!-- behavior-change: workspace_push_checks_every_address_13412 -->

Contributed by @DaCal90
