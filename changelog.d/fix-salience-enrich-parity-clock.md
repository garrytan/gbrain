**Keep the salience parity test independent of the wall clock.**

### Fixed
- Replaced a hardcoded year-2000 timestamp in the salience parity test with a fixed 10,000-day relative age so PGLite and Postgres score checks remain invariant across dates.
