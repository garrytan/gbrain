**Date filters on `entity_timeline` and daily windows on `find_anomalies` now use UTC across every timezone.**

### Fixed
- **UTC bare-date bounds on `entity_timeline` and `find_anomalies`** — Bare `YYYY-MM-DD` bounds in `entity_timeline` (`after` and `before`) and `find_anomalies` (`since` target window and baseline day buckets) now evaluate in UTC instead of the host or database session timezone on both PGLite and Postgres, preventing day-dated facts from shifting by a day and keeping anomaly counts consistent outside UTC.
