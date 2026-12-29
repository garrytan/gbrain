---
important: data-loss
---
**A fact you corrected stays corrected, and a note that still contains a sentence you purged keeps its new facts.**

### Fixed
- When you replaced a fact (`remember` with `replaces`) and later edited the note it came from, automatic extraction saved the old fact again beside your correction. It now leaves the old one out while your correction holds. Another note that says it, a later date in the same note, or your own `remember` still saves it.
- On a managed brain, when automatic extraction found a purged claim next to new ones about the same person or company, GBrain refused them all, after the model call was paid. It now leaves out the purged claim and saves the others, as it already did for a forgotten claim and on brains without managed writes. A purged claim still can't be saved again, and `remember` still refuses it.
- The result counts what was left out as `withdrawn_skipped`. Facts already lost this way are read again the next time the note changes.
