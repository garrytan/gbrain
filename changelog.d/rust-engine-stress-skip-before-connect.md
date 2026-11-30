**The stress check on changed test files no longer fails a database test file whose every test skips for a reason its own CI job covers.**

### Fixed
- `bun run test:stress` (and the `stress-changed-tests` CI job) now checks a file's skip rule before it fails a PostgreSQL run that never reached its database. A database test file that skips every test without the Rust addon, which its owning CI job builds, is now listed as not stressed instead of failing the job. A file whose tests ran but never reached the database still fails, and a file that skips everything for no known reason fails as "zero tests executed".
