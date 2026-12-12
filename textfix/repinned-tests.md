# Re-pinned tests, named losses, and the evidence behind them

Capture command for every PGLite and Postgres 17 text below: a throwaway `bun test` file that builds a PGLite engine
and an `isolatedPersistencePostgres` engine and calls `searchVector` / the facts members. The files are kept at
`/var/tmp/ra/textrules-scratch/probe{,2,3,4}.test.ts` (offsets, number text), `/var/tmp/ra/textfix-scratch/scope.test.ts`
(scoped searches, logs in `scope.log`) and `/var/tmp/ra/textfix-scratch/range.test.ts` (query value range, `range.log`).
They run as: `bun test --timeout=600000 <file>` with `DATABASE_URL` set to a Postgres 17 database with pgvector.

| Test | Old pin | Captured engine text (PGLite and Postgres 17 agree) | New pin |
|---|---|---|---|
| `vectors::tests` offset 3e9, no filter (src/vectors.rs) | an empty page | `invalid value for parameter "hnsw.max_scan_tuples": "6000000200"` (code 22023) | refusal with that text; with `vector_legacy_guard` it stays an empty page (bigint statement holds 3e9) |
| `vectors::tests` offset `"Infinity"` (src/vectors.rs) | `invalid input syntax for type integer: "Infinity"` | `invalid value for parameter "hnsw.max_scan_tuples": "Infinity"` | the captured text |
| `the_legacy_guard_and_a_source_scope_take_the_bigint_statement`, renamed `the_legacy_guard_takes_the_bigint_statement_and_a_source_scope_the_index_walk` (tests/vectors.rs) | a scoped offset 1e21 refuses `invalid input syntax for type bigint: "1e+21"` | every captured scoped state refuses `invalid value for parameter "hnsw.max_scan_tuples": "<offset x overfetch>"`: `2e+21` all pages, `3e+21` large, `8e+21` mid, `5e+22` tiny (scope.log, `off=1e21` rows) | scoped 1e21 gives the walk text at the least overfetch (`2e+21`); a scope plus a type filter stays bigint; the legacy guard stays bigint |

New pins, no old pin: the facts "superseded by" warning for 1e21 and up (was exact digits or `inf`), the shared
number table in `tests/fixtures/js_numbers.json`, the gap-2 range text, the unscoped offset refusals, and the scoped
parity cases.

## Named losses (also in the PR body)

- Scoped search, offset 42,949,672 and up: in rare states PGLite and Postgres return `[]` and Rust refuses.
  Matching the SQL engines' scope-share estimate is a design follow-up, tracked by the owner. Between 42,949,573 and
  42,949,671 a tiny scope is refused by the SQL engines (their walk setting passes 2^31 - 1 at limit 20) and Rust
  answers `[]`; the limit is the owner's 2^31 / 50 (a larger `limit` moves the SQL edge lower).
- `hnswIterativeScan: 'off'` is not modelled: the offset refusals follow the statement the default build runs. The
  setting changes which SQL statements run on the SQL engines; the Rust exact scan has no candidate pool, so it
  does not read it. Master's Postgres uses pgvector 0.8 or newer (iterative scans exist), so the default is what runs.
- pgvector older than 0.8 is not modelled for the same reason: its scan settings differ; master requires 0.8 or newer.
- Gap 2 reach: the out-of-range query text only appears for a plain `number[]` query. Every in-repo caller passes a
  `Float32Array` from the embedding gateway, where an oversized value is already an infinity and every engine says
  `infinite value not allowed in vector`; the adapter does `Array.from(embedding)` with no guard, so the plain-array
  path is reachable only by passing past the declared type.
