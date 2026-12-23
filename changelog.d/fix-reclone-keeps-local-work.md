---
important: data-loss
---
**`gbrain sources reclone` no longer deletes work that exists only in the old checkout.**

### Fixed
- `gbrain sources reclone` replaces the checkout of a source with a fresh clone. It deleted everything in the old folder that wasn't in the pushed files, without asking: pages gbrain had written but nobody had committed, other files not in Git, stashes, and commits on another branch. It now changes nothing and names them, and `--dry-run` does the same. Something saved while the clone runs is kept too. (#13737)
- When gbrain offers this command after the remote history was rewritten, the question now says what the command deletes. (#13737)

**What to do:** commit and push what should stay, or move it out of the folder, then run the command again. Files that Git ignores, such as `.env`, are still deleted, so copy them first. A folder an earlier version replaced can't be brought back by gbrain. If one of its pages is still in the brain (`gbrain get <slug>`), `gbrain repair file-drift --source <id> --slug <slug> --prefer database` previews writing its file again.

<!-- behavior-change: reclone_keeps_local_work_13737 -->

Contributed by @DaCal90
