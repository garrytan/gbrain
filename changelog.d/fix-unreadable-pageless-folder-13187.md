---
important: regression
---
**A folder gbrain may not open and does not need, such as `lost+found` or an ignored database folder, no longer stops `gbrain sync` for good.**

### Fixed
- `gbrain sync` on a brain without managed persistence finishes, records its commit and saves links and timelines when the checkout holds an unreadable folder that holds no pages. Since v0.60.857.0 (first and full syncs) and v0.60.872.0 (later syncs) every run ended `partial`. Two kinds of folder qualify, the system's own `lost+found` at the root of a volume (owned by the system and closed to every other account), and one that Git ignores under both the repository's rules and your own Git settings. Git must have nothing committed or staged inside it, and no live page may come from it. A folder with a backslash or a control character in its name never qualifies. Each run names the skipped folder on stderr. (#13187)
- `gbrain dream`, `gbrain check-backlinks` and `gbrain extract --source fs` go on beside such a folder instead of failing with `EACCES`. The backlinks step of `gbrain dream` also goes on beside an unreadable folder kept out with `sync.exclude`. (#13187)
- `gbrain sources add` goes on beside the system's own `lost+found`. It still refuses any other folder it cannot open, because another brain's checkout could be inside, and now names the folder and what to do. That includes the folders Windows and macOS keep on a disk. A remote page write that meets the same refusal is not told the folder's name. (#13187)
- Any other unreadable folder still stops the sync, so no page or link behind it is lost. That includes an ignored folder with a committed file and one a page was imported from. The message names the folder and now gives both ways out, access for this account or, for a folder without notes, `sync.exclude`. (#13187)
