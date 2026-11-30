**On PGLite, an aborted write is no longer applied, and a write made after `rollback()` is no longer committed.**

### Fixed
- On the PGLite engine, a write that waited for an open nested transaction and was aborted by its caller (for example a claim renewal whose request was cancelled) returned `AbortError` but was still applied when the nested transaction ended. The caller could then retry, or report a failure, for a write that had landed. The write is now not sent, so the caller gets `AbortError` and nothing changes.
- On the PGLite engine, a statement made right after an un-awaited `rollback()` on a transaction handle ran after the rollback, outside the transaction, and was saved, while the rollback, the statement and the transaction all reported success. That statement now fails with "The transaction ended before this statement was sent." Writes made before the rollback are still undone.
