---
important: data-loss
---
**`gbrain sources reclone` no longer deletes work that exists only in the old checkout.**

### Fixed
- `gbrain sources reclone` replaces the checkout of a source with a fresh clone. It deleted everything in the old folder that wasn't in the pushed files, without asking: pages gbrain had written but nobody had committed, other files not in Git, staged content, stashes, branches and tags the remote doesn't have, and the history of linked working copies. It now refuses and names them, and `--dry-run` does the same. Something saved while the clone runs is kept too. (#13737)
- When gbrain offers this command after the remote history was rewritten, the question now says what the command deletes and when it refuses. (#13737)

**What to do:** commit and push what should stay, or move it out of the folder, then run the command again. Files that Git ignores, such as `.env`, are still deleted, so copy them first. A folder an earlier version replaced can't be brought back by gbrain. If one of its pages is still in the brain (`gbrain get <slug>`), `gbrain repair file-drift --source <id> --slug <slug> --prefer database` previews writing its file again.

**Not fixed yet:** commits that only `git reflog` still shows, or that this branch has but whose files are the same as the remote's, are deleted with the old checkout, and so is a file saved there in the instant it is deleted. Neither is worse than before. Close editors on that folder first.

<!-- behavior-change: reclone_keeps_local_work_13737 -->

Contributed by @DaCal90
