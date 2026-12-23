---
important: data-loss
---

**A chat page you delete from the conversation archive stays deleted.**

### Fixed
- The conversation archive saved a deleted chat day again: after `gbrain delete` on its next run, and after `gbrain delete --purge` once the chat got a new message that day or the day was over. It now remembers which chat and day you deleted, without any of the text, and never saves that day again by itself. `gbrain restore` still brings a page back within its restore window, and the page goes on growing.
- `gbrain transcripts archive run` reports a purged day with the status `deleted` instead of a `purged_content` error on every run. It also says how many new messages on deleted days were not saved.
- A note you saved under the name of a deleted chat day is left as it is.
- An older day whose file has changes you did not commit is reported as `kept` and not written over.

### Added
- `gbrain transcripts archive allow <slug>` lets the archive save a deleted day again.
