**OpenClaw keeps core memory when several sessions start at once and their messages mention people.**

### Fixed
- Looking up the people and pages your message names is much faster on a large Postgres brain. The last-name part used to load every person page to check who may read it, and only then looked at the name. It now finds the names first, through indexes that already exist, and returns the same pages. In our test brain with 27,000 person pages and a message with 12 names, the lookup went from about 280 ms to 5 ms. `gbrain serve` uses the same lookup.
- In the OpenClaw plugin, a lookup that reaches its 1.5-second limit is now ended by Postgres. It used to keep running and hold one of the plugin's four connections, so core memory waited for a free one, missed its own limit and was left out of the turn ("core memory fetch timed out" in the log).
