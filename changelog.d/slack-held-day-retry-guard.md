**Slack retries on a brain without managed writes no longer overwrite or delete a file you edited but didn't commit.**

### Fixed
- On a Slack source recorded in Git with no managed writer, a day whose first import fails is retried by every sync until it is imported or held, even once it is older than the lookback. A day that is already imported is not read again only because a `--full` run failed on it.
- When a failed or held day is retried there and its file isn't in the last commit, the file is left as it is. The day stays held and the sync names it, so you can commit or discard your edits and run `gbrain sources retry-held <id>`.
- A failed or held day that Slack no longer returns keeps its page and its file. The day stays held.
- When the commit of a new day fails, the file that sync wrote is removed again, so the next retry can tell its own leftovers from your files.
- A Slack day that fails now prints one line on stderr with the channel, the day and the reason.
