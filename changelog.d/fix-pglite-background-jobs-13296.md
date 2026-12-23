**On a brain without Postgres, a capture sent to `/ingest` now becomes a page. It used to be accepted, queued and never written.**

### Fixed
- **A capture sent to `/ingest` on PGLite becomes a page right after it is accepted.** If serve stops first, it writes the page at its next start. Before, the sender got `202`, no page appeared, and after 50 captures every new one was refused. Captures waiting from before this update are written at the first start of `gbrain serve --http`. It never puts one of them over a page you changed or deleted since; it becomes a page next to it. (#13296)

<!-- behavior-change: pglite_captures_run_13296 -->
