---
important: data-loss
---

**A chat page you delete from the conversation archive stays deleted.**

### Fixed
- The conversation archive saved a deleted chat day again: after `gbrain delete` on its next run, and after `gbrain delete --purge` once the chat got a new message that day or the day was over. It now remembers which chat and day you deleted, without any of the text, and never saves that day again by itself, also after the deleted page is purged. `gbrain restore` still brings a page back within its restore window, and the page goes on growing.
- `gbrain transcripts archive run` reports a purged day with the status `deleted` instead of a `purged_content` error on every run. It also says how many new messages on deleted days were not saved.
- A note you saved under the name of a chat day or a day index is left as it is. If the archive would save that day, it reports the day as `kept` and names the page.

### Added
- `gbrain transcripts archive allow <slug>` lets the archive save a deleted day again.

### Known limits
- In a Git checkout, a change you made to a chat page and did not commit is lost when the chat grows, because the archive writes the page's file again. This is the same as before. Commit your changes to a chat page; a fix is due December 30.
- A chat page you moved is saved again under its usual name when the chat goes on, as before. To get rid of that day for good, delete both pages.
- When gbrain could save only part of a long chat day and the chat tool then drops messages from that chat, a later save can still replace the page that had them, as before. A fix is due December 30.
