**The page-twin parity test no longer reads two fast Rust writes in one millisecond as a tie.**

### Fixed
- The page-twin parity test (`test/engine-parity/page-twin.test.ts`) judged which of two twin pages was fresher by comparing millisecond stamps. The Rust engine can write both pages inside one millisecond, so the comparison read a tie and kept the wrong page, and the Rust run failed while PGLite passed. The test now compares the twin times in microseconds and stamps the private-twin pair apart, so the order no longer depends on write speed. No product behavior changes.
