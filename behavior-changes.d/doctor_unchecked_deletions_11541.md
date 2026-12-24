---
kind: fix
---
gbrain doctor now warns (uncommitted_sync_deletions, health unknown) when a brain has more soft-deleted pages than one run checks, 2,000. It used to say ok although a page that a sync deleted and whose file Git never held could be among the unchecked ones. The automatic purge keeps such pages; gbrain pages purge-deleted --yes removes them for good, so look at the rest before you run it. The warning names the read-only preview command for the next part, gbrain repair uncommitted-deletions --source <id> --after <page id>.
