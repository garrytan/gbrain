**`gbrain sync` beside an open agent session now finishes the job: all links are made, and facts gbrain promised to save are saved.**

### Fixed
- The first sync of a large folder while `gbrain serve` was open left most notes without links (3 made of 600 in one run) and named only a few of them. It now makes them all. A sync that runs out of time says how many pages are left, and the next `gbrain sync` goes on with them.
- The same sync skipped its last steps. A fact refused with `pending_import` ("do not save it again") stayed out for up to a day, as did repairs of a stray `slug:` line and duplicate decisions made on another machine. They now happen at the end of the sync, with or without an open session.
