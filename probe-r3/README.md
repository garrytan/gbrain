# C1 endpoint matrix, round 3 (EMBER-c1-059 B1)

Tree: `d431455610` (carry `af36671a24` + queue `3410366f79`, plugin regenerated). No journal, no PR 11505.
Addon: built from this tree, release, sha256 prefix `30d244cb8d195f91`.
Run: `bun probe-r3/matrix.ts <out>` (fresh home and fresh database per arm and surface; deterministic 384-dim
embedder on `ollama:all-minilm`; no hand-edited config; real CLI processes and a real MCP stdio client).
Compare: `python3 probe-r3/compare.py <out>`. Named masks only: `home`, `db`, `iso_time`, `uuid`, `duration`.

## Rust vs fresh PGLite

| Surface | Step | Result | First stop (file:line) | Owner |
|---|---|---|---|---|
| CLI | init | PASS (engine name, brain path and the PGLite banner differ; 5 setup migrations applied, none pending) | - | - |
| CLI | doctor --json | Runs the full registry, exit 0, 315 checks; 190 warn vs 0 on PGLite. Not byte-identical | raw_sql refusals inside checks | Full doctor parity is out of C1 (EMBER-c1-055). 189 match the accepted partition; +1 `fact_take_vectors` (fixture model makes it applicable; vector-coverage.ts raw_sql) |
| CLI | import | PASS, byte-identical | - | - |
| CLI | embed --stale | STOP | `src/core/embedding-readiness.ts:14` (`countArchivedEmbeddingWork`), next `:88` (`prepareEmbeddingProjections`) | UNOWNED. Not a named C1 endpoint; Rust import already embeds inline (doctor `embeddings` 100%) |
| CLI | search | STOP | `src/core/eligibility/stamp.ts:47` `readPageTrustRows` via `src/core/ops/search.ts:236`; then the guard `src/core/search/retrieval-coverage.ts:112` via `search.ts:425/816` | PR 11505 (serves `readPageTrustRows`, owns the guard) |
| CLI | query | STOP | same as search (`search.ts:1280`/`1281`) | PR 11505 |
| CLI | get | STOP | `src/core/ops/get-page-projection.ts:230` -> `stamp.ts:47` `readPageTrustRows` | PR 11505 (its `store-members/cli-reads-import.ts` adapter). Diagnostic: a 6-line adapter over the existing native makes CLI get byte-identical (evidence/diag) |
| CLI | remember | STOP | `src/core/persistence/journal.ts:257` `assertPageRequestIdentity` via `memory-mutations.ts:76` | journal (typed as `readTopologyChange` there) |
| CLI | recall | exit 0, no facts | downstream of remember | journal |
| CLI | jobs smoke | PASS (`SMOKE PASS`; engine label differs, PGLite-only note line absent) | - | queue |
| MCP | connect | PASS, identical | - | - |
| MCP | put_pages | STOP | `journal.ts:249` `getWriteRequest` via `page-state/transactions.ts:475`, `page-mutations.ts:510`, `page-batch.ts:284`; then `not_found` at `page-batch.ts:315` | journal |
| MCP | put_pages receipt | STOP (`not_found`) | downstream | journal |
| MCP | search, query | STOP | guard `retrieval-coverage.ts:112` via `search.ts:425` (`:816`, `:1281`) | PR 11505 |
| MCP | get_page | `page_not_found` | downstream of put_pages | journal |
| MCP | remember | STOP | `journal.ts:249` via `memory-mutations.ts:78` | journal |
| MCP | recall | exit 0, no facts | downstream of remember | journal |

Swallowed refusals (no exit change, but visible or latent output differences):

| Where | Effect | Owner |
|---|---|---|
| `notifier/store.ts:187` claimLease, `notifier/resident.ts:70` listHostSources | two serve stderr lines | journal (typed at `a4080377e1`) |
| `search/saved-facts-match.ts:144` matchingSavedFacts | `[search] Saved-facts match failed` on serve stderr; after the guard lifts it changes search/query output | UNOWNED |
| `search/fact-relevance.ts:218` factsEmbeddingColumn | query facts arm empty on Rust; no diff here because no fact exists at query time | UNOWNED |
| `context/session-state.ts:389` gcSessionContextState | serve start; no visible diff | UNOWNED |
| serve backup line | Rust `checked 0 asset(s)` vs PGLite `1` | UNOWNED (engine-specific asset set; not investigated) |

## Reference arms (PG17, PG16 vs PGLite)

PG17 and PG16 are identical to each other except doctor. Both differ from PGLite, so strict byte identity with
PGLite does not hold even for Postgres:

- query scores differ past about 8 significant digits (`0.7783349560698841` vs `0.7783349514007568`).
- query: PGLite marks `people/alice-example` chunk 1 `stale: true`; Postgres says `false`.
- MCP query: `dropped_pages` 4 (PGLite) vs 3 (Postgres).
- MCP remember receipt and recall: async embedding effect timing.
- doctor: engine-specific checks (`pglite_scale` vs `postgres_tls`, `postgres_cancellation_driver`, `pglite_leftovers`), `planner_stats_stale`.
- jobs smoke: engine label and the PGLite note.

## Optional PR 11505 variant

Not run. `d431455610` + `b6d99c1230` conflicts in 6 files, 3 of them source (status.md, aliases.ts,
cli-reads-import.ts, vectors.ts, adapter-digests, coverage.tsv), and PR 11505 changes `rust/`, so the variant
needs a hand-resolved merge and a rebuilt addon.

## Evidence

- `evidence/matrix/<arm>/<surface>/<nn>-<step>.{stdout,stderr,exit}`; `evidence/compare.json`; `evidence/matrix-run.log`.
- `evidence/stop-traces.txt`: stacks from a local, uncommitted trace hook in `opError`.
- `evidence/diag/`: the diagnostic-only patch (never committed to source) and the byte-identical CLI get output it gave.
