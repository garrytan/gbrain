**Renaming and editing many files in one commit keeps their pages.**

### Fixed
- A managed sync no longer mistakes files that were renamed and edited together, committed or staged, for a mass deletion. Each page moves to its new name with its edits, links and facts, instead of leaving an old copy behind or being replaced by a new page (#13107).
- Files respelled at the same page name (`Note.md` to `note.md`) and edited together take their edits, including on a source an earlier sync already left with the old text.
- A real mass deletion is still withheld. A renamed file counts as a deletion when its new file does not land. `sync.max_deletes` and `sync.max_delete_ratio` now hold for the whole sync, not for each of its rounds.
- New files no longer make missing ones look few. When more than half of a source's files were gone and other files arrived in the same sync, or in a later one, the pages of the missing files were deleted without a word. They now stay, and every sync says so, until the files are back or you allow it with `GBRAIN_ALLOW_MASS_RECONCILE=1`. A sync with `--exclude` or another `--strategy` in between doesn't change that. It also holds for `gbrain sync --full` and `--working-tree` on a brain without managed writes, in any order.
- A file moved onto a page name another file already has no longer keeps a sync with withheld deletions from finishing.

Contributed by @DaCal90 and @Masashi-Ono0611.

<!-- behavior-change: sync_keeps_edited_renames_13107 -->
