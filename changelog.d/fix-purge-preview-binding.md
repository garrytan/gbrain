---
bump: patch
important: data-loss
---

**Purging a fact now deletes only what you were shown.**

### Fixed
- `gbrain forget <id> --purge --dry-run` lists every fact it would delete, not only how many. A fact that differs from the one you named, such as `5ms` next to `-5ms`, is printed in full. It also shows event dates, open loops and timeline entries that go with the fact, each table row on its own, and the pages it would edit. What it takes from the kept copies of deleted pages is listed with the copy's number, and so is every copy where it cuts the fact's words out of a text.
- If anything on that list was saved, moved to another person or changed after the dry run, `gbrain forget <id> --purge --yes` refuses and deletes nothing. The command the dry run prints also names the brain and the source, so it can't purge the same fact in another one.
- Still not listed one by one: saved page versions, stored requests and unfinished uploads that hold the text. The dry run gives their number, and leaves out a saved version that only holds a similar text. As before, the purge removes that text from them too.

<!-- behavior-change: purge_lists_what_it_deletes_gst7232 -->
