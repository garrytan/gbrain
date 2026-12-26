**You can plug in your own spending limit.** GBrain asks a program of yours before every paid model call and tells it afterwards what was used.

### Added
- **`gbrain config set spend.hook '["/full/path/my-hook"]'`** runs that program before and after each paid call, for commands, `gbrain serve`, background jobs and guests. It gets one line of JSON: the feature, the model, the size, a price estimate and who asked, never your text. If it answers `{"stop":true,"reason":"..."}`, the call isn't made and the work waits: pages are still saved, search matches words, jobs try again later without using up an attempt. Chunk summaries already paid for are kept for the next try. A program that fails twice counts as "stop". Each machine needs its own setting. See [spend controls](docs/operations/spend-controls.md#your-own-spending-hook).
- `gbrain doctor` shows what is waiting because of the hook, and since when.

### Fixed
- **A spending limit no longer makes GBrain give up on a page.** A page whose fact extraction was ended five times by a limit was never read again, even after you raised the limit. That no longer counts against the page. Up to 25 pages already given up this way are read again on their own; for more, `gbrain doctor` and `gbrain facts retry-dead --list` show the number and what it costs, and `gbrain facts retry-dead --reset spending-limit` starts them (#13441).
- Facts that were already paid for are kept when only their embedding is stopped.

<!-- behavior-change: spend_hook_limit_stops_retry -->
