---
important: data-loss
---
**`gbrain migrate` no longer switches to an incomplete or outdated brain after an interrupted run.**

### Fixed
- **An interrupted migration checks both brains before it continues.** When you ran it again, it skipped every page the first run had copied, even if the target was gone by then or you had edited or deleted the page since. If the target is empty, it now copies everything. If a copied page changed on either side, or the target holds a page, fact, link or muted sender of its own, it refuses, says why and leaves both brains as they are. Run it with `--force` to empty the target and start over.
- **The switch waits until the target matches your brain.** If something adds, edits or deletes a page during the copy, your current brain stays the active one. It also stays active if the target still has a setting that the migration copied earlier and you have since removed from your brain. `--force` empties the target's pages but keeps its settings. If an older gbrain version started the copy, move to an empty target instead.
- **A refused attachment names the setting that blocks it.** Before, the message only said that some setting on the target differed.
