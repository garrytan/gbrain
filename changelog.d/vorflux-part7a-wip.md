**The optional Rust engine now answers fact, repair and Chronicle retirement requests the same way PGLite and Postgres do.**

### Added
- Rust engine (off by default): more storage requests now run on the Rust engine with the same answers as PGLite and Postgres. The new ones cover conversation fact windows, fact embedding installs, fact holds and locks, held fact moves, supersede, withdrawal and purge writes, the fixes `gbrain repair` applies (supersede, link repair, restore, re-date, detach), take supersession and the Chronicle retirement reads. About three quarters of the engine contract now runs on the Rust engine.
- Rust engine (off by default): recall results keep their fence fields, so a recall reports the same fenced facts on every engine.
- Rust engine (off by default): remember, retire and forget apply the same owner privacy rules on every engine.

### Changed
- Rust engine (off by default): when a forwarded write loses its response and no read can confirm whether it ran, the error now says that an operator must inspect it, instead of advising a retry. Lock requests say that a rerun repeats nothing.
- Rust engine (off by default): the engine reports a capability only when it serves every request in that capability.
- Fact and repair code in the core library now calls typed engine methods instead of raw SQL, so all three engines run the same statements.
