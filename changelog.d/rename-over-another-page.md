---
important: data-loss
---
**A note renamed over another note takes along everything gbrain knows about it.**

### Fixed
- When you or Git renamed a file over the file of another page, sync only saw one page changed and one deleted. Predictions, open loops, saved versions and the facts that stood only on the deleted page stayed there and were erased with it 72 hours later. Sync now sees the rename when the file's content is the same, and both pages become one. (#13241)
- Nothing moves when the two pages have different readers, now also on a source without managed writes. With managed writes nothing moves either when sync did not import the file at the new name, or when more than one file or old page has that text. The old page then keeps its records past the cleanup, and the sync result names the pair (`access_differs`, `target_not_imported` or `several_files`).
- When the file is renamed back, the records go home to the page that comes back. After a `git revert`, which brings both files back, they stay on the page they joined. An ordinary rename now also takes open loops, proposed predictions, unread edit notices and the evidence of saved answers to the page's new name.
