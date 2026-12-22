---
kind: fix
---
gbrain delete <slug> --purge no longer exits 0. It says page_deleted: true and status purged, then what is left: text_elsewhere is always incomplete, because this version can't prove that no other copy of the page's text exists. That is not a failed purge. Exit 19 is the normal end and means do not retry, exit 10 means queued work is still running, and exit 75 means trying again can help. A script that treats every code but 0 as a failure must accept 19. The answer names a file, a staged change or a last commit that still has the text and prints the Git command that clears it, and says so when Git could not be read. --status --continue no longer deletes attached files.
