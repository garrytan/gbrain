---
important: data-loss
---
**`gbrain files redirect` no longer removes `.mdx` notes and their pages.**

### Fixed
- `gbrain files mirror`, `files redirect`, `files sync` and `files status` treated `.mdx` notes as attachments. On a brain without managed writes, `files redirect` uploaded the note and deleted the local file, and the next sync deleted its page. Notes ending in `.md` or `.mdx`, in any case, now stay where they are.
- If this already happened, run `gbrain files restore <dir>` and then sync. Every redirected file in that folder comes back, and the page returns with its takes as long as that is within 72 hours of its deletion. Later than that the note comes back as a new page, and takes saved only in the database are gone.
