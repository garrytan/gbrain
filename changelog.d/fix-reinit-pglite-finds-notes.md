---
important: data-loss
---
**`gbrain reinit-pglite` no longer replaces a brain that still works, and it no longer says your notes are back when the new brain is empty.**

### Changed
- If the brain can still be read, the command changes nothing. It names `gbrain migrate embeddings`, which changes the embedding model or width and keeps every page, fact and rule.
- If the brain can't be read, the command moves it to `brain.pglite.bak`, starts an empty one and exits 1. It never deletes the old brain, and it prints the full path and a command that puts it back.
- Nothing is imported automatically. The new brain doesn't know what you purged or which files your rules kept out, so the command warns you about that first. Then it lists the note folders it could still find and the commands to add them. A folder that isn't a Git checkout yet, or that has the brain or your gbrain config inside it, is left out of those commands with the reason, because a sync would commit every file in it to Git. `--no-sync` is still accepted and does nothing.
- An archive from `gbrain backup create` that lies next to the brain or in your home folder is offered first.

### Fixed
- `--json` reported `synced: true` for an empty brain (#13323). It now prints one document with `synced: false`, the reason and the next steps.
- The way back restores your config file too, and it stops with an error instead of putting the old brain in the wrong place.
- An embedding width the model doesn't have is refused before you're asked to approve.

If an earlier rebuild left your brain empty, add your folders again with `gbrain sources set-path default <folder>` (and `gbrain sources add <id> --path <folder>` for the others), then run `gbrain sync --all`. Pages you purged come back if their files are still there. Pages and facts that were only in the database are still in `brain.pglite.bak`.
