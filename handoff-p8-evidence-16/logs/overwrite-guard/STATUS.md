# Overwrite guard red (item 3)

Branch `vorflux/part8-overwrite-guard-red`, off `1d6f26df16`. One test-only commit `0346fe79cf`: `test/engine-parity/empty-overwrite-guard.test.ts` plus coverage.tsv (putPage 538->539, getPage 119->120).

Each case writes a non-empty page, then putPage with the body below, and reads back. The expectation is SQL's rule: refused exactly when JavaScript `trim()` leaves nothing, and then the original body stays.

| body | PGLite | Postgres | Rust |
|---|---|---|---|
| U+FEFF | refused, kept | refused, kept | RED: written (Rust `trim` keeps U+FEFF) |
| U+0085 | written | written | RED: refused (Rust `trim` strips U+0085) |
| U+FEFF U+0085 space | written | written | written (equal) |
| "" (control) | refused | refused | refused |
| " " (control) | refused | refused | refused |

Counts: SQL only 5/0 (`sql-only.log`); three arms 3 pass / 2 fail, Rust tally "3 equal to PGLite" (`parity-red-1d6f.log`). tsc 0, check:regen-all 0.
Addon: p8-b3head.node, built from `5cdd03f586`. The only Rust change from there to `1d6f26df16` is the jobs.rs lint rewrite (4 lines, one condition), not on this path.

Guards: TS `src/core/utils.ts:206-208` `isBlankBody` (`body.trim() === ''`), used at `src/core/engine-sql/pages.ts:127` and `:133`. Rust `rust/crates/gbrain-store/src/pages.rs:594-596` `fn blank` (`text.trim().is_empty()`), used at `pages.rs:1324-1341` (EMPTY_OVERWRITE, `allow_empty_overwrite` at pages.rs:307).
Part 8 status: `git log -L` over `1cbb948a85..1d6f26df16` shows no part 8 change to either guard; putPage's coverage group is `pages`; the part 8 diff adds no production putPage / put_page call. Part 8 neither adds, changes nor calls this path in production.

Separate finding, not judged by this case: on the third body, PGLite returns the stored text without the leading U+FEFF; Postgres and Rust keep it. edge-inputs.test.ts already names this ("Known finding").
