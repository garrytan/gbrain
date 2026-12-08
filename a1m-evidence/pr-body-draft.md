Title: Rust store: carry a managed brain's managed-mode tables in an engine swap (off by default)

## Summary

The Rust store gets the calls that an engine swap needs to carry a managed brain's managed-mode tables
(`persistence_brain`, source and host bindings, worktrees, requests, effects, counters and the rest of the
`persistence_*` tables) from the old
engine into a Rust store. Nothing calls them in this PR, so no command, JSON output or help text changes.

- `persistence/carry.rs`, `carry/rows.rs`, `carry/derive.rs`: batched row copy with a digest per row, delete or
  clear of rows that changed, per-table row count and digest, and a finish step that rebuilds derived rows,
  checks them, adopts the brain identity and raises the store write fence in one write. A second finish
  returns the same answer.
- `jsonb_exact.rs`: a jsonb number that the store cannot hold exactly is refused with `carry_json_inexact`.
- `seed/decode.rs`: a seed timestamp text that is not ASCII reads as no timestamp, not a slice inside a character.
- `journal.rs`: `raise_counter` moves here from `seed.rs` (seed re-exports it).
- napi: `families/managed_carry.rs` exposes the calls; `swapFence` gains a `release` op, which lifts a run's own `fenced` marker before the authority
  switch took effect. A carried store is sealed when the fence is accepted.
- Storage formats are unchanged: a fresh store stays 25, a seeded or carried store stays 26.

## The TypeScript half waits for part 9

The engine swap code that calls these steps (`src/core/engine-swap/managed-carry.ts` and the run changes)
needs the swap run files (`run.ts`, `record.ts`, `verify.ts`, `failback.ts`, `gates.ts`, `fence.ts`,
`checkpoint.ts`, `route.ts`, `source.ts` and the rest) that part 9 brings to master. That half opens as its
own PR after part 9 lands.

## Store boundary exception (named)

`docs/designs/RUST_STORE_CRATE_BOUNDARIES.md` allows a new pair when the plan agrees with its direction
("Adding a pair"). This PR changes the frozen set once:

- One new pair in the allowed direction: `persistence` -> `seed` (ops -> sync, 125 import sites). The carry
  reads seed rows and digests.
- Two pairs freed: `generations` -> `seed` and `link_queries` -> `seed`, because `raise_counter` now lives in
  `journal` (core).
- Net 685 -> 684. `allowlist.tsv`, `baseline.tsv`, Appendix A, section 4 and the cap in
  `rust/scripts/check-store-boundaries.mjs` all say 684. No guard logic changed.

## Testing

At `afef181119`:
- `CARGO_PROFILE_TEST_DEBUG=0 cargo test -p gbrain-store -p gbrain-napi --locked`: 3,471 passed, 0 failed, 24 ignored.
- `cargo clippy --all-targets --locked -- -D warnings`: passed.
- `cargo fmt --all -- --check`: passed.
- `cargo deny --locked check licenses bans sources` and `cargo deny --locked check advisories`: passed. `serde_json` is 1.0.157.
- `NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`: passed in 230 seconds.
- 118/118 guards passed at head; master baseline passed 117/118. Bytecode parity failed on the first head run and master, then passed all 14 commands on the head rerun. Treat this as flaky.
- `bun test test/rust-engine-store-boundaries.test.ts`: 281 passed, 0 failed.
- Storage format tests passed: fresh 25, seeded 26, carried 26. No format bump.
- Recorded suite comparison against master `72efafbb62` (per-file path, exit, pass, fail and skip; elapsed time excluded):

  | Lane | Head passed | Master passed | Different rows |
  |---|---:|---:|---:|
  | PGLite, first 44 files | 1,157 | 1,157 | 0 |
  | PGLite, next 72 files | 2,059 | 2,059 | 0 |
  | PGLite with Rust parity, 66 files | 609 | 609 | 0 |
  | Postgres, 116 files | 3,245 | 3,245 | 0 |
  | Postgres with Rust parity, 66 files | 610 | 610 | 0 |

- Every guard command and its head/base result appears in [guards-compare.md](guards-compare.md): 118 head passes; 117 baseline passes and one flaky bytecode check.
- Serial-file manifest check at the pinned A1 head: 11 passed, 0 failed.
- A2 review findings N3/N4/C9/C11 have no live hit in this Rust-only slice. The TypeScript serial-file gaps belong to the later slice.
- The current session checked the pinned A1 head and the recorded per-file comparison. It did not rerun all inherited suites or guards.
- No PR was opened and no `/ship` receipt exists for this draft. The final pushed PR head still needs its shipping checks.

The first cargo test was interrupted for disk cleanup, not recorded as a pass. The completed run uses no test debug symbols.
The literal Rust-source comparison against the previous A1 is not empty: the master cut retains 28 newer master source files and master journal changes. The A1 journal patch is identical; other A1 crate changes match the previous slice after accounting for retained master files. One listed embed-backfill path is absent on both compared trees, not byte-identical file content. The identity claim is qualified, not a literal zero-diff claim. The boundary exception commit changes no crate source.
Source additions excluding test files and inline test modules: 2,874 Rust lines (comments and blank lines included), 0 TypeScript lines.

## Out-of-Scope Feedback

None.
