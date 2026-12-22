---
bump: patch
important: data-loss
---
**A note saved as Windows-1252 or Latin-1 keeps its bytes. gbrain no longer overwrites it with replacement characters.**

<!-- behavior-change: non_utf8_file_kept_11623 -->

### Fixed
- **Files that are not UTF-8 are never rewritten (#11623).** gbrain reads each byte that is not UTF-8 as U+FFFD, and the page stores that text, so the file and the page compared equal and the next tag, fact, timeline entry, take, append or page save wrote the replacement characters over the user's file. Every writer now checks the file's bytes before it starts and again right before it replaces the file, so a save in another encoding while the write runs is kept too. A coordinated write is refused with `source_changed`, reason `file_not_utf8`, and neither copy changes. On a brain without managed persistence the change is kept in the database where that writer already allows it, and the file is skipped with a warning.
- **Import and the fixers leave such files alone.** `gbrain import` on a managed brain skips the file and imports the rest, whatever its size, and it does not replace such a file with one from another folder. Google, GitHub and API connectors hold the one item and import the others, and a removal whose commit fails puts the file's own bytes back. `gbrain repair url-clone-fences` leaves the file when the checkout or HEAD holds such bytes. `gbrain lint --fix`, `gbrain frontmatter validate --fix` and `generate --fix`, and `gbrain backlinks fix` report it and change nothing. `gbrain takes revisit` opens the file without adding its marker. `gbrain dedupe auto --apply` leaves both pages of a pair alone when either file is not UTF-8; in a Git checkout it rewrote the whole page before. The maintenance cycle no longer merges a duplicate page into another page, and removes its file, when that file is not UTF-8.
- **Sync of a Git checkout still indexes the file and never rewrites it.** Sync of a plain directory on a managed brain skips the file, names it on every run until it is saved as UTF-8, and finishes, so the other files in the folder keep syncing. A page that carries a database-only tag no longer holds such a file as `worktree_dirty`. To write to the page again, save the file as UTF-8 and run `gbrain sync --source <source>`.
