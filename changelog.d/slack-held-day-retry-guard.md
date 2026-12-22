**Slack retries on a brain without managed writes no longer overwrite or delete a file you edited but didn't commit.**

### Fixed
- On a Slack source recorded in Git with no managed writer, a day whose first import fails is retried by every sync until it is imported or held, even once it is older than the lookback. A day that is already imported is not read again only because a `--full` run failed on it.
- When a day that failed before is tried again there and its file may hold edits that aren't in the last commit, the file is left as it is. The day ends up held and the sync names the file, so you can commit or discard your edits and run `gbrain sources retry-held <id>`.
- A held day that Slack no longer returns keeps its page and its file, and stays held.
- When a channel turns private, the file of a day that failed before is still removed unless it has uncommitted edits. Then the page becomes private, the file stays, and the day is held and named.
- `gbrain sources retry-held <id>` now reads a held day again even when nothing changed in Slack.
- These files are written and removed only while gbrain holds the checkout's commit lock.
- A Slack day that fails now prints one line on stderr with the channel, the day and the reason.
