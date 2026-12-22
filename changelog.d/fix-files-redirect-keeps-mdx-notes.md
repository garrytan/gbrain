---
important: data-loss
---
**`gbrain files redirect` no longer removes `.mdx` notes and their pages.**

### Fixed
- `gbrain files mirror`, `files redirect`, `files sync` and `files status` treated `.mdx` notes as attachments. On a brain without managed writes, `files redirect` uploaded the note and deleted the local file, and the next sync deleted its page. Notes ending in `.md` or `.mdx`, in any case, now stay where they are.
- If this already happened, run `gbrain files restore <dir>`, commit the restored files, then sync. A sync before the commit skips them. Every redirected file in that folder comes back. The page returns with its takes unless gbrain has already purged it, which can happen from 72 hours after its deletion. After a purge the note comes back as a new page, and takes saved only in the database are gone.
