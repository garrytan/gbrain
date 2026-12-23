**A tag you take out of a note no longer locks its page, and sync names a page that still holds text you undid.**

### Fixed

- Removing a tag in a note's file, in a checkout that gbrain reads but doesn't commit to, left the tag on the page. Every later write to that page then refused with `source_changed`, or put the tag back into your note. Sync now takes the tag off the page when the note once had it. Tags the note never had, such as ones enrichment added, stay. A page that is already locked accepts writes again after the upgrade, once its file is committed; run `gbrain sync --full --source <id>` first so the old tag also leaves the page and isn't written back into the note. (#13300)
- When you undid an agent's edit in the file (`git restore`), sync answered "up to date" while the page still held the agent's text. Sync now holds that page as `file_drift` and names both ways to settle it. It never picks a side by itself. (#13300)
- `edit_page` with an edit that deletes a tag from the frontmatter now removes the tag from the page and its file. Before, the write succeeded and the tag stayed. (#13300)
- An agent's write to a note no longer drops the `#` comments in its frontmatter. A comment inside a value that the write changes, such as a tag list it adds to, still goes, but only once Git holds it: until you commit the note, such a write is refused with `source_changed` and says so. On a page over 1 MiB that goes for every write. (#13300)
- With `sync.include_working_tree` on, a tag you removed after sync had read the uncommitted note also leaves the page. (#13300)

Contributed by @DaCal90.

<!-- behavior-change: removed_tag_leaves_page_13300 -->
