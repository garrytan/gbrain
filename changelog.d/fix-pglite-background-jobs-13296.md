**On a brain without Postgres, GBrain now reads new mail for promises and turns captures sent to `/ingest` into pages. Both used to be queued and never run.**

### Fixed
- **Promises in new mail reach `gbrain waiting` on PGLite.** `gbrain serve` and the dream cycle read them with your chat model, within about 20 minutes on a quiet serve. Without a chat model key the mail waits, and GBrain says so once. (#13296)
- **A capture sent to `/ingest` on PGLite becomes a page right after it is accepted.** If serve stops first, it writes the page at its next start. Before, the sender got `202`, no page appeared, and after 50 captures every new one was refused. `gbrain serve --http` never puts a capture left from before over a page you changed or deleted since; it becomes a page next to it. (#13296)

### Added
- **`gbrain loops read-older`** checks the mail your PGLite brain never read. It says how many threads and about how much it costs, and starts after your yes. Nothing older is read by itself.

### Things to watch
- **`gbrain serve` on PGLite now makes paid calls for new mail,** one per changed thread and at most $2.00 a day with your chat model. `gbrain config set loops.extraction_enabled false` turns that off, and `loops.extraction_max_usd_per_day` changes the amount.

<!-- behavior-change: pglite_mail_and_captures_run_13296 -->
