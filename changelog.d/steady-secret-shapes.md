**The credential scan tests use fixed made-up values.**

### Fixed
- `test/secret-scan-credential-shapes.test.ts` drew random values, and now and then one had too little variety for the scan's rule, so the test failed by chance. Every test in the file now draws the same values on every run. The scan itself is unchanged.
