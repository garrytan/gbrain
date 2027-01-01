---
important: data-loss
---
**Renaming a note to a name with square brackets no longer deletes its page.**

<!-- behavior-change: sync_takes_bracket_names_14213 -->

### Fixed
- **A note renamed to something like `Offer [final].md` keeps its page** (#14213). GBrain took no Markdown file with a square bracket in its name or folder, so a sync read the rename as a deletion: the page went, and nothing said so. Such files are now imported like any other, so the page moves along with its facts, links and history. A note such as `Budget [2026].md` that never got in comes in too. Names made of link syntax, such as `[a](b).md`, and control characters stay out.
- **A page deleted this way comes back.** Give the file its old name back and sync within 72 hours: the same page returns, with what was only in the database; then rename the file again. After that, the next sync that finds a change, or `gbrain sync --full`, imports the file as a new page. Contributed by @DaCal90.
