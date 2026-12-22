---
important: data-loss
---
**`gbrain files redirect` no longer removes `.mdx` notes and their pages.**

### Fixed
- `gbrain files mirror`, `files redirect`, `files sync` and `files status` treated `.mdx` notes as attachments. On a brain without managed writes, `files redirect` uploaded the note and deleted the local file, and the next sync deleted its page. Notes ending in `.md` or `.mdx`, in any case, now stay where they are.
- If this already happened, run `gbrain files restore <dir>`, then `gbrain sync --source <id> --full`, then commit the restored files. A plain sync can miss them. Every redirected file in that folder comes back, and the page returns with its takes unless gbrain has already purged it, which can happen from 72 hours after its deletion. After a purge the note comes back as a new page, and takes saved only in the database are gone.
- If you already ran `gbrain files clean`, there is nothing left for `files restore` to find. Copy the notes back from Git history or your storage first, then run the same full sync.
