**A search with `--since` or `--until` finds its pages through the date index, so a narrow filter takes a fraction of a second on a large brain.**

### Fixed
- On a large Postgres brain, a search with `since` or `until` read the whole pages table, once for each search step. On a slow disk it ran into the 8-second limit, and asking the same again was no faster. The filter now matches the date index every brain already has. On a made-up brain of 600,000 notes with little memory and a slow disk, a filter that keeps 1.5% of the notes took 10.8 seconds and now takes 0.2, except for the first few searches after a restart. With enough memory it went from 0.97 to 0.23 seconds. Results are the same or more exact. No migration, no new setting.
