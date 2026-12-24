**`gbrain sync` beside an open agent session now finishes the job: all links are made, and facts gbrain promised to save are saved.**

### Fixed
- The first sync of a large folder while `gbrain serve` was open left most notes without links (3 made of 600 in one run) and named only a few of them. It now makes them all. A sync that runs out of time says how many pages are left, and the next `gbrain sync` goes on with them.
- The same sync skipped its last steps. A fact refused with `pending_import` ("do not save it again") stayed out for up to a day, as did repairs of a stray `slug:` line and duplicate decisions made on another machine. They now happen at the end of the sync, with or without an open session.
- `gbrain sources refresh` could forget links that were left to make when another refresh was running or the step failed. The next sync now makes them.
- A paused sync keeps to its setting. With `sync.admission` set to `imports_only`, a sync could still delete a page that was an exact duplicate of another (kept 72 hours, `gbrain restore` brings it back). With `classify_only`, it still saved refused facts and applied duplicate decisions. Neither happens now until you set it back to `normal`.
