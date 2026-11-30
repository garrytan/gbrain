**The stress check on changed test files no longer fails a database test file whose every test skips for a prerequisite its own CI job supplies.**

### Fixed
- `bun run test:stress` (and the `stress-changed-tests` CI job) now lists a database test file as not stressed when every test skips for a prerequisite its owning CI job supplies, such as the Rust addon that job builds. Before, the run failed the file because its PostgreSQL run never reached the database. Any other all-skipped database run still fails, including a skip for the platform or a missing secret.
