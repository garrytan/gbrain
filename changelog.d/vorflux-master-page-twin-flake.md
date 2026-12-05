**The page-twin parity test no longer fails when two Rust writes land in the same millisecond.**

### Fixed
- The page-twin parity test (`test/engine-parity/page-twin.test.ts`) picked the fresher of two twin pages by comparing millisecond stamps. The Rust engine can write both pages inside one millisecond, so the test read a tie and kept the wrong page, and the Rust run failed while PGLite passed. The test now compares the twin times in microseconds, and the PGLite and Postgres runs stamp the private-twin pair with exact times through a new test fixture. No product behavior changes, and the twin choice that `gbrain get`, search and recall make is the same.
