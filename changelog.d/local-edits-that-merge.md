**A shared brain checkout that is behind now catches up past your unfinished edits when they merge cleanly.**

<!-- behavior-change: local_edits_that_merge_15140 -->

### Fixed
- **Edits that fit together no longer keep a checkout behind.** When you changed one part of a file and the remote changed another, the checkout used to stay behind until someone committed the file. Once it has been behind for an hour, gbrain now merges the two and moves on. Your edit stays uncommitted and unpublished, on top of the new version (#15140).
- **You can see and undo it.** Each run names every file it merged (`merged_edits` with `--json`) and keeps the files as they were for 7 days; `git show <backup>:<file>` prints one.
- **Real conflicts are left alone.** If one file in the way conflicts, no file changes, and the question to you is only about the files that don't merge.
