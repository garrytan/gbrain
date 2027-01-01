---
important: data-loss
---
**GBrain tells you when a file comes in without most of its Timeline, with the command that brings the page back.**

<!-- behavior-change: timeline_cut_by_file -->

### Added
- **A sync says when a file took most of a page's Timeline away**, for example because an agent read only the start of a long page and wrote that back. The file still counts. The notice names the page, how many entries went, and the `gbrain revert` command that puts the page back as it was. It appears when at least ten entries are gone and fewer than half are left, so ordinary edits say nothing. `gbrain doctor` names the page for 30 days while its Timeline is still that short. On a read-only mirror it says that the file itself stays short, and for a page over 1 MiB, which `revert` can't restore yet, to put the file from before back. Managed sources only; not for files over 24 MiB.
- **A `gbrain put` that removes Timeline entries answers with the same command** (`timeline_rows_removed.bring_back`).
