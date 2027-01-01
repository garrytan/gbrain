---
kind: add
---
When a file comes in by sync without most of its page's Timeline (at least ten entries gone and fewer than half left), the sync now says so once, and gbrain doctor lists the page for 30 days while its Timeline is still that short. The file still counts; the notice names the gbrain revert command that brings the whole page back as it was before. On a read-only mirror, and for a page over 1 MiB, there is no such command: put the file from before back and sync. Run the command only after asking the user, because the Timeline may have been cut on purpose. A put_page that removes Timeline entries returns the same command under timeline_rows_removed.bring_back.
