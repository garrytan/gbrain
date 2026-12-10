**Stop a Rust vector-search unit test from failing when other tests run at the same time.**

### Fixed
- Keep the vector-search unit test that checks the helper-thread budget from reading another test's helpers: cargo runs a crate's unit tests on parallel threads and the budget is process-global, so the test now waits until no other test can hold helper threads before it checks the budget is back to zero.
