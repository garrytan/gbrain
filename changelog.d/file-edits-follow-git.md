<!-- behavior-change: file_edits_follow_git -->
**Lines you delete by hand from a note in your Git folder now leave the brain with the next sync, whoever wrote in the note last.**

### Fixed
- Sync reads the note's Git history: a fact, take, timeline line or tag that one of your own commits removed goes from the brain too, also when you bring a note back to the version last synced. A line deleted before this version and still in the brain has to be deleted once more. Contributed by @DaCal90.
- A line that a file lacks for another reason (a save that never reached the file, an older checkout, a file that is still being written) stays, and so does a line you delete before any commit had it. The sync says so, and `gbrain trust review` lists each one with the command that removes it.
