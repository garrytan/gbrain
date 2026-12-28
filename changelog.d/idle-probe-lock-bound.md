**The persistence consumer's idle probe now ends at its phase deadline when another session holds the pages lock, instead of holding its reserved connection until the lock drops.**

### Fixed
- The idle probe runs on the consumer's reserved lane, whose query cannot be cancelled from the client. Without a server-side limit, a `LOCK TABLE pages` held by another session kept the probe statement and the lane's connection for the server's default (5 minutes); the connection was held for as long as the lock lasted, with the phase deadline only retiring the lane. The probe now sends the phase's remaining time as the transaction-local `statement_timeout`, so the read ends on the server (`57014`) and the connection returns to the pool.
