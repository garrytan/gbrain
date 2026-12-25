**The nightly sync speed check compares two commits on the same machine.**

### Changed
- The Sync freshness gate compared its times with fixed limits in milliseconds and failed whenever CI handed out a slower processor. It now also measures a fixed older commit in the same run and fails when the current code is more than 25% slower. The run takes about 45 minutes instead of 20.
