---
important: data-loss
---
**A note renamed over another note takes along everything gbrain knows about it.**

### Fixed
- When you or Git renamed a file over the file of another page, sync only saw one page changed and one deleted. Predictions, open loops, saved versions and the facts that stood only on the deleted page stayed there and were erased with it 72 hours later. Sync now sees the rename when the file's content is the same, and both pages become one. (#13241)
- Nothing moves when the two pages have different readers, now also on a source without managed writes, or when the page at the new name was changed apart from its file. The old page then keeps its records past the cleanup, and the sync result names the pair (`access_differs` or `target_differs`).
