---
kind: fix
---
gbrain doctor now warns (uncommitted_sync_deletions, health unknown) when a brain has more soft-deleted pages than one run checks, 2,000. It used to say ok although a page whose file Git never held could be among the unchecked ones and be purged for good after the recovery window. The warning names the read-only preview command for the next part, gbrain repair uncommitted-deletions --source <id> --after <page id>.
