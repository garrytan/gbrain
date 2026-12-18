**On PGLite a date-only timestamp is now midnight UTC, as on Postgres, whatever the computer's time zone.**

### Fixed
- **Date-only `timestamptz` parameters on PGLite outside UTC** — postgres.js sends a `YYYY-MM-DD` string bound to a `timestamptz` parameter as midnight UTC, but PGLite let the server read it as midnight in the session zone, which PGLite takes from the computer. In Tokyo every take resolved with `takes_resolve` was stored on the previous day; in Los Angeles an ontology value confirmed by a second source on the same day became a new observation and, once the value changed, a conflict Postgres does not report. PGLite now sends such a string as midnight UTC; every other value is unchanged.
