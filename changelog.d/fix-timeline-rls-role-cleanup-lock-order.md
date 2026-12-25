**The timeline row-level-security test takes its table locks before dropping the reader role.**

### Fixed
- `test/timeline-save-matches-get-timeline.test.ts` cleaned up the temporary reader role with `DROP OWNED BY`, which updates every table's `pg_class` row and then locks the tables; autovacuum holds a table lock and then wants that row, so the two could deadlock. The test now locks every table first inside a transaction, the same order the facts policy test uses.
