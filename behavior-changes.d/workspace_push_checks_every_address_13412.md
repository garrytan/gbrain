---
kind: breaking
exception: security
---
gbrain no longer pushes your agent workspace when the Git settings of its `origin` name more than one repository. `git remote get-url --push --all origin` lists them. If you mirror your workspace on purpose, give the mirror its own remote and push there yourself. In a cloud sandbox, a new session that doesn't push your workspace now says so and names the command to run. It does not push by itself yet. A push of the workspace now also stops while a merge, rebase, cherry-pick or stash pop is unfinished, instead of publishing the files with their conflict markers. Finish or abort it, and the next push goes through. To find a file published that way, search it for lines that start with <<<<<<<; both versions are in the Git history.
