---
important: data-loss
---
**Renaming `plan.md` to `plan.MD` or `other.MD` no longer deletes the page.**

### Fixed
- Sync skips files whose Markdown extension has a capital letter, such as `.MD` or `.MDX`. Renaming a note to one of those looked like a deletion, so sync deleted its page, and the 72-hour purge then removed takes saved only in the database. The page now stays, with its old text, also when the rename changes the name (`plan.md` to `other.MD`) or the file is renamed again. Contributed by @DaCal90 (#13036) and @Masashi-Ono0611 (#13093).
- The page then follows its file. Name the file `.md` or `.mdx` again, under any name, and the next `gbrain sync` moves the page there with its takes. Delete the file, and the page is deleted too.
- Every sync of a Git source now names the files it skips for this reason. Before, it skipped them without a message. A dry run gives only their number.
- If a rename already deleted a page, rename the file back to its old `.md` or `.mdx` name, commit and sync. The page comes back with its takes unless gbrain has already purged it, which can happen from 72 hours after its deletion. After a purge the note comes back as a new page.
- Editing, renaming or deleting a skipped file no longer changes a page of the same name that was saved without a file.
- **Not fixed yet:** a rename that changes the name and also rewrites most of the text in one commit, such as `plan.md` to a new text in `other.MD`, still deletes the page, as in earlier versions. Commit the rename first and the new text after it.
