**The `spend-limits` test that names a program while the example is tried makes its change at the moment the example program is spawned, instead of polling for `spend-limits.json` with a timer.**

### Fixed
- `test/spend-limits.test.ts` failed by chance when the example program finished before a 1 ms timer saw the file: the hook stayed unnamed and the notice said "copied" instead of "only your own program". A spy on the spawn of `spend-limits.mjs` now makes the change at that fixed point. No assertion changed; the product code is untouched.
