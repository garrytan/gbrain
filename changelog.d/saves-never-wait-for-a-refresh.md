**A save no longer waits minutes while its source takes in new commits.**

### Fixed
- `gbrain sources refresh` held every save to the source, and to every other source in the same checkout, until all new files were imported, which could take minutes. Saves now wait only while the refresh finishes queued writes and moves the checkout forward. They then go through beside the import, as they do beside a plain `gbrain sync`.
- With `persistence.refresh_barrier` off, saves are refused `worktree_refreshing` only during that first part, and the time they are told to retry after is how long that part usually takes, not the whole refresh. Reported by @DaCal90.
- A save that waited behind a refresh, and whose file the new commits changed, ends `revision_conflict` right away instead of after the import. Nothing is overwritten.
- The answer to a pending save says first that the save is recorded, that nobody needs to save it again, and that it can still be refused, so its result is worth a look before anyone calls it saved.
- If someone resets the checkout during the import, `gbrain sources refresh <id> --resume` waits up to 30 seconds for running and queued saves and running Git work before it holds saves for recovery, so no save lands on a checkout that still needs a person. If they don't pause, it changes nothing and answers `refresh_in_progress`.
- A fact an agent saves while the refresh is importing a change to that person's page is now written to the page when the refresh ends. Until now only `gbrain sync` did that. Reported by @DaCal90.
- A fact saved again after an import is saved as it was first meant: a default visibility follows the page, and a fact kept on a member's own page tells the caller to save it again instead of promising to do it.
- If someone resets the checkout after an interrupted refresh, `--abandon` and `--resume` now also notice pages saved during its import. With Git durability on, they refuse and name the commit that holds those pages instead of leaving them without their file. Reported by @DaCal90.
- When saves were made after an interrupted refresh began, its recovery text names a `git merge` that keeps them, and no longer a `git reset --hard` that could discard their files. Reported by @DaCal90.
- While a refresh imports, `gbrain sync status` says commits are waiting and to ask again, instead of `synced` or a second sync. The `revision_conflict` of a save that waited says when reading the page again helps. Reported by @DaCal90.
- `get_write_request` for a fact that was refused and then saved after the import says so, with the request and page that hold it (`saved_by`). Reported by @DaCal90.
- `gbrain sources writer status --json` and `gbrain doctor` say whether a running refresh still holds writes (`holds_writes`).

<!-- behavior-change: saves_beside_refresh_import_gbra2454 -->
