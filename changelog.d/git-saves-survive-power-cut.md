**A power cut right after a save can no longer leave your brain's Git repository broken.**

### Fixed
- Git doesn't write a new commit safely to disk unless it's told to. If the machine lost power within seconds of a save, the branch could point at a commit whose files were empty, and Git refused to work with the repository. GBrain now tells Git to write everything to disk before each step ends (`core.fsync=all`), for its own commits, merges and pulls. Your own `git` commands and your Git settings don't change.

This needs Git 2.36 or newer; an older Git ignores the setting. Repositories that were damaged before aren't repaired.
