---
important: data-loss
---
**A full sync no longer deletes the page of a renamed note.**

### Fixed
- On a brain without managed writes, `gbrain sync --full` imported a renamed note as a new page and deleted the old one. The purge then removed its takes, grades, raw data, tags and identity record 72 hours later. A full sync now moves the page with everything saved on it, as an ordinary sync does. This includes `--include-gitignored` syncs and renames you haven't committed yet. (#13399)
- When a history rewrite removed the last synced commit, sync now moves a page to the one new file that has its text unchanged. If several new files have that text, it keeps the page, doesn't import those files and names them. Put the right file back at the page's old path, commit and sync again. (#13399)

On a full sync, a renamed file still gets a new page without the old one's records, as before, in four cases: it was edited too and a history rewrite removed the last synced commit; it's a code file and such a rewrite happened; it has no `id` and was moved without `git mv` or a commit; or Git couldn't read its index during that sync. The old page can be restored for 72 hours after sync deletes it. (#13399)
