**Renaming and editing many files in one commit keeps their pages.**

### Fixed
- A managed sync no longer mistakes files that were renamed and edited in the same commit for a mass deletion. Each page moves to its new name with its edits, links and facts, instead of leaving an old copy behind or being replaced by a new page (#13107).
- Files respelled at the same page name (`Note.md` to `note.md`) and edited together take their edits, including on a source an earlier sync already left with the old text.
- A real mass deletion is still withheld. A renamed file counts as a deletion when its new file does not land.

Contributed by @DaCal90.

<!-- behavior-change: sync_keeps_edited_renames_13107 -->
