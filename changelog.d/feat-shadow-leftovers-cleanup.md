**Doctor now tells you when Rust shadow mode left triggers or copies of old page text in a Postgres brain.**

### Added
- `gbrain doctor` has a `shadow_leftovers` check for Postgres brains. When shadow mode is off on this machine but the database still has its triggers or side tables, it names them and points to `gbrain engine shadow stop`. The check only reads the catalog; it never removes anything, because another machine may be running shadow mode on the same database ([what it means](docs/guides/troubleshooting.md#shadow-leftovers)).

### Changed
- The code that finds and removes these leftovers now lives in `src/core/shadow-leftovers.ts`, apart from shadow mode itself, so the cleanup keeps working when shadow mode is removed. `gbrain engine shadow stop` behaves as before.
