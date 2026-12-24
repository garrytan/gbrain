**On Postgres, asking what was true on a date no longer leaves memory behind, and a day you name starts at midnight UTC whatever time zone the database has.**

### Fixed
- `get_links`, `get_backlinks`, graph walks and search with `as_of` or `during` keep the same prepared statements whatever date they name. Before, every new date left its own statements on the database connection, about 19 KB each for the link reads, so a long-running `gbrain serve` grew with every date asked about. Reported by @DaCal90 (#12516).
- `get_stats --since` and `chronicle-backfill --since` start a day at midnight UTC, as search does. Before, they used the time zone of the database session: in Los Angeles they missed the first hours of that UTC day, in Tokyo they counted the evening before. A timestamp without a zone in `get_stats --since` is read as UTC too. Reported by @DaCal90 (#12809).
- The same time zone mistake is gone from the 30-day window of the proactive brief, the 7-day extraction counts in `gbrain doctor`, `gbrain extract status` and `gbrain extract --explain`, and the preview of relations that allow only one current value.
