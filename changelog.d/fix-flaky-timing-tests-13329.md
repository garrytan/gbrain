**Two tests no longer fail on a slow machine.**

### Fixed

- The test that gives extra keyword results only what is left of the search time budget now controls the clock, so a short pause on a busy machine no longer spends the budget. (#13329)
- The test of private reads on the Rust engine copies one prepared database instead of building the schema again for each of its brains, and each brain has its own setup step. Four of them shared one 60-second limit and ran out of time on a slow Mac.
