---
kind: fix
---
On a brain with managed writes, a sync of the working tree (on a detached HEAD, with --working-tree or with sync.include_working_tree) no longer deletes the pages of committed files that a sparse checkout or a skip-worktree bit keeps off disk. It reads those files from their commit instead. Pages an earlier sync deleted this way come back with the next sync, unless they have been purged since. A file that was really removed still takes its page with it.
