---
important: data-loss
---
**`gbrain reinit-pglite` now finds your note folders again and imports them, or tells you what it couldn't bring back.**

### Fixed
- The rebuild reads which folders the old brain knew, registers them again with their settings (exclude rules and visibility included) and imports each one. Before, it left an empty brain, pointed the default source at a new empty folder, and reported `synced: true` (#13323).
- If a folder is missing or doesn't import whole, or the old brain can't be read, the command says so, prints the next commands and exits 1. An unreadable brain registers no folder, because a guess could import the wrong files.
- A folder that was a Git checkout and no longer is stays refused, in the rebuild and in later syncs, because importing it would bring in files Git ignored. Once the checkout is back, `gbrain sync --source <id>` reads all of it.
- Pages you purged and facts you withdrew stay out, even when their files are still in the folder.
- A brain with members, access rules or owner-only marks is refused before anything moves, because a rebuild would lose them. Use `gbrain migrate embeddings` to change the model and keep everything.
- Connector sources, sources without a folder and archived sources are listed instead of being dropped silently.
- Without an embedding key, or when all folders together would cost more than `sync.cost_gate_min_usd`, the notes are imported and `gbrain embed --stale` is named as the next step.
- `--json` now prints one document, and it carries `sources`, `not_added`, `rollback` and, when it applies, `embeddings_pending`; `synced` is true only when every folder was imported.
- The printed rollback command works whether or not the new brain was created, and it restores your config file too. The old one would have put the backup inside the new brain's folder.
- An embedding width the model doesn't have is refused before you're asked to approve.

If an earlier rebuild left your brain empty, add your folders again with `gbrain sources set-path default <folder>` (and `gbrain sources add <id> --path <folder>` for the others), then run `gbrain sync --all`. Pages and facts that were only in the database are still in `brain.pglite.bak`.
