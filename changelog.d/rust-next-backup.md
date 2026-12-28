**The opt-in Rust engine can back a brain up to one small file, and make it again on another machine.**

### Added
- `gbrain-engine backup <dir> --to <file>` writes everything that the brain's Git repositories don't have, also while the brain is in use: private pages, saves that wait for Git, who is in, and what was purged. `gbrain-engine restore <dir> --from <file> --columns <json> --sources <file>` makes the brain again from that file and the repositories. Embeddings aren't in it. What else doesn't come back is in `docs/reference/engines-internals.md`.

### Fixed
- When the engine finds a brain without its log, or a repository that isn't where the list says, the message names the command or the folder.
