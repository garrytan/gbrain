# Round 2 red tests (EMBER-p8-rawvalue-r2red-1)

Test commit `e98a8ba9908e04bd65bf1e5a7f19f402f056f86c` on `vorflux/part8-rawvalue-r2red`, parent `633e8c4f0e`.
Test-only: `jsonb_exact_tests.rs` +21, `seed/exact_numbers_tests.rs` +59, `segmented-body.test.ts` +44. No product code, no Cargo.toml.
Cherry-pick onto `fd1b9af1c8`: `580bf1f2c5496e5ce51c6524ec5b5b20fcd6db09` on `vorflux/part8-floatrt-r2red` (clean pick).
61c baseline: detached scratch worktree, same patch (124 insertions); the segmented-body conflict kept only the round 2 block, because 61c lacks the earlier reserved-float loop.

Native: `cargo clean -p gbrain-store` before each root, then `cargo test -p gbrain-store --lib part8_r2_`.
Parity: the full `segmented-body.test.ts` file, three arms, fresh DB per root. Addons: 633 uses `p8-routing.node` (built from 1805a1fde1; `git diff 1805a1fde1 633e8c4f0e -- rust` is empty), 61c uses `p8-bc-fix.node`, floatrt uses `p8-floatrt.node` (built from fd1b9af1c8).

| Case | 633e8c4f0e | 61c3dabfd3 | fd1b9af1c8 + tests |
|---|---|---|---|
| 1a seal shell (MAX_VALUE + nested key) | red, Rust only: sealSegmentedPage `store_corrupt` "number out of range at line 1 column 317" | red, Rust: first getPage returns `data: 0` | pass |
| 1b flip then addTag | red, Rust only: addTag `store_corrupt` same message | red, Rust: `data: 0` after flip | pass |
| 2 wide float 5.838770264591312e71 seal | red, Rust only: `Object.is(x)` false | red, Rust: `data: 0` | pass |
| 3 seed + dream stamp f64::MAX + reopen | red: stamp `store_corrupt` "number out of range at line 1 column 317" | red | pass |
| 4 Exact::with_text kept() is None | red: kept Some(max 309 digits, nested key) | red | pass |

Totals: native 633 0/2 (1801 filtered), 61c 0/2 (1798 filtered), floatrt 2/0 (1803 filtered).
Parity segmented-body: 633 73 pass / 5 fail (the 3 new cases + the 2 known string-fractions cases), 61c 67/3, floatrt 80/0 (Rust 79 equal + 1 known typed refusal).
PGLite and Postgres arms pass every new case on every root; each failure is tagged `[rust]`.

Case 4 on floatrt: it passes, but not because reread() is fixed. `probe-floatrt-case4.log` (temporary print, not committed):
`may_lose_digits(raw)` is false under float_roundtrip, so with_text never calls reread(). reread() still returns `"data": 0`.
