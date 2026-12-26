---
important: data-loss
---
**Updating a Git checkout no longer overwrites a local file that `.gitignore` covers.**

<!-- behavior-change: keep_ignored_files -->

### Fixed
- **What was wrong:** if a file on your machine was ignored by Git, and someone else committed a file at the same path, the next update replaced yours with theirs and reported success. Git has no copy of an ignored file, so yours was gone. In a sparse checkout, where Git keeps only the folders you picked, the same happened to a file that was new and not ignored. Files Git tracks were never affected.
- **Who is affected:** anyone whose checkout holds such a file and gets commits from elsewhere through `gbrain sync`, `gbrain git commit-push` (also with `--pull`), `gbrain sources refresh`, `gbrain sources reset-upstream`, the `scripts/brain-commit-push.sh` helper, or `gbrain upgrade` of a source clone.
- **What happens now:** your file stays as it is. The update stops, names the file and says to move or rename it. A commit you were pushing is still pushed. A file that already has the same content as the incoming one doesn't block anything.
- **How you see it:** `gbrain git commit-push` and `--pull` exit 27, and `--json` lists the files under `blocked_files`. `gbrain doctor`, `gbrain sources status` and `gbrain sync --json` keep showing a source that can't update (`upstream_blocked_local_files`) until the file is moved.
- **The helper script:** a copy in your repository uses the installed gbrain, so it is fixed with the upgrade. On a machine without gbrain the copy runs its own commands; run `gbrain sources harden <id>` once to write the new version.
- **Existing checkouts:** nothing changes until an incoming commit meets such a file. Then that update and every later one stops until you move the file. A file overwritten by an earlier version can't be brought back from Git; look in a backup of the machine.
