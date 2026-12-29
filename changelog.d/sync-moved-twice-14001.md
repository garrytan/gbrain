**A note moved in a commit and again on disk keeps its page.**

### Fixed
- `gbrain sync --working-tree` deleted the page of a note that you had moved in a commit and moved once more without committing, and made a new page for it. It now follows both moves. (#14001)
