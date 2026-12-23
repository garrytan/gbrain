---
important: data-loss
---
**Renaming a page no longer lets a purged fact come back, or puts the page's own facts in reach of another page's purge.**

### Fixed
- After you purged a fact and later renamed its page, GBrain accepted the same fact again, and an old copy of the page could bring it back. The purge now follows the page to its new name, and the old name stays protected too (#13976).
- GBrain knows some older facts only by the name of the page they came from. A rename left the old name on them, so when a new page took that name and was purged, the renamed page's facts were deleted with it. They now follow the rename (#13977).
- When `gbrain sync` moves a file onto a page that already exists, it now checks what was purged from the old page before it imports the file, so the purged text stays out.
- If two pages with the same purged claim end up under one name, undoing the purge of one of them (`gbrain pages unpurge`) no longer lifts the other's.
- A rename is refused with `facts_left_behind`, and nothing changes, when the database login can't read and copy every purge record or can't read and change every fact of that source. Run it as the owner of the database tables. A scoped login with the policies from `docs/reference/engines-internals.md` can still rename pages; a page with purged facts also needs an `INSERT` and `UPDATE` policy on `fact_purges` and `take_purges`. An image that facts came from can't be renamed to a name with ` — ` in it, because GBrain would file them under another page.
- `gbrain sync` keeps retrying a rename that couldn't take facts or purges along, also with `--skip-failed`. Before, it gave up after three tries, and a later edit of the file could bring the purged fact back.
- When a full sync can't move such a page, it holds the renamed file and says why. Before, it imported the file as a second page.

Pages you renamed before this release aren't changed. A fact purged before such a rename can still be saved again under the new name.

**Not fixed yet (#14057):** in a brain with a write owner, `gbrain sync` gives a moved image a new page and deletes the old one. Facts about the image stay on the old page and are deleted with it. Earlier versions do the same.
