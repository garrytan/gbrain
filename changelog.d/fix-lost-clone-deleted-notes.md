---
important: data-loss
---
**A note deleted or renamed upstream no longer comes back after gbrain's clone of the repository was lost and made again.**

### Fixed
- A clone that is made again held only the newest commit, so sync could not see what had changed upstream since its last run. A deleted note stayed in the brain, a renamed one got a second page, and in a clone gbrain writes to, both old files were written back with the advice to commit and push them. Whoever did that brought the deleted note back for everyone. gbrain now fetches the missing history first, and deletes and renames as usual. The same holds after `gbrain sources restore`, and for a clone you or a container made with `git clone --depth 1`. With nothing new upstream, no history is fetched. (#13778)
- When the history can't be fetched, or upstream rewrote it, sync keeps the pages, names them, says that it can't know whether they were deleted, and writes no file for them. A note that was renamed while the history was missing has two pages afterwards. Once the history is there, sync keeps the old one too, since only that one has what was saved on it, and names it. (#13778)
- `gbrain sync --full` on such a clone also fetches the history before it decides that a file was never committed. (#13778)
- `gbrain sync --full` deletes a page whose file is gone only when the commit last synced, or the newest one, holds that file, or when Git's history has the file with exactly the page's text. Before, any file of the same name was enough, also one from long ago or from another branch. Such a page is now kept and named. A page whose file was only in a commit that upstream took back stays in the brain, and no file is written. (#13778)
- When a file is deleted or renamed, or edited while it is left out of the sync, and its name only leads to a page that records no file, `gbrain sync` deletes or moves that page only if it holds the file's text. Otherwise it keeps and names the page, and imports a renamed file as its own page. When two such files lead to one page, the page follows the file it holds the text of. (#13778)

Not fixed yet: when a file is added upstream, or renamed, to the name of a page only the brain has, sync still replaces the page's text with the file's. The old text stays in `gbrain history <slug>` until the page itself is deleted for good. Copy it from there if you need it.

If this already happened to you, run `git status` in the clone: old notes that came back are listed there as untracked files. Remove the ones that were deleted upstream, then run `gbrain sync --source <id> --full`. If gbrain made the clone itself, `gbrain sync --source <id> --full` is enough. A page that was never committed is still kept.

<!-- behavior-change: lost_clone_fetches_history_13778 -->

Contributed by @DaCal90
