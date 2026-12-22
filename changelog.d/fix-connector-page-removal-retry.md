---
important: regression
---
**A connector page deleted upstream now leaves the checkout and the latest commit even when a commit fails or gbrain edited the page's facts table.**

### Fixed
- On a Git-recorded meetings or Slack source without the managed writer, rows gbrain strikes or extracts in a page's own facts table no longer count as your uncommitted edits. They made sync keep the file of a deleted item and refuse later upstream corrections. gbrain now records a hash of each text it writes, so the file counts as its own only when every byte matches. Any other uncommitted change is still kept, including a facts row you changed by hand and, new in this release, an edit you only staged.
- A deletion whose commit fails is remembered and retried on every sync until the file is gone, past the lookback window too. A file already missing from the checkout is now removed from the latest commit as well, for deleted items and for pages that became private.
- When a deleted item's file is kept for your uncommitted edits, sync finishes the removal after you discard them. If you commit them, the file stays. An item that returns upstream meanwhile is imported again, and its file is not removed.

### Check your checkout
Facts rows an earlier version wrote and nobody committed have no such record, so they still hold back updates and deletions of their page. Review those files with `git status` and commit them.

Sync cannot find files that an earlier version already left behind. To look for them, run these in the brain checkout and review each result before you delete anything, because both can list unrelated files too:
- `git grep -l -e "retired: the meeting was deleted upstream" -e "retired: the Slack day was deleted upstream"` lists pages whose facts table records a deleted meeting or Slack day. That includes other pages that held facts from it.
- `git ls-files --deleted` lists files that are gone from the checkout and still in the latest commit, including files you deleted yourself and have not committed.

Removing a file in a new commit does not remove it from Git history or from copies already pushed.
