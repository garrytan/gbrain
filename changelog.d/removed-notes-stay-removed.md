---
important: security
---
**When the history of a brain's Git remote was replaced, gbrain waits for you before it sends anything there.**

### Fixed
- After a force-push, a rewind or a deleted branch on the remote, the next save could merge this machine's older history back in and push it, so what somebody had taken out was there again. Now every push and merge checks first: a save's Git backup and its retries, sync, `sources refresh`, `sources push`, `gbrain git commit-push` and workspace backups.
- Saves go on and nothing is lost. The next save's answer, `gbrain doctor` and `gbrain sync status` say once what happened and give the command for each way on: take over the new history and keep what was saved here since, or put the old history back.
- New commits from another machine, a first push, a new branch, a shallow clone and a remote that can't be reached work as before.

Contributed by @DaCal90.

<!-- behavior-change: replaced_remote_history_waits -->
