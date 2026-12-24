---
important: regression
---
**After a GBrain update, new commits sync first and the files the update has to read again follow in small steps.**

<!-- behavior-change: sync_reread_after_stamp -->

### Fixed
- Some updates, and a change of the schema pack, change how files are read, so sync reads every file once more. It did that in path order together with the new files, and moved `last_commit` only after the last one. On a brain with a few hundred thousand files, the next commit could wait most of a day. Sync now imports, renames and deletes what your commits changed, records the commit, and only then reads old files again.
- The re-read runs for at most 15 minutes per sync, 128 files at a time. It ends early when a new commit arrives, after at least one minute, and the next sync takes that commit first. The files that are left are read by later syncs, each file once.
- `gbrain sync` says how many files are left, and `gbrain sync status --json` shows it under `convergence.reread`.
- Unchanged: up to 256 such files are read together with the new ones, and `gbrain sync --full` still reads everything before it records the commit. Limits on deletions count as before.
