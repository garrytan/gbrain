**`get_stats --since` and `chronicle-backfill --since` now start the day at UTC midnight, whatever the database session's time zone.**

### Fixed
- **A `since` day outside UTC** — `get_stats` and `chronicle-backfill` let SQL turn a bare `YYYY-MM-DD` `since` into an instant in the database session's time zone: the computer's offset on PGLite, the server's `timezone` on Postgres. In Los Angeles both skipped the pages of that day's first UTC hours; in Tokyo they took the evening before. The day now starts at its UTC midnight, as search and the `entity_timeline` and `find_anomalies` day filters already read it.
