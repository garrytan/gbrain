---
important: data-loss
---
**On a brain without managed writes, `gbrain sync` keeps the pages of `storage.db_only` folders when their files leave Git.**

### Fixed
- `gbrain sync` deleted the pages of a folder listed under `storage.db_only` in `gbrain.yml` as soon as its files were taken out of Git, although their only copy was then in the database. It now keeps and names them, in every form of the command: plain, `--working-tree` and `--full`. A brain with managed writes already kept them. Until the purge, `gbrain restore <slug>` brings back a page deleted this way. (#13034)
- While `gbrain.yml` can't be read as written, such as one folder in two tiers, sync keeps every page whose file is gone, because any of them could be database-only. It says so; once the file is fixed, `gbrain sync --full` deletes the pages that aren't. (#13034)
- `gbrain doctor` no longer lists the kept pages as missing their file, and they no longer count toward the limit on how many pages one sync may delete. (#13034)

When a file is renamed out of such a folder and stays in Git, its page still moves with it, as on a managed brain.

<!-- behavior-change: classic_sync_keeps_db_only_pages_13034 -->

Contributed by @DaCal90
