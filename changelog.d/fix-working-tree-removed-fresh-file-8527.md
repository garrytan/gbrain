---
bump: patch
---

**With `sync.include_working_tree` on, `gbrain sync` now notices when an uncommitted file is deleted right after it was imported.**

### Fixed
- If the file was less than two seconds old when a sync imported it and was then deleted, the next sync said everything was up to date and the file's missing state wasn't recorded. The page is still kept, and the sync now records that its file is gone, as it does for older files (#8527).
