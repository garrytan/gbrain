---
important: data-loss
---
**Sync leaves a file you took out of Git out of your checkout, keeps every `db_only` folder out of Git, and leaves attachments on their page.**

<!-- behavior-change: full_sync_and_db_only_folders -->

### Fixed
- `gbrain sync --full` writes a page back to disk only when its file was never committed. When the last synced commit is in none of the checkout's branches (rewritten history, another repository, or commits you haven't pulled yet), it writes nothing, keeps those pages in the database and names them. You can still edit and delete those pages with `gbrain`. If a file comes back, the next sync links its page to it again, with the file's text; an edit you saved meanwhile stays in the page's history.
- `gbrain sync --full` also recognizes a committed file with a quote mark in its name, or one that a merge commit added. After `git rm` it no longer writes such a file back.
- After a sync, the `.gitignore` lines for `storage.db_only` also come from the `gbrain.yml` in the source's own folder, such as `brain/gbrain.yml`, not only from the one at the Git root. A folder written as `./drafts` or `/drafts` is the same as `drafts/`.
- With image pages on, a synced image no longer takes over an attachment already stored at the same path, on another page, in another source or on no page. The attachment stays where it is, and purging the image page leaves the attached file alone.

Contributed by @DaCal90
