---
important: data-loss
---
**On the Rust engine, a fact and the one that replaces it no longer both disappear when Git has another edit of the same lines.**

### Fixed
- When a new fact replaces one on another page, and one of the two pages is in a `storage.db_only` folder, Git gets one page and the other stays on this machine. If somebody had edited the same lines in Git, only Git's part waited to be merged. `recall` then gave neither fact, or both as current, also after `cancel_write_request`. Now both pages are as they were before the save until somebody merges it, and stay so when it's cancelled. `get_write_request` and `list_write_conflicts` show both pages. That also holds if the new fact was itself replaced meanwhile by one on the other page, or was the first on its page and others came after it. What was forgotten stays forgotten.
- A page can be in Git from before its folder was listed under `storage.db_only`. When you `forget` a fact on it, Git now hears of that, so another brain on the same repository stops giving the fact. Git gets no words that it didn't have.
- When a fact on such a page is replaced, the answer of `remember` has a notice, `still_current_in_git`: Git's older text still says that the old fact is current, and how to end it there.
- The same holds if the folder is listed between the `forget` and its commit while another save of the same page waits.
- When a fact on another page takes its place, the old fact's row says `superseded by a fact on another page`, without that page's name. `recall` finds the new one.
- `gbrain pages move` could stop for good, with both sources, if a page from a copied brain moved to a source where many files waited. It goes on now.

Reported by @DaCal90.
