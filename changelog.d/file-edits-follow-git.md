<!-- behavior-change: file_edits_follow_git -->
**Lines you delete by hand from a note in your Git folder now leave the brain with the next sync, whoever wrote in the note last.**

### Fixed
- Sync reads the note's Git history: a fact, take, timeline line or tag that one of your own commits removed goes from the brain too, also when you bring a note back to the version last synced. A line deleted before this version and still in the brain has to be deleted once more. Contributed by @DaCal90.
- A line that a file lacks for another reason (a save that never reached the file, an older checkout, a file that is still being written) stays, and so does a line you delete before any commit had it. The sync says so, and `gbrain trust review` lists the kept facts, takes and timeline lines, each with the command that removes it.

### Known limits
- A deleted line can still stay in three cases: you ran `gbrain sync --working-tree` and an agent wrote in the note before you committed the deletion; the line was saved, committed and deleted between two syncs and an agent wrote in the note after that; or the source follows Git strictly and an agent's last save changed several notes at once. Remove a listed line with the command `gbrain trust review` shows. A tag isn't listed: remove it with `gbrain untag <note> <tag>`. A whole facts section that `gbrain sync --working-tree` read as deleted before you committed it isn't listed either: remove those facts with `gbrain forget <id>`.
- `gbrain sync --working-tree` can read a file that is only half written. If a line near its top is also near the end of the note, timeline lines after the cut can be missing until the next sync of the whole file, now also lines you had confirmed, which can lose that mark. Sync the whole file again and the lines are back.
- When a line that was kept returns to its file, for example because you switch back from an older branch, the brain can hold it twice, and its item in `gbrain trust review` stays open. Drop that item: confirming it forgets both copies and strikes the line in the file.
