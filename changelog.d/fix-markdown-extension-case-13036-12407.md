---
important: data-loss
---
**Renaming `plan.md` to `plan.MD` no longer deletes the page.**

### Fixed
- Sync skips files whose Markdown extension has a capital letter, such as `.MD` or `.MDX`. Renaming a note to one of those looked like a deletion, so sync deleted its page, and the 72-hour purge then removed takes saved only in the database. The page now stays, with its old text, until the file is named `.md` or `.mdx` again. Contributed by @DaCal90 (#13036) and @Masashi-Ono0611 (#13093).
- Every sync of a Git source now names the files it skips for this reason. Before, it skipped them without a message. A dry run gives only their number.
- If a rename already deleted a page, rename the file back to `.md` or `.mdx`, commit and sync. The page comes back with its takes unless gbrain has already purged it, which can happen from 72 hours after its deletion. After a purge the note comes back as a new page.
- Editing, renaming or deleting a skipped file no longer changes a page of the same name that was saved without a file.
- **Not fixed yet:** a rename that also changes the name, such as `plan.md` to `other.MD`, still deletes the page, as in earlier versions. Rename the file back to `plan.md`, commit and sync within 72 hours to get the page and its takes back.
