**A fact expired on a day now ends at UTC midnight of that day on PGLite too, whatever the host's time zone.**

### Fixed
- **`expireFactAtDate` on PGLite outside UTC** — The engine member ends a fact on a day, and its contract (the engine parity test) is UTC midnight, which Postgres and the Rust store already stored. PGLite read the bare day in its session time zone, which a cold open takes from the host, so on a host east of UTC the fact ended on the previous UTC day (2026-01-14T15:00Z for 2026-01-15 at +09) and west of it later in the day. The day is now cast to UTC midnight in SQL on every engine. (#11992)
