**Deleting a page no longer takes live pages with it when the nightly cleanup erases it.** People, companies, notes and saved answers made from that page stay. If an earlier cleanup hid some, `gbrain repair hidden-derived-pages` shows them, then brings them back.

**On a large Postgres brain, the first search for a common word now brings keyword results instead of losing them.** Search and sync also read far less from the database. We tested on made-up brains of about 350,000 pages: a first search with nothing in memory can still take 10 to 20 seconds.

**Notes you add to a Gmail, Slack or GitHub page stay when the source updates it, and `--dry-run` no longer runs the real command.** Contact, meeting and iMessage pages keep your notes too. Purging a fact now deletes only what you were shown.

**Less paid work is bought twice, and every paid step can be turned off by name.** Some cases are left: see the known issues.

**After upgrading, restart `gbrain serve` if it runs all the time.** If your brain was built with `GBRAIN_FTS_LANGUAGE` and a process without it wrote to it, rebuild once, for example `GBRAIN_FTS_LANGUAGE=portuguese gbrain reindex-search-vector --yes`. If you come from v0.60.886.0 or older, also read "Before you upgrade" under v0.60.887.0.
