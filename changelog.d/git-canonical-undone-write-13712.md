**On a source where Git decides, reverting an agent's edit in Git now also takes it out of the brain.**

### Fixed
- When you undid an agent's edit with `git revert`, `gbrain sync` reported success, but the page kept the undone text and then refused every write with `source_changed`. The page now follows the commit and takes writes again. A page that is already stuck this way is fixed by the first `gbrain sync` after the upgrade. Contributed by @DaCal90 (#13712).
- The page also follows when you take the edit's commit away with `git reset`, or check out an older commit. The undone text stays in `gbrain history <slug>`.
- This includes an edit that made a page private: revert it in Git, and the page is open again, as its file says.

This only affects sources switched with `gbrain sources canonical <id> --to git` or added with `gbrain sources host-repo`.
