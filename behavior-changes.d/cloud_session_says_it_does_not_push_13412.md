---
kind: fix
---
In a cloud sandbox, a new session that does not push the agent workspace now says so, at its start and with the next prompt, and names the command to run; the push starts once gbrain bootstrap attach has run in that session. The push needs no brain on the machine and works while gbrain serve has a local brain open. A push of the workspace stops while a merge, rebase, cherry-pick or stash pop is unfinished, instead of publishing the files with their conflict markers; the next push after you finish it goes through. To find a file published that way, search it for lines that start with <<<<<<<; both versions are in the Git history.
