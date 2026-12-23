**On a git-canonical source, reverting an agent's edit in Git now takes it out of the brain too, and sync leaves a page alone that you just made private.**

### Fixed

- When you undid an agent's edit with `git revert`, `gbrain sync` reported success, but the page kept the undone text and then refused every write with `source_changed`. The page now follows the commit and takes writes again. If the file still has uncommitted text, the page waits until you put the file back. A page that is already stuck this way is fixed by the first `gbrain sync` after the upgrade. This includes an edit that made a page private or narrowed its readers: revert it in Git, and the page is open again. After a `git reset` the page keeps the edit, as before: the history no longer shows that there was one. Use `git revert`, or commit the file with a new change. (#13712)
- Sync no longer overwrites a page that was closed while it was starting. A file committed at the path of a private page is now held, and the page keeps its text. `gbrain sources status` says what to do: remove the file and commit. If a private page has gone missing, `gbrain history <slug>` lists its versions and `gbrain revert <slug> <version id>` brings the private one back. gbrain's automatic purge keeps such a page; only `gbrain pages purge-deleted` removes it. Don't use `gbrain restore` for it, because that brings back the older version.

Both only affect sources switched with `gbrain sources canonical <id> --to git` or added with `gbrain sources host-repo`.

Contributed by @DaCal90.
