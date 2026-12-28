---
important: data-loss
---

**A conversation day you delete from the archive stays deleted.**

### Fixed
- When you deleted or purged the page of a day in the conversation archive, a later run could write it again from the chat file that is still on your computer. Now the archive leaves that day of that chat out, also when new messages arrive that day, on a backfill, and after the deleted page is purged. Other days of the chat are archived as before.
- `gbrain transcripts archive run` reports such a day with the status `deleted`, and `gbrain transcripts archive status` lists them.
- To get a day back: restore the page while it can be restored, or run `gbrain transcripts archive allow <slug>`. For a purged page, run `gbrain pages unpurge <slug>` instead. The next upkeep then adds what was said that day while the page was gone, if the chat file is still on your computer; `gbrain transcripts archive backfill` for that day does it at once.
- A day you deleted before this release stays gone if its page can still be restored or was purged with `--purge`.
- Known limit: if you delete a page and the archive does not run before the page is purged on its own (after 72 hours), the archive no longer knows you deleted it.
