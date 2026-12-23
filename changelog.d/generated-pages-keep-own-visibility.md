**GBrain no longer makes pages private by itself. You decide which pages are private.**

<!-- behavior-change: pages_keep_own_visibility -->

### Changed

- A new saved `gbrain think` answer, automatic answer, drift report or brainstorm page has no `visibility` label, as before v0.60.883.0. Everyone you added to that brain or source can read it. Set `visibility: private` on a page that only its owner should read.
- `gbrain doctor --only atom_fence_rows` and `gbrain repair atom-fence-rows` cover atoms only again. The advice from v0.60.883.0 to look for pages, events and loops to hide with them no longer applies.

### Fixed

- A label stays when GBrain writes the page again. This covers a drift report on the same day, a repeated `gbrain think --save` and `gbrain brainstorm --resume`.
- A loop hidden with `gbrain loops hide <id>` stays hidden when GBrain reads its thread again and finds the same loop. If the quoted sentence changes, it can still come back as a new loop.

### What to do

Nothing that is private opens with this upgrade. To share a page that v0.60.883.0 made private, set `visibility: world` on it.
