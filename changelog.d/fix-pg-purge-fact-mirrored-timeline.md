---
important: data-loss
---
<!-- behavior-change: purge_fact_two_answers -->
**Purging a fact now deletes its linked timeline rows for good, never deletes a row you weren't shown, and no longer says `complete`.**

### Fixed
- `gbrain forget <id> --purge` deletes timeline rows linked to the fact (detail `fact_id=<id>`). Before, those rows stayed readable. No later edit, import or running extraction files them again.
- `gbrain backup restore` and `gbrain beliefs replay-purges` delete them too, and find the fact when its page was renamed or its visibility changed after the backup. Before, such a restore brought the fact back. They never delete another person's identical statement: when GBrain can't tell whose it is, it hides that fact and asks you.
- Renaming a page no longer lets a purged fact come back.
- A damaged line in the purge record (`purge-events.jsonl`) no longer makes a restore ignore every other purge in it. Each purge now starts a new line, and a lost or shortened record is noticed. If the disk is too full to record a purge in full, the purge is refused and deletes nothing.
- A purge deletes only linked rows its preview listed. If one was added or changed since, it deletes nothing, prints the new preview and exits 3.
- A purge that may not have finished before the backup was needed no longer leaves its fact readable. The restore hides the fact from recall and search and names the command that finishes the purge.
- A purge now ends the same way with and without a running gbrain server: it works through its own page files and Git work for up to 10 seconds before it answers. Before, a purge without a server left the page file as it was, and refused a second purge of the same page, until some other write ran. If the work isn't done in time, the message names the files that still hold the fact and the command that finishes it (`--status --request-id <id> --continue`).
- If the last commit of the page folder still holds the fact, the answer names the file and asks you to commit it (GBrain commits page files itself only where Git durability is on).
- `gbrain delete <slug> --purge` no longer reports success while the page's text is still in the last commit. It says `purged` and exits 0 only when the page, its file, its attached files and the last commit are clean. Otherwise it says `purge_unfinished`, exits 10, 19 or 75, names the file and prints the command that finishes it, also for a page you deleted normally first.
- `gbrain forget --purge --status --request-id <id> --continue` now does the queued work itself and tries a failed step again, without a running server. Before, it changed nothing.
- A restore replay that could apply a purge only in part says so on every later run, and `gbrain doctor` names it.

### Changed
- A fact purge gives two answers. `fact_deleted` says the fact is gone. `text_elsewhere` is always `incomplete`, because this version can't prove that no other copy of the text is left. This doesn't mean the purge failed.
- Exit 19 is new: the purge did all it can, and retrying won't change the rest. Exit 75 now means only that trying again can help (`incomplete_reason: "temporary"`). Exit 0 no longer happens for a fact purge.
- A restore exits 19 when it can't confirm a purge made after the backup, or when the purge record is incomplete (`purge_replay.state: "incomplete"`). With no record and no sign of a purge, it exits 0 and warns.
- A purge whose search for other copies was cut short exits 19 (`search_cut_short`) and prints the command that finishes the search.
- Without a terminal, purging a fact that has linked timeline rows needs `--expected-revision` from the dry run, which prints the full command.
- Repeating a finished purge command with the same request ID returns the result and exit code of `--status` instead of `fact_not_found`, and finishes only that purge's own cleanup. Other input under the same ID is refused.
- A purge refuses a `--reason` that states the fact itself, because the reason is kept.

### Added
- The purge names the places where it still finds the fact's words or its id, without repeating them. `gbrain forget --purge --status --request-id <id> --match "<the fact's text>"` searches again.

### Known limits
- Purge doesn't yet remove a linked entry's text from page text, saved versions or write records. A follow-up will.
- The search doesn't cover other sources, Git history, backups, files that aren't Markdown, files outside the page folder, logs or other machines.
- The same statement saved about someone else is a separate fact and stays. The message gives its fact ID, and the command that shows whose it is.
- A page renamed after a purge by an earlier version isn't covered under its new name.
- Restoring an archive into the Rust engine doesn't search for leftover text.
