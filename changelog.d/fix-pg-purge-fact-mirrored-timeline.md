---
important: data-loss
---
<!-- behavior-change: purge_fact_two_answers -->
<!-- behavior-change: purge_page_two_answers -->
<!-- behavior-change: purge_needs_revision -->
**A purge now deletes only what is proven to belong to it, says what it could not check, and stays safe after a restore.**

### Fixed
- `gbrain forget <id> --purge` deletes the timeline rows linked to the fact (detail `fact_id=<id>`). Before, those rows stayed readable. No later edit, import, rename or running extraction files them again.
- A restore (`gbrain backup restore`, `gbrain beliefs replay-purges`) deletes them too, and finds the fact or page when its name or visibility changed after the backup. Before, such a restore brought it back.
- A restore deletes only a fact or page it can prove to be the purged one, by its recorded ID, text and creation time, or by the page's own history. If GBrain can't tell, it deletes nothing and leaves that to you.
- `gbrain beliefs replay-purges` keeps what a restored brain saved on its own since the backup, and its dry run names each page it would delete.
- If a restore finds a fact it can't prove to be the purged one, or a page whose purge may not have finished, it closes that source until you open it again. Agents and other connections, your own remote logins included, can't read or change anything in it, and are told only that it is closed after a restore. Other sources stay open.
- `gbrain beliefs open` shows you at a terminal what is undecided, asks once and opens the source. No agent can run it, and nothing else opens a source: no deletion, sync, restart, upgrade or later replay. `gbrain beliefs hidden` lists the same without the words, and `gbrain doctor` shows a closed source and the command.
- The database keeps a source closed, also when an older version syncs the same Postgres brain. That sync finishes and loses nothing. An older version can't open the source.
- **Update every machine that uses the brain before you restore a backup.** On a closed source, an older `gbrain doctor` and `gbrain access rule list` blame the folder-rule file. That file is fine, so don't change it. An older version also still shows what a job made from the closed source and saved in an open one. Run `gbrain beliefs open` with this version or a newer one.
- While a source is closed, your own commands and jobs go on as before, and `gbrain export` leaves that source out.
- What a job makes from a closed source is as closed as that source, also when it was saved in an open one, such as an answer from `gbrain think --save`. A fact, take or timeline entry made from it closes the whole page it's written on. Everyone can read it again once you open the source, unless it was saved as private, as an answer made from another source is.
- A purge command from before a restore no longer deletes a newer page or fact that has the old name or number. After a restore, purges are refused until the ones made after the backup are applied.
- A damaged, shortened or missing purge record (`purge-events.jsonl`) is noticed and exits 19, and every purge it still has is applied. If a line is damaged or lost, or the file that counts the purges is missing, every source closes until you open it. `gbrain doctor` warns when that file is missing. Each line now has a checksum. If the record can't be written in full, the purge is refused and deletes nothing.
- A purge deletes only linked rows its preview listed. If one was added or changed since, it deletes nothing, prints the new preview and exits 3.
- A purge ends the same way with and without a running gbrain server. If its file and Git work isn't done in time, the message prints the command that finishes it (`--status --request-id <id> --continue`), and that command now does the work itself.
- `--status --continue` deletes no attached file, and with `--dry-run` it changes nothing.
- When a purge leaves a page file alone because you edited it by hand, its Git step no longer fails. The answer names that file, and prints no command that would commit the text in it.

### Changed
- A purge gives two answers. `fact_deleted` or `page_deleted` says what happened. `text_elsewhere` is always `incomplete`, because this version can't prove that no other copy of the text is left. This doesn't mean the purge failed.
- Exit 19 is new, and is how a purge normally ends. It did all it can, and retrying won't change the rest. Exit 75 now means only that trying again can help. A purge no longer exits 0.
- If the page's file, a staged change or the last commit still has the text, the answer names it and prints a Git command that clears only that. It says so when Git can't be read.
- A backup can also hold the folders of your sources. If the file of a purged page comes back with one, the restore names it. Delete that file before you connect the folder.
- A restore exits 19 when it can't confirm a purge made after the backup. Otherwise it says as of when it is complete.
- A purge needs the `--expected-revision` its dry run shows, and `--force` doesn't replace it. `gbrain delete <slug> --purge --dry-run` now names the page and prints the full command. Only a fact purge confirmed at a terminal needs no revision.
- Repeating a finished purge with the same request ID returns its current status and deletes nothing more.
- A purge refuses a `--reason` that states the fact itself, because the reason is kept.

### Added
- The purge names the places where it still finds the fact's words or its ID, without repeating them. `gbrain forget --purge --status --request-id <id> --match "<the fact's text>"` searches again.

### Known limits
- Purge doesn't yet remove a linked entry's text from page text, saved versions or write records. A follow-up will.
- The search doesn't cover other sources, Git history, backups, files that aren't Markdown, files outside the page folder, logs or other machines.
- The same statement saved about someone else is a separate fact and stays. The message gives its fact ID.
- A backup from before a purge brings the text back. GBrain applies the purge again if the purge record is there, and says so when it isn't.
- If you restore a backup with an older copy of the purge record, text you purged after that copy can come back, and agents can read it. Use the newest purge record (`purge-events.jsonl` and `purge-events.last.json`), or let GBrain read the original database instead: on PostgreSQL with `gbrain beliefs replay-purges --from-url-env <VAR>`; on PGLite, `gbrain backup restore` does it by itself if that brain is still in its old place and not in use. Check the "complete as of" date before you let agents use the restored brain. A fix is planned for December 24.
- A restore can't match a fact purged by an earlier version, because that version recorded no ID. If the backup holds the fact, its source stays closed (exit 19) until you decide.
- If Git can't read the page folder, the command a purge prints to finish its work fails until it can.
- Restoring an archive into the Rust engine doesn't search for leftover text.
