**A test of Git hooks on large pages no longer fails because of the tests that ran before it.**

### Fixed
- The test read a high-water mark shared by the whole test process, so `Test` on `master` went red whenever an earlier test file on the same machine had read a larger piece. It now starts from 0 and checks the same limit. Nothing changes in gbrain itself.
