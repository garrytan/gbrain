**Compare cross-engine vector parity scores numerically within a tight tolerance so half-way decimal rounding boundaries never cause false PGLite versus Postgres failures.**

### Fixed
- Replaced 4-decimal string rounding in cross-engine parity comparisons inside `test/vector-embedding-parity.test.ts` with raw numeric score checks within `1e-5`, keeping strict equality on row ordering, slugs, flags, counts, and error codes while eliminating half-way rounding cliffs such as `0.86955` between WASM pgvector 0.8.1 and native pgvector.
- Added a regression test in `test/vector-embedding-parity.test.ts` confirming that scores straddling `0.86955` within `1e-5` pass while real score divergence, `NaN` mismatches, slug swaps, ordering changes, and flag mismatches fail.
