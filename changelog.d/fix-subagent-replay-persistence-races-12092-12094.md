**Prevent concurrent subagent replays from executing non-idempotent tools twice or publishing stale tool failures over completed ledger rows.**

### Fixed
- Returned atomic claim ownership from `persistToolExecPending` using `RETURNING id` with slot inspection so concurrent gateway replay, direct replay, and oneshot plan banking stop before dispatch on conflict while keeping previously recorded idempotent pending work resumable (#12092).
- Returned authoritative settled row status and committed output from `persistToolExecFailed` (with outer Read Committed `status <> 'complete'` guards on both completion and failure updates) so stale replay workers and oneshot recovery render the committed result without an error flag instead of contradicting the ledger in `subagent_messages` or `written_refs` (#12094).
- Added dual-topology PGLite and Postgres regression tests covering concurrent non-idempotent replay, different-length oneshot plan banking, stale failure after completion, and Postgres Read Committed row-lock interleaving.
