**A write sent beside a nested transaction that rolls back is no longer undone.**

### Fixed
- On the PGLite and Postgres engines, a statement sent on a transaction while one of its nested transactions was open ran inside that nested transaction. When the nested transaction rolled back, the statement's acknowledged write (a page delete or a config delete, for example) was silently undone. This has been true since v0.51.0.0. The transaction now holds such a statement until the open nested transaction has released or rolled back. Statements made inside the nested transaction's own callback still go at once, and with no nested transaction open nothing waits.
- A nested transaction that waits for a later call on its enclosing transaction now hangs instead of losing a write. That pattern is unsupported. A statement held for more than 30 seconds logs one warning line that names the pattern.
- The transaction handle's `sql.file()` now returns the rows as a promise and sends the file's text through the same hold; it no longer returns the driver's query object.
