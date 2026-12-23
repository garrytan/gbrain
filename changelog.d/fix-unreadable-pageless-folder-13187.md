---
important: regression
---
**A disk's own `lost+found` no longer stops `gbrain sync` for good, and a sync stopped by any other folder it cannot open now says how to go on.**

### Fixed
- `gbrain sync` on a brain without managed persistence finishes, records its commit and saves links and timelines when the checkout is the root of a volume with a `lost+found`. Since v0.60.857.0 (first and full syncs) and v0.60.872.0 (later syncs) every run there ended `partial`. The folder is skipped with a notice only when it is the one `mkfs` made for root on an ext2, ext3 or ext4 disk, is closed to every other account, and neither Git nor a saved page has anything in it. (#13187)
- `gbrain dream`, `gbrain check-backlinks` and `gbrain extract --source fs` go on beside such a `lost+found` instead of failing with `EACCES`. The backlinks step of `gbrain dream` also goes on beside an unreadable folder kept out with `sync.exclude`. (#13187)
- `gbrain sources add` goes on beside the same `lost+found`. It still refuses any other folder it cannot open, because another brain's checkout could be inside, and now names the folder and what to do. A remote page write that meets the same refusal is not told the folder's name. (#13187)

### Changed
- Any other unreadable folder still stops the sync, so no page or link behind it is lost. That includes a folder Git ignores, such as a database container's data. The message names the folder. It says to give this account access or, for a folder without notes, gives a `sync.exclude` pattern to copy. (#13187)
