---
important: data-loss
---
**Renaming `plan.md` to `other.MD` no longer deletes the page.**

### Fixed
- A rename that changed the name and gave the file a capital-letter extension, such as `plan.md` to `other.MD`, deleted the page, and the 72-hour purge then removed takes saved only in the database. When Git shows the rename, the page now stays with its old text, also after further renames. Contributed by @DaCal90 (#13036).
- When that file is named `.md` or `.mdx` again, under any name, an incremental sync moves the page there with its takes. Before, the file became a new page.
- If a rename already deleted a page, rename the file back to its old name, commit and sync before the 72 hours are over.
- **Still deleted, as before:** the page of a note that was renamed and rewritten so much in one commit that Git sees a deletion and a new file. Commit the rename first and the new text after it.
