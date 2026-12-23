---
important: data-loss
---
**A push or pull no longer drops your edit when another computer made the same edit elsewhere in the file.**

### Fixed
- `gbrain git commit-push` and `--pull` could drop a local edit from the remote and from your own file, and still report success. It happened when another computer had pushed the same edit in another place of that file, such as the same box ticked under another day of a list. gbrain took your commit for a copy of theirs. Now a commit is left out of a merge only when it makes the same change in the same place. This also holds for `gbrain sources git-reconcile`, `gbrain sources refresh` and the Git backup of a managed brain. (#14161)
- One remote commit now stands for one of yours. A page that both computers closed, and that you then opened and closed again, stays closed. (#14161)
- When gbrain can't tell whether the remote already has your commit and the result depends on it, it now stops with `integrate_conflict` and changes nothing. (#14161)
- An edit that another computer took over from you and then reverted no longer comes back when you edited the next line since. The push stops as a conflict. (#14161)
- Two different indentations of one line are now reported as a conflict instead of keeping the remote's without a word. (#14161)

**Edits already lost:** they are still in the Git history. [Edits a merge left out](docs/guides/shared-checkout-git.md#edits-a-merge-left-out) has a command that lists them.

With a Git older than 2.38, two edits in one file still stop as a conflict, as before.

<!-- behavior-change: same_edit_elsewhere_kept_14161 -->

Contributed by @DaCal90
