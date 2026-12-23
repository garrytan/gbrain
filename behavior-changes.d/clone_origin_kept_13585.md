---
kind: fix
---
gbrain keeps the clone of a source added by URL when its origin address was changed or removed. Before, gbrain sources restore replaced that clone and deleted commits that were not pushed, stashes and uncommitted edits. gbrain sync now accepts a clone when a Git insteadOf rule rewrites its address, and when it refuses a clone it prints the git remote command that repairs it. If sync told you to remove a source and add it again, do not do that: it deletes the source's pages and facts. Run gbrain sync again to see the repair. When gbrain clones a source again and the old folder still held files, they are now kept beside the new clone.
