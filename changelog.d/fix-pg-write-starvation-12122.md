**Writes go through on a remote Postgres database while other clients keep reading, and one slow query no longer holds up the fast ones around it (#12122, #12134).**

### Fixed
- `gbrain serve --http` on a database a few milliseconds away could not start a write transaction while clients kept reading, so `put_page` answered `write_pending` for as long as the reads went on. A waiting transaction now has one connection finish what it was sent and then gets it.
- A fast statement could be queued behind one that had already run for seconds while other connections sat almost free. New statements now go to the connection with the shortest queue and avoid one that has stalled. The few already sent behind a slow statement still wait for it.
- Nothing to configure. PGLite brains, transaction-mode poolers (port 6543) and pools of one connection behave as before.
- Still open: with around 200 clients reading over a 20 ms link, most `put_page` calls still answer `write_pending`, because one call waits for about 70 round trips (#12301). More of those writes are saved while the reads go on than before.
- Still open, as often as before: a transaction can get stuck when it waits for another query of the same pool while others wait for a lock it holds. It ends when the statement timeout does.

Contributed by @DaCal90.
