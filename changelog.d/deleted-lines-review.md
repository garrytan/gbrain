<!-- behavior-change: deleted_lines_wait_for_you -->
**A single line you delete by hand from a note an agent wrote in no longer comes back into your file, and one confirmation per note takes it out of the brain.**

### Fixed
- When you delete a fact, take or timeline line from such a note and sync, the sync says how many lines are still saved and in which note. Before, it said nothing, and the nightly run or the next save could write a deleted fact or event back into the file.
- `gbrain trust review` shows the text of each such line and says that you no longer have it in the file. Before, it said that an agent asked to forget it.
- `gbrain trust review --accept-all --from <source> --waiting <note>` deletes all such lines of one note after one confirmation. `gbrain trust drop tp<N>` keeps a line.
- When a fact stands in the note again, confirming its old item is refused, so the fact stays. Contributed by @DaCal90.

### Known limits
- A sync never deletes such a line by itself, because the file may only be older than what the agent saved. Until you decide, you still find the line in answers.
- When you delete the whole Facts section of such a note, the sync doesn't say so and nothing is listed. The facts stay saved, and the next fact saved about that note writes the table back, as before. Delete the lines and keep the table, or run `gbrain forget <id>` for each fact.
- When you reword a fact, a proposal to replace the old words is listed, as before. Until you decide, the old words are not written back into the file, but you still find them in answers.
- While a fact waits, the nightly run leaves the Facts table of that note alone.
- A fact that you put back in the file is there twice until you drop its item and forget one of the two with `gbrain forget <id>`.
- A tag you delete in such a note stays and isn't listed.
- `--waiting` doesn't find lines you deleted before this version. They are in `gbrain trust review --kind forget`.
