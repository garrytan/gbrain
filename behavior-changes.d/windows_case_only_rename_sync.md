---
kind: fix
---
On Windows, managed sync now treats a case-only rename of a note as the same page and records the new spelling, instead of holding the file as a concurrent write that needs a manual reconcile and retry-held. Windows looks pages up by origin without regard to case, and the identity check now folds case the same way, but only for the page the sync entry expects. A different page, several pages, or a path that differs by more than case are still refused. Linux and macOS are unchanged.
