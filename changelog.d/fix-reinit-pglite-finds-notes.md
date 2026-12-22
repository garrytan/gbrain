---
important: data-loss
---
**`gbrain reinit-pglite` now finds your note folders again and imports them, or tells you what it couldn't bring back.**

### Fixed
- The rebuild reads which folders the old brain knew, registers them again with their settings (exclude rules and visibility included) and imports each one. Before, it left an empty brain, pointed the default source at a new empty folder, and reported `synced: true` (#13323).
- If a folder is missing or doesn't import whole, or the old brain can't be read, the command says so, prints the next commands and exits 1. An unreadable brain registers no folder, because a guess could import the wrong files.
- Connector sources, folders with their own access rules or approval, and archived sources are listed instead of being dropped silently.
- `--json` now carries `sources`, `not_added`, `rollback` and, when it applies, `embeddings_pending`; `synced` is true only when every folder was imported.
- The printed rollback command moves the new brain aside first. The old one would have put the backup inside the new brain's folder.

If an earlier rebuild left your brain empty, add your folders again with `gbrain sources set-path default <folder>` (and `gbrain sources add <id> --path <folder>` for the others), then run `gbrain sync --all`. Pages and facts that were only in the database are still in `brain.pglite.bak`.
