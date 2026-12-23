---
important: data-loss
---
**`gbrain files redirect` no longer removes `.mdx` notes and their pages.**

### Fixed
- `gbrain files mirror`, `files redirect`, `files sync` and `files status` treated `.mdx` notes as attachments. On a brain without managed writes, `files redirect` replaced a mirrored note with a pointer file, and the next sync deleted its page. Notes ending in `.md` or `.mdx`, in any case, now stay where they are.
- If this already happened, run `gbrain files restore <dir>`, then `gbrain sync --source <id> --full`. If you already ran `gbrain files clean`, copy the notes back from Git history or your storage instead of using `files restore`. Every page comes back with its takes unless gbrain has already purged it, which can happen from 72 hours after its deletion.
- Check each note with `gbrain get <slug> --source <id>`, then commit the restored files. If a page is still missing, Git may be ignoring its file: run `git add -f <file>` and repeat the full sync. A note whose page was purged comes back as a new page, and takes saved only in the database are gone.
