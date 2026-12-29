---
important: data-loss
---
**A sync of your working tree no longer deletes the pages of files a sparse checkout hides.**

<!-- behavior-change: sync_working_tree_sparse_checkout -->

### Fixed

- On a brain with managed writes, a sync on a detached HEAD, with `--working-tree` or with `sync.include_working_tree` read every file that a sparse checkout (or a hand-set skip-worktree bit) keeps off disk as deleted. It deleted those pages and reported `synced`, although Git still had the files. Sync now reads such a file from its commit. Pages an earlier sync deleted this way come back with the next sync, unless they've been purged since. A purged page is imported again as a new page.
- A rename or a new file outside the sparse checkout that isn't committed yet no longer costs its page either. The page moves once the rename is committed.
- A file you really removed still takes its page with it. If a new file outside the sparse checkout is staged but not committed, and Git can't tell which note it was moved from, sync waits for the commit before it deletes the pages of removed files.

### Known limits

- When a commit changes a hidden file that already has a page, sync still keeps the old page and holds the change as `worktree_dirty`, on a branch as well. `gbrain sync status` names it.
