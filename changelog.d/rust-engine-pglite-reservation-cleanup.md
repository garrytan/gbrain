**Three ways a PGLite brain could lose a write, or keep one that was rolled back, while reporting success are now refused.**

### Fixed
- When a PGLite reserved-connection callback fails and its cleanup ROLLBACK also fails, statements that were already waiting for the connection are now refused with `pglite_reservation_cleanup_failed`. Before, a waiting COMMIT could save the failed callback's writes, and a waiting write could report success and then disappear when the brain closed.
- A reserved-connection callback that runs inside its caller's open transaction can no longer end or split that transaction. On PGLite, transaction control (BEGIN, START TRANSACTION, COMMIT, END, ROLLBACK, ABORT, SAVEPOINT, RELEASE and PREPARE TRANSACTION) sent on the reserved connection there, even behind comments, fail with the new error `pglite_reservation_caller_transaction`. This covers a raw BEGIN sent through the engine and `engine.transaction()`. Before, the callback's COMMIT could save writes that the caller then rolled back, and the callback's ROLLBACK could undo writes that the caller then committed, with both calls reporting success. Reads and writes on the reserved connection still run inside the caller's transaction, and a statement prepared under the name `transaction` still runs.
- On PGLite, a batch COMMIT that starts with a comment (for example `/*note*/ COMMIT`) and fails at commit time is now reported. Before, gbrain sent it again on the idle connection and reported success, although the batch had been rolled back.

### Changed
- PGLite now refuses to start if the installed PGlite build lacks the internal lock that reserved connections depend on, instead of running without that protection. GBrain pins PGlite 0.4.3.
