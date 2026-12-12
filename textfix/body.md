A Rust brain now prints numbers in its error and warning messages with one formatter that matches JavaScript, and it refuses a vector-search offset that PGLite and Postgres 17 refuse, with their message, instead of returning an empty page.

Approved by the repository owner (owner go-ahead, Dec 11 2026), from an outside Astra 6.3 audit of the Rust store.

## What changed

- **One number formatter (ASTRA-001).** The Rust store had three ways to print a number in a message: one in the facts warnings, one in the vector refusals and Rust's own `Display`. They disagreed with JavaScript on 1e21 and up (exact digits, or `inf`), on negative zero (`-0`) and on which shortest digits to pick when two decimals name the same double. There is now one formatter, `js_number` in `facts.rs`, that takes the shortest digits that read back as the same double and lays them out by the ECMAScript rules. `tests/fixtures/js_numbers.json` holds numbers JavaScript printed; a script regenerates it and a test fails when it is stale.
- **Vector-search offset refusals (ASTRA-003).** An offset the SQL statement cannot hold used to saturate into an empty page. An unfiltered search takes the index-walk statement, which sets `hnsw.max_scan_tuples` as an int4, so past 1073741723 it refuses with `invalid value for parameter "hnsw.max_scan_tuples": "<number>"`. A type or date filter, `vectorLegacyGuard` or a query wider than 2000 dimensions takes the bigint statement, which refuses `1e+21`, a fraction and a value past int8. `vectorLegacyGuard` is now passed through to the store.
- **Source-scoped search with a huge offset (gap 1).** From an offset of 42,949,672 (2^31 / 50) the TypeScript adapter refuses a scoped search with `engine_capability_missing`, and the message names that limit. Below it all engines agree.
- **Query value past float4 (gap 2).** A plain `number[]` query with a value past float4 now says `"1e+39" is out of range for type vector`, as PGLite and Postgres 17 do, using the shared formatter.

## Why

PGLite and Postgres 17 are the reference. The audit found two places where Rust text and refusals differed from their captured output. Each fix has a failing test first (red commit), then the fix.

## Named losses

- In rare states SQL returns `[]` and Rust refuses. A scoped search at an offset of 42,949,672 or more runs the index walk or a plain statement on the SQL engines depending on the scope's share of the pages (planner statistics and an asynchronous count), so they refuse in some states and return `[]` in others, and the refusal number depends on the scope and on the call. Matching SQL's scope-share estimate is a design follow-up, tracked by the owner. The parity case records what each SQL engine does per scope (all pages, large, mid, tiny; first call and after the count lands).
- Offsets 42,949,573 to 42,949,671 at limit 20: a tiny scope is refused by the SQL engines and answered `[]` by Rust (the walk setting passes 2^31 - 1 a little below the owner's limit; a larger `limit` moves the SQL edge lower).
- `hnswIterativeScan: 'off'` is not modelled. The Rust exact scan has no candidate pool and does not read it; the offset refusals follow the default statement. Master's Postgres uses pgvector 0.8 or newer, where iterative scans exist, so the default is what runs. pgvector older than 0.8 is not modelled for the same reason.
- Gap 2 is reachable only past the declared type. Every in-repo caller passes a `Float32Array` from the embedding gateway, where an oversized value is already an infinity and every engine says `infinite value not allowed in vector`. The adapter does `Array.from(embedding)` at `store-members/vectors.ts` and `embeddings.ts` with no guard, so a plain array has to be passed on purpose.

## Considered and refused

- Option b: the store estimates the scope's share itself and mirrors the SQL constants. It is a design change and still differs on the first call (the SQL engines use a count that lands later), so it was refused for this PR.
- Splitting the scoped case out of this PR. That breaks the same-PR rule, since the scoped read of ASTRA-003 depends on it.

## Re-pinned tests

| Test | Old pin | Captured PGLite and Postgres 17 | New pin |
|---|---|---|---|
| vectors unit test, offset 3e9 with no filter | empty page | `invalid value for parameter "hnsw.max_scan_tuples": "6000000200"` (22023) | that refusal; with `vector_legacy_guard` an empty page |
| vectors unit test, offset `"Infinity"` | `invalid input syntax for type integer: "Infinity"` | `invalid value for parameter "hnsw.max_scan_tuples": "Infinity"` | the captured text |
| `the_legacy_guard_and_a_source_scope_take_the_bigint_statement` (now `the_legacy_guard_takes_the_bigint_statement_and_a_source_scope_the_index_walk`) | scoped 1e21 refuses `invalid input syntax for type bigint: "1e+21"` | scoped 1e21 refuses `invalid value for parameter "hnsw.max_scan_tuples"` with `2e+21` (all pages), `3e+21` (large), `8e+21` (mid), `5e+22` (tiny) | the walk text at the least overfetch (`2e+21`); a scope with a type filter and the legacy guard stay bigint |

Capture commands are throwaway `bun test` files that call `searchVector` on a PGLite engine and a Postgres 17 engine with pgvector; they are kept with the run notes.

## Red and fix commits

| Finding | Red commit | Fix commit | Revert result |
|---|---|---|---|
| ASTRA-001 number formatter | ac810ae9ec | 60f167e44a | the same tests ran red on the unfixed code (2 unit tests, 1 facts integration test, 1 parity case on the Rust arm) and pass at the fix |
| ASTRA-003 unscoped offsets | d904f75514 | 80c3f109f6 | 4 red Rust tests and 1 parity case on the unfixed code, pass at the fix |
| Gap 1 scoped offset | e564338476 | d4f3cd2a8a | the parity case failed on the Rust arm until the refusal existed; passes on PGLite, Postgres 17 and Rust at the fix |
| Gap 2 query value text | 7c2e76b004 | 3660b9cf0c | 1 red Rust test and 1 parity case on the unfixed code, pass at the fix |

## Blast radius

- Rust store code: `facts.rs` (formatter, warning text), `vectors.rs` (offset refusals, query value text). Only messages and refusals change; ranking and rows do not.
- TypeScript adapter: `store-members/vectors.ts` passes `vectorLegacyGuard` and refuses a scoped offset of 42,949,672 or more. Callers that search a source-scoped brain with an offset that large now get `engine_capability_missing` where they got `[]`.
- Only the optional Rust engine is affected; PGLite and Postgres code paths are unchanged.
- Generated: the adapter digest and the parity coverage list.

## Agent notes

- Ember (an agent session) opened this PR through the sandbox's GitHub login, so GitHub shows the repository owner's account as its author.
- Approval: owner go-ahead, Dec 11 2026 (the change); a second go-ahead the same day chose the scoped-offset refusal (option a).
- Changelog fragment: `changelog.d/rust-engine-text-rules-astra-fixes.md`.
- REVIEW_LOOP: pending
- SHIP_RECEIPT: pending
