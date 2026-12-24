---
important: data-loss
---
**Renaming a page no longer lets a purged fact come back, or puts the page's own facts in reach of another page's purge.**

### Fixed
- After you purged a fact and later renamed its page, GBrain accepted the same fact again, and an old copy of the page could bring it back. The purge now follows the page to its new name, and the old name stays protected too (#13976).
- GBrain knows some older facts only by the name of the page they came from. They keep the old name when the page is renamed, so when a new page took that name and was purged, the renamed page's facts were deleted with it. A purge now leaves every such fact alone that was written before a page left the name (#13977).
- `gbrain sync` now records what was purged from a moved file's old page under the new name before it imports anything: also in a full sync, for a file moved twice, for a file it had held, and when a page already exists at the new name. If it can't, it stops, says why, and imports nothing until that's fixed.
- If two pages with the same purged claim end up under one name, undoing the purge of one of them (`gbrain pages unpurge`) no longer lifts the other's.
- A rename is refused with `facts_left_behind`, and nothing changes, when the database login can't read and copy every purge record or can't read and change every fact of that source. Run it as the owner of the database tables. A scoped login with the policies from `docs/reference/engines-internals.md` can still rename pages; a page with purged facts also needs an `INSERT` and `UPDATE` policy on `fact_purges` and `take_purges`.
- `gbrain sync` keeps retrying a rename whose facts couldn't follow, also with `--skip-failed`. Before, it gave up after three tries and later imported the file as a second page.
- With `--working-tree`, a file moved in a commit and moved again since then keeps its page.
- When a full sync can't move such a page, it holds the renamed file and says why. Before, it imported the file as a second page.

Pages you renamed before this release aren't changed. A fact purged before such a rename can still be saved again under the new name.

**Different from before:**
- Purging a page no longer removes older facts under its name if a page left that name after they were written, even when they came from the purged page (for example a file that was renamed, deleted, and added again under its first name). `gbrain repair purged-page-facts` lists them, and `--include-ambiguous` retires the ones you approve.
- The same claim was purged with two pages, a page is added again under the first name, and it's then renamed to the second. Undoing both purges with `gbrain pages unpurge` doesn't lift the claim there: GBrain keeps refusing it (#14057).

**Not fixed yet (#14057).** Earlier versions do the same:
- In a brain with a write owner, `gbrain sync` gives a moved image a new page and deletes the old one. Facts about the image stay on the old page and are deleted with it.
- When a full sync can't follow a renamed file and gives it a new page, older facts that GBrain knows only by the page's name keep the old name. They stop being active once the old page is purged.
- When you purge a page that was renamed, the older facts GBrain knows only by its old name stay active.
- A page is renamed, gets its first name back and is renamed to the same new name again, and later another page is renamed to the first name. When that page is purged, the facts from the time in between that GBrain knows only by the name are deleted with it.
- A purge doesn't follow a file that sync can't recognize as the same page after it moved, a file that moves in a company brain, a renamed file that a full sync holds (for example because its `slug:` line names another page) and imports once it's fixed, or a file that moves while a sync leaves it out (for example with `--exclude`) and is imported later.
- `gbrain sync` holds a renamed file, and before it imports, a file is back at the old name or another page takes the new one. GBrain may then move the old page, and the facts filed on it, to the wrong file.
- If a file is back at the old name of a held rename, or the page's `id:` differs or isn't text or a number, or the page has no `id:` and its title or text was changed while the file was held, the page still moves, but its purges stay with the old name. Only adding lines is fine.
- If a full sync can't read the Git changes since the last sync (for example in a partial clone whose origin is offline), it can't tell which files were renamed. It says so, and an old copy at the new name can bring a purged fact back.

<!-- behavior-change: purge_keeps_facts_of_renamed_pages_13977 -->
<!-- behavior-change: rename_refused_when_facts_stay_behind_13976 -->
