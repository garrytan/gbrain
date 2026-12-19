**A PGLite lock release that fails after a timed-out reconnect no longer crashes the process with an unhandled rejection.**

### Fixed
- **Late PGLite lock release after a reconnect timeout** — When a PGLite reconnect timed out waiting for the old datastore to close, the lock was released later, once the close settled, and only `disconnect()` awaited that release. If the release failed and no disconnect followed, the rejection was unhandled, and gbrain's process handler exits 1 on one, though the caller had already handled the timeout. The late release is now best effort, as `disconnect()` already treats it: offered once, its failure contained, and the pending reference cleared either way. (#12277)
