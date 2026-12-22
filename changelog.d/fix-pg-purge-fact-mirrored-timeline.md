---
important: data-loss
---
<!-- behavior-change: purge_fact_two_answers -->
**Purging a fact now deletes its linked timeline rows for good, never deletes a row you weren't shown, and no longer says `complete`.**

### Fixed
- `gbrain forget <id> --purge` deletes timeline rows linked to the fact (detail `fact_id=<id>`). Before, those rows stayed readable. No later edit, import or running extraction files them again.
- `gbrain backup restore` and `gbrain beliefs replay-purges` delete them too, and find the fact when its page was renamed after the backup. Before, such a restore brought the fact back.
- Renaming a page no longer lets a purged fact come back.
- A purge deletes only linked rows its preview listed. If one was added since, it deletes nothing, prints the new preview and exits 3.
- A purge that may not have finished before the backup was needed no longer leaves its fact readable. The restore hides the fact from recall and search and names the command that finishes the purge.

### Changed
- A fact purge gives two answers. `fact_deleted` says the fact is gone. `text_elsewhere` is always `incomplete`, because this version can't prove that no other copy of the text is left. This doesn't mean the purge failed.
- Exit 19 is new: the purge did all it can, and retrying won't change the rest. Exit 75 now means only that trying again can help (`incomplete_reason: "temporary"`). Exit 0 no longer happens for a fact purge.
- A restore exits 19 when it can't confirm a purge made after the backup.
- Without a terminal, purging a fact that has linked timeline rows needs `--expected-revision` from the dry run, which prints the full command.
- Repeating a finished purge command with the same request ID returns the result and exit code of `--status` instead of `fact_not_found`, and deletes nothing more.

### Added
- The purge names the places where it still finds the fact's words or its id, without repeating them. `gbrain forget --purge --status --request-id <id> --match "<the fact's text>"` searches again.

### Known limits
- Purge doesn't yet remove a linked entry's text from page text, saved versions or write records. A follow-up will.
- The search doesn't cover Git history, backups, files that aren't Markdown, files outside the page folder, logs or other machines.
- The same statement saved about someone else is a separate fact and stays. The message gives its fact ID, and the command that shows whose it is.
- A page renamed after a purge by an earlier version isn't covered under its new name.
- Restoring an archive into the Rust engine doesn't search for leftover text.
