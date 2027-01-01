---
important: data-loss
---
**Renaming a note to a name with square brackets no longer deletes its page.**

<!-- behavior-change: sync_keeps_page_of_bracket_name_14213 -->

### Fixed
- **A note renamed to something like `Offer [final].md` keeps its page** (#14213). GBrain doesn't import files with `[`, `]` or a control character in their name, and a sync took the rename for a deletion: the page went, with its facts and timeline, and nothing said so. The page now stays as it was last imported, and every sync names the file and says what to do: rename it without those characters. Edits to such a file don't reach the page until then. This also holds for a name reached in several renames and for a rename that isn't committed yet.
- **A page deleted this way can be restored for 72 hours** with `gbrain restore <page>`. After that, rename the file without the brackets and sync: the page comes back from the file, without what was only in the database. Contributed by @DaCal90.
