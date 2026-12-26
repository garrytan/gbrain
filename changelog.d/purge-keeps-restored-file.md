---
important: data-loss
---
**The cleanup of deleted pages after 72 hours no longer deletes a file you put back from Git (#13019).**

<!-- behavior-change: purge_keeps_restored_file_13019 -->

### Fixed
- When an agent or the dream cycle deletes a page, its file goes too. If you put that file back and hadn't committed it yet, the cleanup deleted it again. If the agent had sent the same delete twice, even a committed file was removed. Now the file stays and only the deleted page's record goes. Once you commit the file, sync asks before it brings the page back, as before.
- The same holds for a file you removed in Git yourself and then put back. Once you commit it, sync brings its page back without asking.
- `gbrain delete <slug> --purge` still removes the file.

Contributed by @Masashi-Ono0611 (#13060).
