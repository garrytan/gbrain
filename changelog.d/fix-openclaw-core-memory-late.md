**OpenClaw keeps core memory when the lookup of the people your message names is slow, and that lookup is faster.**

### Fixed
- In the OpenClaw plugin, a lookup that reaches its 1.5-second limit is now ended by Postgres. It used to keep running and hold one of the plugin's four connections, so core memory waited for a free one, missed its own limit and was left out of the turn ("core memory fetch timed out" in the log).
- Looking up the people and pages your message names costs less on a large Postgres brain and returns the same pages. In our test brain with 27,000 person pages and a message with 12 names, one lookup went from about 45 ms to 8 ms. If you turned the search by last name alone back on (`retrieval_reflex_surname_push`), it went from about 800 ms to 15 ms with 16 sessions at once: that search used to load every person page to check who may read it, and only then looked at the name. `gbrain serve` uses the same lookup.
