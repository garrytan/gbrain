---
kind: fix
---
When a clone that holds only the newest commit lacks the commit a source was last synced at, for example because the clone was lost and made again, gbrain sync now fetches the repository's full history once and then deletes and renames pages as usual. Before, a note deleted or renamed upstream kept its old page, and in a clone gbrain writes to its file was written back with the advice to push it. When the history cannot be fetched or no longer holds that commit, sync keeps those pages, names them and writes no file for them. To clean up a brain where this already happened, remove the old notes git status lists as untracked in the clone, then run gbrain sync --source <id> --full.
