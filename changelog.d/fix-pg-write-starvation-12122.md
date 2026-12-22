**Writes go through on a remote Postgres database while other clients keep reading, and one slow query no longer holds up the fast ones around it (#12122, #12134).**

### Fixed
- `gbrain serve --http` on a database a few milliseconds away could not start a write transaction while clients kept reading, so `put_page` answered `write_pending` for as long as the reads went on. A waiting transaction now has one connection finish what it was sent and then gets it.
- A fast statement could be queued behind one that had already run for seconds while other connections sat almost free. New statements now go to the connection with the shortest queue and avoid one that has stalled. The few already sent behind a slow statement still wait for it.
- Nothing to configure. PGLite brains and transaction-mode poolers (port 6543) behave as before.

Contributed by @DaCal90.
