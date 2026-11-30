# Postgres features map

This map lists every Postgres-specific feature gbrain uses: pgvector, full-text search, pg_trgm, JSONB, recursive CTEs, triggers, LISTEN/NOTIFY, advisory and row locks, the `SKIP LOCKED` job queue, RLS and roles, transactions and isolation, and runtime features. For each feature it gives the file paths, the behavior that depends on it, and candidate embedded Rust replacements with tradeoffs and parity risks.

- Reference: `garrytan/gbrain` at commit `cc206354a3` (master, 2026-11-29, VERSION `0.60.786.0`). Every `path:line` citation is relative to the gbrain repo root at that commit. Facts refreshed to master `cc206354a3` (2026-11-29, VERSION `0.60.786.0`).
- Method: two research passes (query and data features; concurrency, access control and runtime features), then a refresh pass at the commit above. The refresh re-read each cited line, re-ran every count, and checked the Rust store under `rust/` for what it does at the commit. `rg` counts are line matches across `src/` (`rg -c -e '<pattern>' src`, summed over files), not file counts. Items a pass could not verify say so in place.
- Rust status: every feature section ends with what the Rust store does at the commit (`rust/crates/gbrain-store/`, served by `src/core/rust-engine/store-members/`). Where the store refuses or has no implementation, the text says so with a cite.

## Contents

| Section | Covers |
|---|---|
| [Query and data features](#query-and-data-features) | pgvector, FTS (tsvector, `ts_rank`, CJK), pg_trgm, JSONB, recursive CTEs, upserts, batch patterns, window functions, timestamps, hybrid RRF fusion |
| [Concurrency, access control and runtime features](#concurrency-access-control-and-runtime-features) | triggers, LISTEN/NOTIFY, advisory locks, row locks, `SKIP LOCKED` queue, RLS and roles, transactions, timeouts, cancellation, pooling, introspection, the multi-process model |

## Feature inventory at a glance

| Feature | Main sites | What depends on it | Leading Rust candidate | Main parity risk | Rust store at the pin |
|---|---|---|---|---|---|
| pgvector cosine (`<=>`), `vector`/`halfvec`, HNSW | `search/vector-statement.ts`, `search/embedding-column.ts`, `content_chunks`, `takes`, `facts` | vector and hybrid search, takes and facts recall | exact f32 scan first; HNSW crate (usearch, hnsw_rs) or sqlite-vec later | ANN top-k differs at the margin; f16 rounding; dimension reconciliation at connect | Exact flat scan; no HNSW (section 1) |
| tsvector + `websearch_to_tsquery` + `ts_rank` | `search/keyword-statement.ts`, `fts-language.ts`, trigger on `content_chunks`/`pages` | keyword search, phrase factor, hybrid inputs | SQLite FTS5 or tantivy | BM25 is not `ts_rank`; Snowball stems and stop words differ; tsvector size caps | Port of PostgreSQL full-text `english` ranking, `ts_rank`, not BM25 (section 2) |
| CJK ILIKE fallback | `engine-sql/cjk-search.ts`, `search/cjk-keyword-sql.ts` | keyword search on CJK text | substring scan with a deadline, or an n-gram tokenizer | case folding, `LENGTH()` counting, 2,000-candidate cap | Substring scan with the TS scoring (section 2) |
| pg_trgm `%`, `similarity()` | `engine-sql/pages.ts` (`findByTitleFuzzy`), `entities/resolve.ts` | fuzzy title and entity resolution | port the pg_trgm trigram algorithm in Rust | padding and threshold (0.3) rules must match exactly | Direct port of the pg_trgm scorer (section 3) |
| JSONB (`@>`, `->>`, `jsonb_to_recordset`, `jsonb_set`) | frontmatter filters, batch writes, config layers, job `data` | `where` filters, batch link and timeline writes | SQLite JSON1 or serde_json in code | number vs string equality, key order, containment semantics | `serde_json::Value` in redb records, no SQL JSONB (section 4) |
| `WITH RECURSIVE` | 21 files (table below) | graph traversal, job trees, config layers, chunk occurrences | Rust BFS in code, or SQLite recursive CTEs | row caps and tie order before the cap | BFS in code, no SQL layer (section 5) |
| plpgsql triggers (43 trigger functions, 19 in `schema.sql`) | `src/schema.sql` | search vectors, revision counters, projection queues, fail-closed writer guards | explicit write-path steps in Rust; a few SQLite triggers | a missed trigger silently breaks search or purge | No SQL triggers; some jobs are Rust functions (Part 2 section 1) |
| LISTEN/NOTIFY | trigger `notify_minion_job_change`, `minions/sync-queue-wake.ts` | wakes idle job workers | in-process channel; `PRAGMA data_version` or socket across processes | none if the poll backstop stays | None; no `pg_notify` or LISTEN (Part 2 section 2) |
| advisory locks (key 42 + 18 key families) | `schema-migration-lock.ts`, `postgres-engine/init-schema-lock.ts`, `engine-sql/facts.ts`, `page-body/*` | migration safety, fact dedup, quotas, derivation scope | file lock + single writer; keyed in-process mutexes | cross-process semantics; stale-holder reaping | None; in-memory page-key locks under one writer (Part 2 section 3) |
| row locks, `SKIP LOCKED` | `minions/queue.ts`, `lockPageKeys` (89 files), `db-lock.ts` | job exactly-once, page write serialization | single writer transaction; lease columns with fenced updates | `claim_generation` and `lock_token` fencing must stay exact | None; single writer or OCC (Part 2 section 4) |
| RLS, roles | `DO` block in `schema.sql` (35 tables, BYPASSRLS only), a `REVOKE` in v347 and an event trigger that enables RLS; no policies or `GRANT` | hosted Supabase deny-by-default | application authorization only | none for the contract; doctor checks become not applicable | None; access control is app-level, 0 of 8 members served (Part 2 section 6) |
| transactions, isolation, timeouts, cancellation | `postgres-engine/*` | consistent reads, 8 s keyword bound, abort | SQLite WAL + `BEGIN IMMEDIATE`, `sqlite3_interrupt`, deadlines | same refusals (`KeywordSkippedAfterTimeoutError`) under deadline | Single writer, savepoints; no timeouts, no isolation levels (Part 2 section 7) |

### Every recursive CTE site

The query pass covered the graph walks in depth. These are the main `WITH RECURSIVE` sites in `src/` (excluding generated files). The query-and-data part, section 5, lists all 21 files.

| Site | What it walks |
|---|---|
| `src/core/engine-sql/links.ts:674` | `traverseGraph` BFS over links (`bfsWalkCtes`) |
| `src/core/engine-sql/links.ts:785` | `traversePathsDetailed` edge walk with truncation flag |
| `src/core/engine-sql/graph-rank.ts:128` | readable-page graph for entity ranking |
| `src/core/search/read-enrichment.ts:55` | `relationalFanout` walk with `visited` and `path` arrays, depth clamped to 3 |
| `src/core/minions/queue.ts:1060` | descendant jobs of a cancelled job |
| `src/core/minions/legacy-cancel.ts:42` | descendant jobs for legacy cancel |
| `src/core/minions/authorize-legacy.ts:57` | connected job set for legacy authorization |
| `src/core/minions/job-insight.ts:209`, `:224` | job tree for settled spend, and a walk over completed owned descendant jobs |
| `src/core/persistence/terminal-classify.ts:502` | persistence request lineage |
| `src/core/persistence/capacity-forecast.ts:141` | skip-scan walk over persistence sequences |
| `src/core/source-config-sql.ts:15` | layered source config merge (`root_layers`) |
| `src/core/page-body/projection.ts:66` | loose index scan over chunk occurrence ids (`STALE_CHUNKS_SQL`) |
| `src/core/onboard/checks.ts:667` | loose index scan over `(source_id, type)` pairs |

Several of these (the last two, and `capacity-forecast.ts`) are skip-scan tricks for the Postgres planner. In Rust they become a plain `DISTINCT` or an index range scan.

---

## Query and data features

Scope: pgvector, full-text search, pg_trgm, JSONB, recursive CTEs, and the other Postgres SQL features the embedded store must emulate. Source: `garrytan/gbrain` at commit cc206354a3. Line numbers are from reads in this pass. Counts from `rg` are line matches across `src/`, not file counts, and are ballpark only.

### Summary of what matters for the Rust rewrite

- Keyword search is Postgres `websearch_to_tsquery` + `ts_rank` / `ts_rank_cd` over stored `tsvector` columns, with weights A/B/C, a Snowball English config, and a CJK ILIKE fallback. Ranking is the hardest parity item.
- Vector search is pgvector cosine (`<=>`) over `vector(N)` / `halfvec(N)` columns, HNSW-indexed, with `hnsw.ef_search` and `hnsw.iterative_scan` tuned per query. An exact (sequential) path also exists and is used as fallback.
- Hybrid search fuses keyword and vector page lists in JavaScript with RRF (k = 60). That code is portable as-is; only its inputs need parity.
- The graph (links) is traversed with `WITH RECURSIVE` BFS using array `visited` sets, row caps, and `DISTINCT ON`/window dedup. A Rust engine can do this in code, but must keep the same caps and ordering.
- Several correctness-relevant behaviours live in the database: NULLS NOT DISTINCT unique keys, partial indexes, generated columns, `ON CONFLICT`, text truncation to tsvector caps, and statement timeouts.
- The planner-specific tuning (`OFFSET 0` fences, `MATERIALIZED` CTEs, planner-stats row-delta ANALYZE) exists only to steer the Postgres/PGLite planner. Most of it has no meaning in a new engine, but the observable results (ordering, caps, dedup) must be kept.

---

### 1. pgvector: types, dimensions, operators, indexes

#### 1.1 Extension and column types

| Item | Where | Notes |
|---|---|---|
| `CREATE EXTENSION vector`, `pg_trgm`, `pgcrypto` | `src/schema.sql:3-6` | pgcrypto only for gen_random_uuid on old PG. |
| `content_chunks.embedding vector(1536)`, default model `text-embedding-3-large` | `src/schema.sql:363-364` | Fresh-install DDL. The configured default model is `voyage:voyage-4`, 1024 dims (`src/core/ai/defaults.ts:15-16`). Dims are reconciled at runtime, see 1.4. |
| `content_chunks.embedding_image vector(1024)` (Voyage multimodal) | `src/schema.sql:403` | Partial HNSW index `idx_chunks_embedding_image` (`schema.sql:415-418`). |
| `content_chunks.embedding_multimodal vector(1024)` | `src/schema.sql:406` | |
| `facts.embedding` is `vector` or `halfvec(N)` | `src/core/engine-sql/facts.ts:39-48, 244` | Cast chosen by probing the live column type (`::vector` vs `::halfvec`) when the engine can probe (`exec.capabilities.probesEmbeddingCast`, `facts.ts:48-50`). Facts vector search always uses `::vector` (`facts.ts:631`). |
| `takes.embedding` with HNSW `idx_takes_embedding_hnsw` | `src/core/schema-migrations/v142-takes-embedding-dimension-matches-config.ts:18-46` | Dropped and nulled on dim change. |
| Column type allowlist `vector` or `halfvec` | `src/core/search/embedding-column.ts:82, 221, 408-409, 565-571` | Builtin `embedding` descriptor; a dimensions placeholder of 1536 is hardcoded at 565 and says it is unused in the cast. |
| Write cast `'<literal>'::vector` or `::halfvec(N)` | `src/core/search/embedding-column.ts:249-281` | Bound as a text literal (`toPgVectorLiteral`), cast in SQL. |
| `vectorLiteralSql`, `toPgVectorLiteral` | `src/core/engine-sql/facts.ts:919` (`vectorLiteralSql`), `src/core/engine-sql/facts.ts:923` (`toPgVectorLiteral`) | Vectors are serialized as text, so no binary protocol. Both are module-private helpers in `facts.ts`. |

Rust note: vectors are `Float32Array` in JS. A Rust store must hold f32 (and f16 for halfvec) and must round-trip the same bytes the text literal carries, or cosine values drift slightly.

#### 1.2 Distance operators

| Use | Where |
|---|---|
| Cosine distance `cc.embedding <=> $q`, score = `1 - distance` | `src/core/search/vector-statement.ts:495` (`raw_score`); the exact variant orders by `(cc.col <=> q) + 0` so the HNSW index is not used (`vector-statement.ts:497`, `exactSql` at `:600`) |
| Index-walk ann CTE `ORDER BY cc.col <=> q LIMIT n*overfetch` | `src/core/search/vector-statement.ts:502-534` (`indexWalkCandidates`, `WITH ann AS MATERIALIZED` at `:503`) |
| Joined candidate CTE `hnsw_candidates` | `src/core/search/vector-statement.ts:488-498` |
| Scope scan CTE (`scope_scan AS MATERIALIZED`): exact distance scan over one source scope's chunks, ordered by `(cc.col <=> q) + 0, cc.id`, page ids taken as `= ANY(ARRAY(...))` | `src/core/search/vector-statement.ts:534-552` (`scopeScanCandidates`); design in the file header `:1-60` |
| Facts vector search (`embedding <=>`) | `src/core/engine-sql/facts.ts:606-641` |
| Cosine rescore in SQL: `cosineByChunkIdsStatement` | `src/core/search/cosine-rescore.ts:1-20`, `src/core/engine-sql/chunks.ts:1206` |

Only `<=>` (cosine) is used. No `<->` (L2) or `<#>` (inner product) is used in `src/`. `vector_cosine_ops` is the only opclass in DDL (`src/core/vector-index.ts:24`, `src/schema.sql:411`).

The vector statement has four shapes. They are the joined `hnsw_candidates` statement, the index walk (`ann`), the scope scan, and the exact variant. A source scope below `SCOPE_SCAN_MAX_SHARE = 0.3` of pages whose estimated chunk count is at most `SCOPE_SCAN_MAX_CHUNKS = 120_000` can use the scope scan. At or below `SCOPE_SCAN_FIRST_MAX_CHUNKS = 25_000` chunks it replaces the walk. Above that it runs after a short walk (`vector-statement.ts:212-227`). A scope below `INDEX_WALK_MIN_SCOPE_SHARE = 0.04` skips the walk (`vector-statement.ts:212`). Date filters switch materialization off only past `DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS = 375_000` chunks (`vector-statement.ts:166`). The kind filter is `cc.modality = 'image'` for `embedding_image`, none for `embedding_multimodal`, and `'text'` otherwise (`vector-statement.ts:464-465`). The final order is `bpp.score DESC, bpp.page_id ASC, bpp.chunk_id ASC` (`vector-statement.ts:587`) and then `score DESC NULLS LAST, page_id ASC, chunk_id ASC` (`vector-statement.ts:595`).

Behavioural note: a stored chunk with zero norm or a different dimension scores 0 in the cosine rescore, in SQL and in the JavaScript fallback (`cosine-rescore.ts:1-20`). Any other store must match that.

#### 1.3 HNSW indexes and parameters

| Item | Where | Value |
|---|---|---|
| Index DDL `hnsw (embedding vector_cosine_ops)` | `src/core/vector-index.ts:24`, `src/schema.sql:411` | Default HNSW build params (m=16, ef_construction=64 in pgvector). Not overridden in DDL. |
| Max dims for HNSW, `vector` | `src/core/vector-index.ts:20, 26-30` (`PGVECTOR_HNSW_VECTOR_MAX_DIMS`, `chunkEmbeddingIndexSql`) | 2000. Above this there is no index and only the exact scan runs. |
| Max dims for HNSW, `halfvec` | `src/core/vector-index.ts:21, 32-34` (`PGVECTOR_HNSW_HALFVEC_MAX_DIMS`, `hnswMaxDimsForType`) | 4000. |
| `hnswIndexExpected(type, dims)` | `src/core/vector-index.ts:57-58` | Gates whether an index is built and whether the planner-check reports missing index. |
| `hnsw.ef_search` default | `src/core/vector-index.ts:140-141` | 40 (pgvector default). Ceiling 1000 (`HNSW_EF_SEARCH_MAX`). |
| `hnsw.ef_search` per query | `src/core/vector-index.ts:152-155` (`hnswEfSearchFor(n) = min(max(ceil(n), 40), 1000)`) | Sized to the candidate window. The index walk sizes it for `candidateLimit * walkOverfetch` (`vector-settings.ts:47`). |
| `hnsw.iterative_scan` | `src/core/search/hnsw-iterative-scan.ts:1-30` | Modes `relaxed_order` (default), `strict_order`, `off`. Env `GBRAIN_HNSW_ITERATIVE_SCAN` (wins when set) or config `search.hnsw_iterative_scan`. An unreadable value falls back to the default. |
| `hnsw.max_scan_tuples` | `src/core/search/vector-settings.ts:33, 49-50`; `src/core/search/vector-pool.ts:51, 85` | Set only when the scan is iterative. 20000 is the pgvector default (`vector-settings.ts:33`) and the value for pooled attempts (`POOL_MAX_SCAN_TUPLES`, `vector-pool.ts:85`). The index walk and scope scan use `max(2000, innerLimit * indexWalkOverfetch)` (`vector-pool.ts:51`). |
| Planner settings per statement | `src/core/search/vector-statement.ts:129, 147, 209` | `enable_sort = off` for the index walk (`INDEX_WALK_SETTINGS`) and the ordered pool, `enable_material = off` for the joined statement (`JOINED_STATEMENT_SETTINGS`). |
| Settings applied per statement | `src/core/search/vector-settings.ts:33-51`; `src/core/postgres-engine/search-settings.ts:53-57` (`set_config(..., true)` in one transaction); PGLite path `vector-settings.ts:62-80` (`set_config(name, value, true)` over `unnest`, then restore) | Transaction-local. `statement_timeout` carries what remains of the vector deadline (`vector-settings.ts:52`). |
| Requires pgvector >= 0.8 for iterative scan | `src/core/vector-index.ts:157-160` (`supportsHnswIterativeScan`) | Version check on the extension. |
| Index build memory: `maintenance_work_mem` set from row count (PGLite) | `src/core/vector-index.ts:66-136` (`PGLITE_HNSW_GRAPH_BUDGET_BYTES` = 1536 MB at `:77`, `SET maintenance_work_mem` at `:135`) | PGLite holds the whole graph in memory during build. A graph past the budget refuses with `pglite_vector_index_too_large` (`:121-122`). |
| Concurrent rebuild `CREATE INDEX CONCURRENTLY` + temp name + swap | `src/core/vector-index.ts:280-320` (`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${tempName}` at `:306`) | Zombie-index cleanup and the `pg_stat_activity` probe at `:189-254`. Postgres only (`:193`, `:228`, `:285`). |
| Index bloat/prewarm (`shared_buffers` advice) | `src/core/vector-prewarm.ts:70-110, 152` | Reads `pg_relation_size` for hnsw indexes (`:72`), runs `pg_prewarm` under `SET LOCAL statement_timeout = 0`. Postgres only (`:142`). |

Parity note: HNSW is approximate. The results of a Rust HNSW crate will not equal pgvector's. The code already has an exact fallback (`src/core/search/exact-scan.ts`, `src/core/search/exact-lookup.ts`, and the `exact` variant at `vector-statement.ts:488-497`) and a recall-aware `hasMore` witness. Tests that compare ordering should compare against the exact path, not against pgvector's output.

#### 1.4 Dimension changes, reindex, and model switches

| Item | Where |
|---|---|
| Dim check at connect/doctor: parse `vector(N)` / `halfvec(N)` from `format_type` | `src/core/embedding-dim-check.ts:152-169, 596-606` |
| Recipe on mismatch: drop index, `UPDATE ... SET embedding = NULL`, `ALTER COLUMN TYPE vector(N)`, recreate index | `src/core/embedding-dim-check.ts:263-283`, `:654-676` (halfvec / vector swap is "same-dim cast, lossless") |
| Migration to match takes dim to config | `src/core/schema-migrations/v142-takes-embedding-dimension-matches-config.ts:18-46` |
| Embedding migration (re-embed) | `src/core/embedding-migration.ts` (1,595 lines, 36 `executeRaw` calls), `src/core/embedding-migration-*.ts` |
| Mismatch error from pgvector `expected N dimensions, not M` | `src/core/embedding-dim-check.ts:797` |

Embedded replacement: the current design relies on `ALTER COLUMN TYPE` and index re-creation. In a Rust store the column is just a blob with a dimension field per table or per index, so dim-change is a rebuild. Parity risk: the "keep embeddings, change dims" recipe offered to users (`embedding-dim-check.ts:189`) is only valid if the new store can read old vectors.

Rust store at the pin, there is no `ALTER COLUMN`. The vector width is the config value `embedding_dimensions`, 1536 when unset (`rust/crates/gbrain-store/src/chunks.rs:520-525`). A chunk vector write whose length differs from that width refuses with `expected {dims} dimensions, not {n}` (`chunks.rs:511-515`), the same text pgvector prints, so `decorateEmbeddingDimError` (`embedding-dim-check.ts:795-798`) still matches it. A query vector whose length differs from a stored vector refuses with `different vector dimensions {q} and {s}` (`vectors.rs:328-330`). The format check, the migration recipes and the embedding migration all call `engine.executeRaw` (`embedding-dim-check.ts:154`, `vector-index.ts:98`), and the Rust engine refuses that member with `engine_capability_missing` (`src/core/rust-engine/members.ts:32`). Whether a re-embed or width change is supported on a Rust brain is not verified.

#### 1.5 Embedding model and dimension sources

| Item | Where |
|---|---|
| Default model `voyage:voyage-4`, dims 1024 | `src/core/ai/defaults.ts:15-18` |
| Fallback `text-embedding-3-large` | `src/core/embedding.ts:115` |
| Per-model native dimensions table | `src/core/ai/types.ts:42-57` |
| Config `embedding_dimensions`, `embedding_model` | `src/core/ai/types.ts:496-499`, `src/core/ai/engine-gateway.ts:78` |
| Embedding guard / cost | `src/core/ai/embedding-guard.ts` |
| Chunk-level model column `content_chunks.model` default `text-embedding-3-large` | `src/schema.sql:364` |

Multiple models: chunks carry `model` and `embedding_model` / `embedding_input_hash` (`schema.sql:364, 383`). Facts have `embedding_model` with partial index `idx_facts_embedding_model` (`src/core/schema-migrations/v237-facts-question-recall-indexes.ts:40`). Search filters by model where relevant (`facts.ts:627`). Only one vector column per table is queried at a time (`embedding-column.ts` descriptor picks the column; kind filter `cc.modality = 'image'` at `vector-statement.ts:464-465`).

#### 1.6 Vector result shaping (not SQL, but affects parity)

- Per-page pooling and candidate windows: `src/core/search/vector-pool.ts` (157 lines; index-walk escalations `INDEX_WALK_ESCALATIONS = 2` at `:32`), `src/core/search/vector-statement.ts:491-597` (`ORDER BY score DESC NULLS LAST, page_id ASC, chunk_id ASC` at `:595`).
- Overfetch factor for index walk: `INDEX_WALK_OVERFETCH = 2` (`vector-statement.ts:123`, scaled by `indexWalkOverfetch` at `:230`); the `ann` CTE limit is `innerLimitParam * overfetch` (`vector-statement.ts:510`).

Rust embedded replacement candidates for vectors:

| Candidate | Fit | Tradeoffs / parity risk |
|---|---|---|
| sqlite-vec (`vec0` virtual table, `vec_distance_cosine`) on SQLite (rusqlite) | Exact kNN is straightforward. Keeps one embedded DB file. | Exact brute-force by default; ANN indexing status must be verified for the version pinned. Distance formula must match pgvector cosine (`1 - cos`), and f32 vs f16 storage differs. |
| usearch (C++ with Rust bindings), hnsw_rs, instant-distance | HNSW with cosine metric. | Approximate; recall differs from pgvector at the same ef. Needs its own persistence and must be kept consistent with rows (delete/update semantics, tombstones). Filtering after ANN (pgvector `iterative_scan` behaviour) must be reimplemented. |
| hora | HNSW / IVF-like. Less active. | Maintenance risk. |
| LanceDB / lance | Columnar vector store with ANN indexes (IVF-PQ, HNSW). | Heavier dependency; async API; filter-with-ANN semantics differ; no SQL. |
| DuckDB with VSS extension | SQL-compatible, HNSW via extension. | Extension stability and HNSW persistence concerns; not in-process-light. |
| Exact brute-force over f32 arrays in Rust (SIMD) | Simplest, exact. | Fine for small brains; scales linearly. Parity-perfect with exact pgvector ordering (up to float rounding). |
| halfvec replacement: store f16 (`half` crate) | Keeps disk size same as halfvec. | Rounding differs from pgvector halfvec cosine; rank ties may flip. |

What the Rust store does at the pin, it took the exact brute-force row of the table. `searchVector` and `searchTakesVector` are an exact flat scan over the stored vectors. There is no HNSW index, no candidate pool and no pool escalation, and every filter applies inside the scan (`rust/crates/gbrain-store/src/vectors.rs:8-18`, `src/core/rust-engine/store-members/vectors.ts:1-8`). The score is the cosine of the stored f32 vectors summed in f64 and clamped to [-1, 1] as pgvector clamps it. A zero vector gives NaN, and NaN ranks above every number as Postgres orders it (`vectors.rs:251-259`, `:281-282`). Ties order by page id and then chunk id (`vectors.rs:625-628`). The store crate depends on none of sqlite-vec, usearch, hnsw_rs, LanceDB, DuckDB or `half` (`rust/crates/gbrain-store/Cargo.toml` lists `redb` at line 11 and `fjall` as an optional dependency at line 17).

Halfvec: the Rust facts store keeps `halfvec` values as f16 bit patterns, rounded ties to even (`rust/crates/gbrain-store/src/facts/embedding.rs:80-100`). Chunk and take vectors stay plain f32 (`rust/crates/gbrain-store/src/embeddings.rs:121`). The `embedding_image` and `embedding_multimodal` columns read as present at 1024 wide but store nothing (`rust/crates/gbrain-store/src/embedding_catalog.rs:12-16`). A chunk write with an image vector refuses (`src/core/rust-engine/store-members/chunks.ts:19`).

What the Rust engine refuses on `searchVector`: a non-empty `where` (`vectors.ts:85`), any column other than `embedding` (`vectors.ts:76-80`), a brain whose config sets `search_embedding_column` or `embedding_columns` (`vectors.ts:94-97`), and `minTrust`, `suppressFlagged`, `afterDate` and `beforeDate`, which are not in `VECTOR_FILTERS` (`vectors.ts:24-27`, `:35-39`). The pool callbacks (`onVectorPoolMeta`, `hnswIterativeScan`, `vectorLegacyGuard`) are ignored because an exact scan has no pool (`vectors.ts:30-38`). `cosinesByChunkIds` is served as an exact scan and returns 0 for a stored vector of another width or a zero norm, as the SQL rescore does (`rust/docs/store/vectors.md:108-114`). The facts vector search (`facts.ts:606-641`) and the hybrid RRF stay in TypeScript (`src/core/search/hybrid.ts:62`, `:1470`).

Recommended parity test: compare the top-k of the Rust path against `vector_cosine_ops` exact order on a fixture (the `exact` branch already exists as a reference). The repo has such a test, `test/vector-embedding-parity.test.ts`, which runs every `searchVector` case on the Rust arm and on PGLite (`rust/docs/store/vectors.md:102-105`).

---

### 2. Full-text search

#### 2.1 Columns, indexes, and triggers

| Object | Where | Notes |
|---|---|---|
| `pages.search_vector tsvector` | `src/schema.sql:1249` (`ALTER TABLE pages ADD COLUMN IF NOT EXISTS search_vector tsvector`) | Page-grain keyword vector: title (A), timeline (C), timeline_entries (C). |
| `idx_pages_search` GIN on `pages.search_vector` | `src/schema.sql:1251` | |
| `idx_pages_title_search` GIN on `ts_filter(search_vector, '{a}')` | `src/schema.sql:1253` (also `pglite-schema.generated.ts:721`) | Expression GIN, weight-A slice, used for title-only matches. `ts_filter` is a Postgres function (weight filter), not user-defined here. |
| `update_page_search_vector()` trigger function | `src/schema.sql:1262-1294` (also generated body in `src/core/fts-language.ts:208-234`) | `title` as weight A; first 65,536 chars of timeline (weight C), or of `timeline_lead` when `pages.timeline` is NULL (`schema.sql:1283-1285`); first 32,768 chars of joined timeline_entries (weight C). Comment at `:1255-1258` says the cap avoids the 1 MB tsvector limit. On UPDATE the function raises `writer_coordinator_required` when `timeline_entries` is under RLS and the role has no readable policy (`schema.sql:1267-1279`). |
| Trigger `trg_pages_search_vector` | `src/schema.sql:1296-1300` (`BEFORE INSERT OR UPDATE OF title,timeline`); re-created by `src/core/page-state/projection-schema.ts:10` (`schema.sql:2751-2755`) | The re-created trigger adds `timeline_lead` to the `UPDATE OF` list when the column exists (`schema.sql:2754`). |
| `content_chunks.search_vector TSVECTOR` | `src/schema.sql:397` | Chunk-grain. |
| `idx_chunks_search_vector` GIN | `src/schema.sql:421` | |
| `update_chunk_search_vector()` trigger (`NEW.search_vector := A(doc_comment,symbol_name_qualified) || B(chunk_text)`) | `src/schema.sql:447-461`; body generator `src/core/fts-language.ts:236-244` (`chunkSearchVectorTriggerFnSql`) and `:188-192` (`chunkSearchVectorSql`) | Trigger `chunk_search_vector_trigger`, `BEFORE INSERT OR UPDATE OF chunk_text, doc_comment, symbol_name_qualified` (`schema.sql:457-461`). Note: the literal `'english'` in schema.sql:450-452 is rewritten by `applyFtsLanguagePolicy` (`fts-language.ts:105-111`). |
| `gbrain_fts_input(text)` (CJK/ASCII boundary spacer, regex) | `src/schema.sql:432-440`; source `src/core/fts-language.ts:154-161` | `regexp_replace` twice on CJK class `[一-鿿぀-ゟ゠-ヿ가-힯]` vs `[A-Za-z0-9]`. Applied before every `to_tsvector`. |
| `factsFtsDocument` / `idx_facts_fts` expression GIN on facts | `src/core/fts-language.ts:131-139` (`to_tsvector('<lang>'::regconfig, fact || ' ' || replace(entity_slug,'-',' '))`, partial index `WHERE expired_at IS NULL`) | The config must be a literal in the expression index. |

Trigger ordering and visibility work as follows. The chunk trigger does not re-run on embedding-only updates because it fires on `UPDATE OF` the text columns (comment at `schema.sql:442-446`). Rust must mirror: keyword vector recomputed only when `chunk_text`, `doc_comment`, or `symbol_name_qualified` changes.

#### 2.2 Text search configuration

| Item | Where |
|---|---|
| Config name from env `GBRAIN_FTS_LANGUAGE`, default `english` | `src/core/fts-language.ts:27, 55-75` |
| Validation `^[a-z][a-z0-9_]*$`, used for SQL interpolation | `src/core/fts-language.ts:27, 64-71` |
| Rewrite schema literal `to_tsvector('english',` to chosen config | `src/core/fts-language.ts:105-111` |
| Per-language reindex with marker key `fts.reindex_in_progress` | `src/core/fts-language.ts:38`; command `src/commands/reindex-search-vector.ts` (232 lines) |
| Migration that stamped trigger functions | `src/core/schema-migrations/v123-configurable-fts-language.ts` |
| Page keyword vector SQL builder | `src/core/fts-language.ts:183-185` (`pageSearchVectorSql`) |
| Statement that tells which name heads match which query terms after stemming | `src/core/fts-language.ts:118-123` (`headStemsSql`, uses `plainto_tsquery`) |
| Doc: multi-language FTS guide mentions unaccent + Portuguese stemmer config `pt_br` | `src/core/fts-language.ts:13-16` (refers to `docs/guides/multi-language-fts.md`) |

Important: the default is English Snowball stemming and English stop words. Changing `GBRAIN_FTS_LANGUAGE` changes stemming for all rows and requires reindex. An embedded Rust engine needs its own analyzer config and the same reindex trigger semantics.

#### 2.3 Query functions and ranking

| Function | Use | Where |
|---|---|---|
| `websearch_to_tsquery(cfg, q)` | Chunk keyword match (ASCII path) | `src/core/search/keyword-statement.ts:73-76`; `src/core/search/title-statement.ts:76-89` (`boundWebsearchQuery`, `gbrain_fts_input` wrapped) |
| `ts_rank(search_vector, tsq)` | Chunk score, times a phrase factor | `src/core/search/keyword-statement.ts:78` |
| `ts_rank_cd` (cover density) | Title match ranking | `src/core/search/title-statement.ts:89` |
| `ts_filter(search_vector, '{a}')` | Restrict to weight A (title) | `src/core/search/title-statement.ts:87-89`, `src/core/engine-sql/titles.ts:36` | The weight-A slice is used when `safeChunks` or `dialect.relaxed` is set, otherwise the whole `search_vector` is matched and ranked (`title-statement.ts:87-89`). |
| `phraseto_tsquery` phrase boost (x2 factor, `KEYWORD_PHRASE_FACTOR = 2`) | `CASE WHEN vector @@ phraseto_tsquery(cfg, q) THEN 2 ELSE 1` | `src/core/search/sql-ranking.ts:477-483`; used when `opts.keywordPhrase` set (`keyword-statement.ts:78`) |
| Score factor per source/slug (`buildSourceFactorCase`) | `((rank) * factor)::float8` | `src/core/search/keyword-statement.ts:84-86` |
| Title OR variants (given-name variants `#7471`) | `(websearch_to_tsquery(...) || websearch_to_tsquery(...))` | `src/core/search/title-statement.ts:79-86` |
| Strict match, then OR fallback when strict is short | `src/core/search/keyword-statement.ts` (strict only for count), `src/core/search/keyword-or-narrow.ts`, `keyword-or-rarity.ts` | The keyword arm of hybrid runs OR fallback, direct callers strict. |
| Dedup to best chunk per page: `SELECT DISTINCT ON (page_id) ... ORDER BY page_id, score DESC, chunk_id ASC` | `src/core/search/keyword-statement.ts:154` | Keyset pagination after `(score DESC, page_id ASC)` at `:142-146` and `:158`; `score` is float8 so cursors round-trip. |
| Keyword count capped at 10,000 + 1 | `src/core/search/keyword-count-text.ts:9` (`KEYWORD_COUNT_CAP`), `src/core/search/keyword-statement.ts:33-35, 112-118` (`LIMIT ${KEYWORD_COUNT_CAP + 1}`) | The count is a `DISTINCT cc.page_id` over the text match, unioned with the slug-handle arm. |
| Slug-handle arm (a query word that is a page slug basename also returns that page) | `src/core/search/keyword-handles.ts:41-66` (`slugHandles`, `handleMatchSql`: `regexp_replace(slug, '^.*/', '') = ANY($n::text[])`), `src/core/search/keyword-statement.ts:81-82, 87, 124-147` | Skipped for CJK queries (`keyword-statement.ts:82`). The handle arm scores `(1 + rank) * factor`, so a handle hit outranks a plain text hit. The pages statement unions both arms and keeps the best chunk per page. |
| `ts_headline` | not used (0 matches) | Snippets come from chunk text. |

Ranking: `ts_rank` default normalization 0; weights D/C/B/A = 0.1/0.2/0.4/1.0 are Postgres defaults. The code does not pass a custom weight array (not found in `src/`). A Rust engine must compute the same per-lexeme term frequency and weight arithmetic to match ordering; BM25 will not match it numerically.

Hybrid (`src/core/search/hybrid.ts`, `hybrid/*`): keyword rank is only used as the list order in RRF; the raw `ts_rank` value does not reach fusion, except as a sort key inside each arm (`keyword-statement.ts:158`). So a BM25 engine that preserves the list order produces the same RRF fused ranking, but the per-page ranking within keyword arm and the `score` numbers exposed in `score_details` change.

Rust store at the pin, the store did not take the FTS5 or tantivy rows of 2.6. It carries a port of PostgreSQL 18.6 full-text search for the `english` configuration, so ranking is `ts_rank`, not BM25. `rust/crates/gbrain-store/src/keyword/tsearch.rs:1-20` ports `to_tsvector`, `setweight`, `||`, `plainto_tsquery` (`:799`), `phraseto_tsquery` (`:808`), `websearch_to_tsquery` (`:966`) and `@@`. `keyword/rank.rs:21` holds the default weights `[0.1, 0.2, 0.4, 1.0]`, `ts_rank` is at `rank.rs:138` and `ts_rank_cd` at `rank.rs:333`. The stemmer is a port of the `english_stem` dictionary and the `english.stop` list (`keyword/stem.rs:1-3`). The phrase factor is `KEYWORD_PHRASE_FACTOR = 2.0`, applied when `keywordPhrase` is on (`keyword/page_search.rs:12`, `:46`). The slug-handle arm scores `(1 + ts_rank * phrase) * factor` (`page_search.rs:9-10`). The count cap `KEYWORD_COUNT_CAP = 10_000` matches the TypeScript value (`page_search.rs:43`). The best chunk per page takes the highest score and then the lowest chunk id, the `DISTINCT ON` order (`page_search.rs:120-143`). `searchTitles` ranks with `ts_rank_cd` (`keyword/titles.rs:403`), and chunk search ranks with `ts_rank` (`keyword/chunk_search.rs:85`).

The TypeScript side refuses what the store does not answer exactly. Every keyword member refuses a text search configuration other than `english` (`src/core/rust-engine/store-members/keyword.ts:78`), a CJK query (`keyword.ts:77`), and any option it does not apply (`keyword.ts:75-100`). `searchKeywordChunks` refuses a non-empty `type`, `types`, `where` or `exclude_slugs`, because the SQL engines disagree on them (`keyword.ts:66`, `:86-91`). `requireSafeChunks`, `minTrust` and `suppressFlagged` refuse unless the member serves `excludePrivate` as the page policy (`keyword.ts:68`, `:94-98`). No `ts_headline` exists in the store, as in `src/` (0 matches).

#### 2.4 Tokenization and stemming

- Postgres parser + Snowball English stemmer + English stop words (default config). Behaviour of `to_tsvector('english', ...)`: lowercase, stop-word removal, Porter2-style stemming, numbers and emails tokenized by the default parser. Exact token boundaries differ from any Rust tokenizer. Example differences: hyphenated words, URLs, and `Redis7`-style mixed alnum (the code splits CJK/ASCII boundaries with `gbrain_fts_input` precisely because the Postgres parser keeps `升级PostgreSQL17` as one lexeme, see `fts-language.ts:143-153`).
- Caps: tsvector lexeme strings max 1 MB; page vector truncated to 65,536 + 32,768 characters (`fts-language.ts:163-173`). Text beyond the cap is not keyword-searchable (chunks still are). Parity-relevant: a Rust engine that indexes the full timeline would return extra keyword hits. The Rust store keeps the same caps: 65,536 timeline characters (`rust/crates/gbrain-store/src/keyword/titles.rs:73`) and 32,768 timeline-entry characters (`titles.rs:75`), and a tsvector whose string area passes `MAXSTRPOS = (1 << 20) - 1` bytes refuses as `string is too long for tsvector` (`keyword/tsearch.rs:34`, `:169-183`). A page whose vector overflows matches nothing and the search does not fail (`titles.rs:201`).

Rust store: the tokenizer, the Snowball English stemmer and the English stop words are ported, not replaced (`keyword/tsearch.rs:12-17`, `keyword/stem.rs:1-3`). `gbrain_fts_input` is ported too, as two passes over CJK-to-alphanumeric and alphanumeric-to-CJK boundaries, and it does nothing when the text has no CJK character (`keyword/tsearch.rs:410-440`). The store keeps no `search_vector` column. It rebuilds vectors from text, behind a 64 MiB process-wide vector cache (`keyword/vector_cache.rs:1-12`). Whether the stemmer matches Postgres on every word is not verified here.
- Sanitization: page timeline is sanitized before indexing ("never the raw column ... private or withdrawn fence text", `fts-language.ts:175-182`).

#### 2.5 CJK keyword search

| Item | Where |
|---|---|
| Detect CJK: `CJK_SLUG_CHARS = 一-鿿 ぀-ゟ ゠-ヿ 가-힯` | `src/core/cjk.ts:19-21, 74-76` |
| CJK terms split on whitespace, Korean particle stripped; a quoted phrase is one exact substring; a bare `OR` makes alternatives, each an AND group of terms | `src/core/cjk.ts:235-292` (`stripKoreanParticle`, `cjkMatchGroups` at `:254`, `cjkMatchAlternatives` at `:267`, `cjkMatchTerms` at `:290`) |
| CJK chunk predicate: every term as `LIKE` (caseless) or `ILIKE`, `ESCAPE '\\'`, joined with AND inside a group and with OR between groups | `src/core/search/keyword-statement.ts:56-67`; `src/core/search/cjk-keyword-sql.ts` (header 1-20) |
| CJK ranking: term frequency `(len - len(replace(text, term, ''))) / len(term)`, sum across terms, plus contiguous-phrase bonus and `position()` tiebreak | `src/core/search/keyword-statement.ts:68-71`; `src/core/search/cjk-keyword-sql.ts:1-20`. The any-term variant scores `MATCHED_TERM_WEIGHT * match_tier + LEAST(tf_rank, 999)` and orders by `match_tier DESC, tf_rank DESC, page_id ASC, chunk_id ASC` (`cjk-keyword-sql.ts:58, 148, 294`) |
| CJK full path, OR fallback when strict falls short (`orFallback`, `#6043`) | `src/core/engine-sql/cjk-search.ts:15-18, 91-94` |
| Candidate cap `CJK_CANDIDATE_CAP = 2000` (capped unordered LIKE scan) | `src/core/engine-sql/cjk-search.ts:55` |
| PGLite capped path after `PGLITE_CJK_CAPPED_CHUNKS = 50,000` (planner `reltuples`) | `src/core/engine-sql/cjk-search.ts:56, 153-156, 172-181` |
| Deadline split: 2/3 full scoring, 1/3 capped retry; statement_timeout via `set_config` | `src/core/engine-sql/cjk-search.ts:112-148, 185-191` |
| Doc: "ILIKE scan ... not index-accelerated; install pgroonga or zhparser" | `src/core/engine-sql/cjk-search.ts:35-38` |

Key facts: the CJK path does not use `tsvector` at all. It is a substring scan. Ranking is term-frequency arithmetic, which is reproducible exactly in Rust (use char-count semantics; note `LENGTH()` on text counts characters, not bytes). `ILIKE` case-folding on CJK characters is a no-op, but on mixed Latin terms it is locale/ASCII-based in Postgres; SQLite's `LIKE` is ASCII case-insensitive only. A Rust engine must lowercase per Postgres ILIKE rules or match only ASCII folding, and check that term.toLowerCase()===term.toUpperCase() routing (`keyword-statement.ts:65`) is preserved.

Rust candidates for CJK:

| Candidate | Fit | Risk |
|---|---|---|
| FTS5 `trigram` tokenizer (SQLite) | Substring match over any script; works for CJK (3-grams). | Trigram needs >=3 chars; 1-2 char CJK terms (common in Chinese/Japanese) would not match via the index; must fall back to LIKE. Case-folding only ASCII. |
| tantivy with `lindera` (Japanese, Korean) or `jieba-rs` (Chinese) tokenizer | Real word segmentation, BM25. | Segmentation output differs from the current substring behaviour (`升级` vs `升级PostgreSQL`). Ranking is BM25, not the TF formula. Different recall. |
| Keep the substring scan in Rust over the chunk table (exact replica of ILIKE + TF formula) | Exact parity with the current behaviour. | No index; O(corpus) per query. Current code already has a capped mode for large corpora. |

Rust store at the pin, the third candidate (a substring scan with the TypeScript scoring) is the one the store took. No FTS5 trigram, tantivy or segmenter is used. `search_keyword_cjk` is at `rust/crates/gbrain-store/src/keyword/cjk.rs:186` and the addon exports it (`rust/crates/gbrain-napi/src/families/keyword.rs:59`). The header (`cjk.rs:1-40`) states the same rules as the TypeScript builder:
- The match is `LIKE` or `ILIKE` over the term as a plain substring, and `ILIKE` lowers both sides per character with `pg_lower` (`cjk.rs:10`, `:105-129`).
- A term count is `(LENGTH(t) - LENGTH(REPLACE(t, x, ''))) / LENGTH(x)`, which the code computes as non-overlapping matches (`cjk.rs:149-155`). The position term is `1.0 / position`, in characters (`cjk.rs:157-162`).
- The OR variant scores `1000 * matched + score` (`cjk.rs:23-24`, `:55-56`, `:326-332`) and ties break by page id then chunk id (`cjk.rs:24-25`).
- The bounded arm uses an exact chunk count where PGLite reads the `reltuples` estimate, and it takes candidates in ascending chunk id where PGLite scans in heap order (`cjk.rs:31-41`).

No TypeScript member serves it. `searchKeywordCjk` is not among the served members, and the TypeScript keyword members refuse any query with a CJK character (`src/core/rust-engine/store-members/keyword.ts:77`). The Rust header does not mention the quoted-phrase OR groups that `cjkMatchGroups` builds (`src/core/search/cjk.ts:254`), so parity for quoted CJK phrases is not verified. A CJK deadline split like `cjk-search.ts:112-148` was not found in the Rust file (`rg -n 'deadline|timeout|Instant' rust/crates/gbrain-store/src/keyword/cjk.rs` gives no match).

#### 2.6 Rust FTS candidates

| Candidate | Maps to | Parity notes |
|---|---|---|
| SQLite FTS5 (rusqlite `bundled`) with `porter` over `unicode61` | `tsvector` + `websearch_to_tsquery` (via custom parser) + `ts_rank` (via `bm25()`) | FTS5 `porter` is Porter (not Snowball English): stems differ on some words. Stop words are not removed by default. Positions and per-column weights exist via `bm25(t, w1, w2, ...)` (column weights, not per-lexeme weights). Phrase search is native (`"..."`). OR/AND/NOT syntax differs from websearch syntax: must translate. |
| tantivy | BM25 index with stemmer (English), custom analyzers, lindera/jieba. | BM25 score != ts_rank. Query syntax needs translation (tantivy query parser vs websearch). Multi-field boost replaces setweight. Per-document 1 MB cap does not exist, so truncation must be done explicitly. |
| DuckDB FTS extension | BM25 in SQL. | Extension stability; BM25 variant differs. |
| Hand-rolled inverted index in Rust over redb or fjall | Full control of tokenization and TF scoring. | Largest effort; must rebuild on each config change; must mirror `ts_rank` normalization exactly if scores are exposed. |

The Rust store took a hand-rolled index over redb, with no FTS5, tantivy or DuckDB. The records sit under the `R` key prefix. `R 0x00` is the index state, `R 0x01` and `R 0x02` hold per-lexeme postings for chunks and pages, and `R 0x03` holds title trigrams (`rust/crates/gbrain-store/src/keyword/index.rs:1-14`; `INDEX_VERSION` is 1 at `:48`). Every `Store::write` keeps the postings current while the state record exists (`index.rs:5-7`). A query uses the postings only when the state is `complete` and its version equals `INDEX_VERSION` (`index.rs:75-82`). Otherwise it scans. `GBRAIN_RUST_KEYWORD_SCAN=1` forces the scan on every call, and it changes speed only (`index.rs:65-73`). The ranker is a port of `ts_rank` and `ts_rank_cd`, not BM25 (`rust/crates/gbrain-store/src/keyword.rs:15, 24-26, 85`), so the recommendation below is the one the store followed. The layout of records above `R 0x03` and the build and writer modules (`index_build.rs`, `index_writer.rs`) are not verified.

For ranking parity, keep `ts_rank`-like scoring in Rust (own TF/weight formula on the same token stream), because downstream code reads score values and phrase factor (x2), source boosts, and RRF weights. If scores are not exposed to agents, BM25 is acceptable and only list order matters for RRF.

---

### 3. pg_trgm (fuzzy title/slug matching)

| Use | Where | Notes |
|---|---|---|
| Extension | `src/schema.sql:4` | |
| GIN trigram index on `pages.title` (`idx_pages_trgm`) | `src/schema.sql:282` | |
| GIN trigram index on `pages.slug` (`idx_pages_slug_trgm`) | `src/schema.sql:287` | |
| Fuzzy title lookup `similarity(title, $partial)` with `title % $partial OR slug ILIKE '%partial%'`, ORDER BY sim DESC LIMIT 5 | `src/core/engine-sql/pages.ts:806-813` | Used for fuzzy slug resolution. |
| Fuzzy title match by name: `title % name`, `similarity(title,name) >= minSimilarity` (default 0.55), tie-break by slug | `src/core/engine-sql/pages.ts:1014-1062` | Comment at `:1021-1025`: `%` lets the GIN index prune candidates when the threshold is at least pg_trgm default 0.3; below 0.3 the explicit comparison runs (`pages.ts:1038-1040`). The scoped arm also requires `source_id = $sourceId` and `deleted_at IS NULL` (`pages.ts:1041-1051`, filters at `:1047-1048`). The unscoped arm has no `deleted_at` filter (`pages.ts:1052-1059`). Ties break by `slug ASC` (`:1049`, `:1057`). |
| `dirPrefix` LIKE filter (`slug LIKE 'prefix/%'`) | `src/core/engine-sql/pages.ts:1037, 1046, 1056` | |
| Title-match module | `src/core/search/title-match.ts` (153 lines), `src/core/engine-sql/titles.ts` (166 lines) | Also uses `websearch` FTS (see section 2). |
| Entity resolution: `lower(p.title) % $2 OR p.slug ILIKE '%' || $3 || '%'`, ordered by `GREATEST(similarity(lower(title), $2), similarity(slug, $3)) DESC, slug ASC` | `src/core/entities/resolve.ts:555-556, 603-604, 910-918` | Raw SQL in the resolver, not an engine member. The count of `similarity` lines in the file is 7 (`rg -c similarity src/core/entities/resolve.ts`). |
| Similar pages by title: `p.title % $3 AND similarity(p.title, $3) >= TITLE_SIMILARITY_FLOOR` | `src/core/similar-pages.ts:39, 58-59` | Served by `idx_pages_trgm`. |
| People candidates: `similarity(lower(p.title), lower($2)) > 0.6` | `src/core/people/candidates.ts:217` | |
| `word_similarity` over takes claims (`searchTakes`) and over page titles and aliases (storage-manifest `find`) | `src/core/engine-sql/takes.ts:353`, `src/core/storage-manifest/find.ts:53-54` | `rg -c word_similarity src` gives 3 line matches. |

Semantics to reproduce: pg_trgm similarity = |trigrams(a) ∩ trigrams(b)| / |trigrams(a) ∪ trigrams(b)|, with words lowercased, non-alnum splitting, each word padded with two leading spaces and one trailing space. `word_similarity` is used in 3 lines (`takes.ts:353`, `storage-manifest/find.ts:53-54`). `%` uses the global `pg_trgm.similarity_threshold` (default 0.3), which is a session GUC: a Rust implementation must pin the same threshold or it will return different candidate sets. The code relies on the `%` pre-filter only as an optimization, so for `minSimilarity >= 0.3` a brute-force Rust similarity over all titles gives the same winners, provided the tie-break is replicated (`ORDER BY sim DESC, slug`).

Rust candidates:
- Implement trigram similarity directly over an in-memory or indexed trigram table (small: titles and slugs). Exact, no extension needed.
- Alternatively use an FTS5 trigram tokenizer plus a Jaccard computation in code. Parity risk: FTS5 trigram tokenizer does not pad words the same way as pg_trgm.
- `strsim` crate has Jaro/Levenshtein, not pg_trgm trigram Jaccard; do not use it as a drop-in.

Rust store at the pin, it took the first candidate, a direct port of the pg_trgm scorer, with no extension and no FTS5. `rust/crates/gbrain-store/src/keyword/trgm.rs` pads each lowercased alphanumeric word as `"  word "` and takes the 3-character windows (`trgm.rs:6-7`, `:100-110`). `%` uses 0.3, `<%` 0.6 and `<<%` 0.5 (`trgm.rs:30-35`; `keyword.rs:18-24`). `trgm_similarity` is at `trgm.rs:165`. `findByTitleFuzzy` is a served member (`src/core/rust-engine/store-members/keyword.ts:40-48`) with its body at `rust/crates/gbrain-store/src/keyword/title_fuzzy.rs:177`. The ordering is `similarity DESC, slug ASC`, and the `%` prefilter applies only when `minSimilarity >= 0.3` (`title_fuzzy.rs:1-17`, `:186`, `:201`). The unscoped arm reads soft-deleted pages, as the SQL does (`title_fuzzy.rs:14-15`). When the keyword postings are complete, the store reads only pages whose titles share enough trigrams, kept as `R 0x03` keys (`title_fuzzy.rs:18-19`, `keyword/index.rs:12`). Otherwise it scores every page.

A Rust body for the entity lookup exists (`keyword/entity_fuzzy.rs:48`, cap 5 at `:27`, `% 0.3` threshold at `:61`) and the addon exports it (`rust/crates/gbrain-napi/src/families/cli_entities.rs:233`). No TypeScript member serves it, because `entities/resolve.ts` runs the SQL itself (`resolve.ts:555-604`), and `executeRaw` is refused by the Rust engine (`src/core/rust-engine/members.ts:32`). Entity resolution on a Rust brain end to end is not verified. `word_similarity` is ported (`keyword.rs:18-24`) and used for takes (`rust/crates/gbrain-store/src/takes.rs:1303-1323`, threshold 0.6). Whether a TypeScript member serves that takes search is not verified. The storage-manifest `find` query is raw SQL, so the Rust engine does not serve it (`members.ts:32` refuses `executeRaw`).

---

### 4. JSONB

#### 4.1 Columns and where JSONB is stored

| Column | Where |
|---|---|
| `pages.frontmatter JSONB NOT NULL DEFAULT '{}'`, GIN `idx_pages_frontmatter` (jsonb_ops, default) | `src/schema.sql:112, 281` |
| `sources.config JSONB NOT NULL DEFAULT '{}'::jsonb` | `src/schema.sql:32` |
| `gbrain_try_jsonb(text) -> jsonb` (returns NULL on invalid JSON) | `src/schema.sql:60-67` |
| `links.edge_metadata JSONB`, `links` uniqueness `NULLS NOT DISTINCT` | `src/schema.sql:482, 506, 585-586` |
| `raw_data.data JSONB`, `timeline` / `page_versions.frontmatter JSONB` | `src/schema.sql:638, 686` |
| `minion_jobs.data`, `result`, `progress`, `stacktrace JSONB DEFAULT '[]'`, `submission_authority JSONB` | `src/schema.sql:1320-1342` |
| `op_checkpoints.completed_keys JSONB` with `jsonb_typeof = 'array'` CHECK | `src/schema.sql:887-888` |
| `mcp_request_log.params` | `src/schema.sql:760` |
| `oauth_clients.federated_read` GIN (jsonb ops) | `src/schema.sql:812` |
| `calibration_profiles.active_bias_tags` GIN | `src/schema.sql:1749` |
| `grant_audit.before_grant/after_grant JSONB` | `src/schema.sql:822-823` |
| `persistence_*` JSONB columns | `src/schema.sql:2469-2708` (generated region) |

#### 4.2 Operators and functions used

| Feature | Where | Behaviour |
|---|---|---|
| `@>` containment (frontmatter filter) | `src/core/search/frontmatter-where.ts:1-20` | `p.frontmatter @> $n::text::jsonb` per accepted form; matches scalar equality or list containment (a list field contains a value). Served by GIN `idx_pages_frontmatter`. A string like "2024" also matches the number 2024 (adds JSON number form). |
| `->>` extraction | `src/core/search/keyword-statement.ts:149-163` (`p.frontmatter->>'message_id'`, `'thread_id'`, `'subject'`) | Text extraction, NULLIF for empty. Regex trim `regexp_replace(..., '^[[:space:]]+|[[:space:]]+$', '', 'g')`. |
| `jsonb_set`, `jsonb_agg`, `jsonb_build_object`, `jsonb_typeof`, `jsonb_array_elements(_text)`, `jsonb_to_recordset` | Widely used (see counts); e.g. `src/core/batch-rows.ts:1-20` (bulk insert via `jsonb_to_recordset(($1::jsonb)->'rows')` to avoid array literal problems), `src/core/schema-migrations/*`, `src/commands/repair-jsonb.ts` | `jsonb_build_object` is used to build DETAIL strings in trigger error messages (`src/schema.sql:326`). |
| `jsonb_path_query` (SQL/JSON path) | `src/schema.sql:2439-2440` in `gbrain_refuse_purging_derivation()` (starts `:2413`); the same text in `src/core/page-body/schema.ts:230-231` and in the two generated schema files | `strict $.** ? (@.type() == "string")` and `.keyvalue().key` walk every string and key of a JSON document. `rg -c jsonb_path src` gives 9 line matches. 4 are generated copies and 1 is `jsonb_path_ops`. |
| `jsonb_path_ops` GIN opclass | `src/core/schema-migrations/v076-minion-jobs-doctor-run-id-index.ts:21` | Index on `minion_jobs.data`. This is a second JSONB GIN index, so "only `pages.frontmatter` has a GIN index" in 4.3 is about `schema.sql` only. |
| `?` key existence | `src/core/engine-sql/persistence-claims.ts:53, 59, 67, 219, 226, 235`; `src/core/engine-sql/persistence-housekeeping.ts:25, 32`; `src/core/repair/failed-writes.ts:178, 214` | Used on `intent` and `data` columns, for example `r.intent ? 'kind'` and `mirror.data ? 'targets'`. The `?|` form was not searched. |
| `gbrain_try_jsonb` | `src/schema.sql:60-67` | Portable `text -> jsonb` with NULL on error (`#7112`). |

Rust note: JSON stored as TEXT in SQLite with `json_extract`/`json_each`, or as `serde_json::Value` in a KV store. Containment `@>` must be re-implemented (no built-in). Key ordering in `jsonb` is canonical (shorter keys first, then bytes, no duplicates); `json` is not. Any code that compares or hashes frontmatter must canonicalize. Number vs string equality: Postgres `jsonb` numeric `2024` and string `"2024"` are different; the code handles both forms explicitly.

Rust store at the pin, it took the second option. JSON stays as `serde_json::Value` in the redb record, not as TEXT in SQLite.
- Key order. `rust/crates/gbrain-store/src/jsonb.rs:1-8` says each stored jsonb field decodes through a helper that gives Postgres key order, so CLI and MCP JSON stay byte-exact. `key_cmp` sorts shorter keys first, then by bytes (`jsonb.rs:18-22`). The last of duplicate keys wins, because the parsed `Map` already did that (`jsonb.rs:2-3`).
- Frontmatter containment. The store has no `@>` operator. `frontmatter_holds` checks that a top-level field equals a value, or is a list with an item equal to it (`rust/crates/gbrain-store/src/keyword/filters.rs:317-327`), and the page filter ANDs the keys (`filters.rs:253`). Numbers compare as `f64` (`filters.rs:310-315`). The TypeScript member builds the forms per key, including the numeric and boolean reading of a string (`src/core/rust-engine/store-members/keyword.ts:139-148`), and it passes `where` to page-grain keyword members (`keyword.ts:123`). It refuses a `where` that is not an object, or a list that is empty (`keyword.ts:141-148`).
- Where `where` is refused. `searchVector` refuses a non-empty `where` (`store-members/vectors.ts:85-86`). The chunk-grain keyword members refuse page filters (`keyword.ts:66`, `:86-91`).
- No SQL/JSON functions. `rg -n 'jsonb_to_recordset|jsonb_path' rust/crates` gives 5 lines, and all 5 are comments that name the SQL the Rust code mirrors (for example `rust/crates/gbrain-store/src/takes/reads.rs:124`, `embedding_install.rs:3`). The Rust store decodes rows itself, so it has no bulk-row JSON path to port. Whether each batch member that uses `batch-rows.ts` is served is not verified. The JSONB layers inside config and `minion_jobs` are not verified.

#### 4.3 Index and performance

- JSONB GIN indexes in `schema.sql` are `idx_pages_frontmatter` (`:281`), `oauth_clients.federated_read` (`:812`) and `calibration_profiles.active_bias_tags` (`:1749`). `minion_jobs.data` has a `jsonb_path_ops` GIN index built by migration v076 (`v076-minion-jobs-doctor-run-id-index.ts:21`). `sources.config` and `links.edge_metadata` have none. Only `pages.frontmatter` serves search filters.
- The frontmatter filter is ANDed into keyword/vector WHERE clauses (`keyword-statement.ts:100`, `title-statement.ts:100`, `cjk-keyword-sql.ts:234`; the helper is `frontmatterWhereSql` at `frontmatter-where.ts:77`).

---

### 5. Recursive CTEs (graph and walks)

| Use | Where | Behaviour |
|---|---|---|
| BFS by layers over links (`bfsWalkCtes`), `visited` array via `bfs.visited || n.next`, depth bound `maxLayer`, `DISTINCT` on frontier | `src/core/engine-sql/links.ts:594-652` (comment at `:594-608`: "each recursive row is one whole BFS layer ... simple paths"; `bfsWalkCtes` at `:610`); `links.ts:674` (`WITH RECURSIVE ${bfsWalkCtes(...)}` in `traverseGraph`, `:660`) | Replaces a per-path CTE that took 22 s on a 12-page clique at depth 5 (`:604`). |
| `walk(id, depth, pos)` with `row_number() OVER (ORDER BY b.depth, u.ord)`, row cap | `src/core/engine-sql/links.ts:646`; cap `TRAVERSE_WALK_ROW_CAP = 20000` (`src/core/engine-constants.ts:48`), applied as `budget = cap + 1 - cardinality(bfs.visited)` at `links.ts:626` | Ordering is depth then insertion order `u.ord`. Cap cut point depends on `pos` ordering: parity-sensitive. |
| Edge extraction at depth < depth, one-past-shallower endpoint rule | `src/core/engine-sql/links.ts:712-810` (`traversePathsDetailed` at `:712`, rule comment `:729`, `WITH RECURSIVE ${walk}, ${visited}` at `:785`) | Returns each edge once with depth+1; sorts by `depth, from_slug, to_slug, from_source_id, to_source_id` (`:787`). Dedup key `from|to|type|depth` (`:800`). |
| `get_links`/`get_backlinks` neighbour expansion | `src/core/engine-sql/links.ts` | Not individually reviewed. |
| Retirement chain fold (`chain` CTE, hop cap `MAX_RETIREMENT_HOPS = 5`) | `src/core/engine-sql/graph-rank.ts:128-171` (`chain` at `:137`); constant `src/core/entities/resolve.ts:235` | Uses `DISTINCT ON (c.start_id) ... ORDER BY c.start_id, c.hop` to pick the shallowest fold target (`graph-rank.ts:147, 152`). |
| Rank entities aggregate (`edges`, `ends`, `neighbors`) | `src/core/engine-sql/graph-rank.ts:120-203` (`edges` at `:172`, `ends` at `:178`, `neighbors` at `:184`) | `DISTINCT` triples, `MATERIALIZED` CTEs, `NULLS`/`IS DISTINCT FROM` on mention links. Cost ~3 s for 200k pages and 985k links on Postgres 16 (`:41-42`). |
| Read enrichment backlink walk | `src/core/search/read-enrichment.ts:55` | |
| Source config recursion | `src/core/source-config-sql.ts:15` | |
| Page-type pairs | `src/core/onboard/checks.ts:667`; `src/core/engine-sql/doctor-search.ts:49` (same query for the doctor) | |
| Stale-chunk occurrence walk | `src/core/page-body/projection.ts:66` (`STALE_CHUNKS_SQL`) | |
| Minion job tree / cancel / descendants | `src/core/minions/job-insight.ts:209` (`tree`) and `:224` (`walk`), `src/core/minions/authorize-legacy.ts:57`, `src/core/minions/queue.ts:1060`, `src/core/minions/legacy-cancel.ts:42` | Parent/child job trees. |
| Capacity forecast walk | `src/core/persistence/capacity-forecast.ts:141` | |
| Terminal lineage | `src/core/persistence/terminal-classify.ts:502`; `src/core/engine-sql/doctor-terminal.ts:75, 138`; `src/core/engine-sql/persistence-housekeeping.ts:38, 70` | |
| Reachability for write-gate holds | `src/core/engine-sql/hold-binding.ts:27`; `src/core/write-gate-binding.ts:35`; migration `src/core/schema-migrations/v333-hold-page-id.ts:34, 46` | |
| Member-facts access check | `src/core/access/member-facts.ts:193` | |
| Owner-only mark lineage | `src/core/schema-migrations/v320-owner-only-lineage.ts:46`; `src/core/schema-migrations/v322-owner-only-marks.ts:133, 191` | `v320:46` and `v322:133` sit inside `RETURN EXISTS (...)` function bodies. `v322:191` is a one-time seed. |

Count: `rg -c 'WITH RECURSIVE' src --glob '!*.test.ts' --glob '!*generated*'` gives 27 lines in 21 files, and none is generated (the generated schema files copy `schema.sql`, which has no recursive CTE). The table above lists every site.

Rust replacement: SQLite supports `WITH RECURSIVE` with `UNION ALL`, but not array `||`/`ANY` or `row_number` tie semantics identical to PG for `ORDER BY ... u.ord`. The cycle guard in the code is an array `visited` (`links.ts:628-633`). In Rust, BFS in code with a `HashSet` is simpler and faster. Parity points: the layer order, the row cap (which rows are kept when the cap hits), and the "one-past-shallower endpoint" depth rule.

Rust store at the pin, it took the second option, a BFS in code with no SQL engine.
- Cap and layers. `TRAVERSE_WALK_ROW_CAP` is 20,000 (`rust/crates/gbrain-store/src/links.rs:39-40`). `bfs_walk` returns `(page id, depth)` in visit order, one layer at a time (`links.rs:490-555`, budget at `:515`). The cap cuts the walk at `:917` and at `:1001-1002`, where `walk_truncated` is `walk.len() > TRAVERSE_WALK_ROW_CAP`.
- Served members. `traverseGraph`, `traversePaths` and `traversePathsDetailed` are served (`src/core/rust-engine/store-members/graph.ts:10-17`). Temporal, privacy and keyset-page options refuse (`graph.ts:1`). `traverseGraph` accepts only `sourceId`, `sourceIds` and `frontierCap` (`graph.ts:11-12`).
- Other walks. `relational_fanout` is at `rust/crates/gbrain-store/src/link_queries.rs:1312` and `relational_chain_hop` at `:1501`. The retirement fold uses `MAX_RETIREMENT_HOPS = 5` (`rust/crates/gbrain-store/src/cli_reads/reads.rs:40`, enforced at `:800`). The job-cancel cascade is capped at depth 100 (`rust/crates/gbrain-store/src/jobs/sweeps.rs:41`).
- Not served. The queries that run through `executeRaw` (job trees, capacity forecast, doctor lineage, stale-chunk walk) are refused with the rest of that class (`src/core/rust-engine/members.ts:32`). That statement is true of the call sites that use `executeRaw`. A site that goes through a named engine member is not covered, and which sites do is not verified.
- Not verified. Layer order and cut point equal to the SQL on a graph that crosses the cap; the checked-in tests were not run.

---

### 6. Other SQL features that an embedded store must emulate

#### 6.1 Upsert, returning, and uniqueness

| Feature | Count / key sites | Notes |
|---|---|---|
| `INSERT ... ON CONFLICT ... DO UPDATE` (upsert) | very widespread (`ON CONFLICT` 524 line matches across `src/`); examples `src/core/engine-sql/pages.ts`, `links.ts`, `facts.ts`, `takes.ts` | SQLite supports UPSERT (3.24+). Must check `DO UPDATE ... WHERE` and `EXCLUDED.` semantics. |
| `RETURNING` | 671 line matches | SQLite 3.35+ supports RETURNING. |
| `UNIQUE NULLS NOT DISTINCT (from_page_id, to_page_id, link_type, link_source, origin_page_id)` | `src/schema.sql:582-586` (PG15+). The `link_transitions` table starts at `src/schema.sql:3388` and its index is at `:3404`. | **Parity risk**: SQLite (and PG default) treat NULLs as distinct in UNIQUE. The Rust store must enforce NULL-equal uniqueness in code or with a COALESCE expression index. |
| `UNIQUE (origin_page_id, producer, ref_kind, target_source_id, target_ref)` | `src/schema.sql:611` | |
| Composite keys with `source_id` | throughout (`pages.source_id`, `links`) | |

#### 6.2 Batch patterns: ANY, UNNEST, jsonb_to_recordset

| Pattern | Where |
|---|---|
| `col = ANY($n::text[])`, `p.type = ANY(...)`, `p.slug != ALL(...)` | `src/core/search/keyword-statement.ts:99, 101, 105`; `title-statement.ts` |
| `unnest($n::text[])` bulk insert (older; replaced for free text) | 355 line matches `unnest(`. The batch helper explains why the array literal approach was replaced (`src/core/batch-rows.ts:1-20`). |
| `jsonb_to_recordset(($1::jsonb)->'rows')` bulk insert | `src/core/batch-rows.ts:1-20` (used by `addLinksBatch`, `addTimelineEntriesBatch`, `addTakesBatch`) |
| Bind-parameter cap (65535) motivates batch JSON | `src/core/batch-rows.ts:1-20` |

Rust: plain prepared statements in a transaction are sufficient; the array-literal parse issue does not exist in a native binding.

Rust store at the pin, it has no SQL layer at all, so `ON CONFLICT`, `RETURNING`, `unnest`, `LATERAL`, window functions and the other SQL features in 6.1 to 6.3 have no Rust counterpart to port. Each member is Rust code over redb records. What the store does for the uniqueness and ordering rules in this section:
- The `links` unique key. `links.rs:6` names `UNIQUE NULLS NOT DISTINCT (from_page_id, to_page_id, link_type, link_source, origin_page_id)` as the rule. `unique_key` builds a byte key from those fields (`rust/crates/gbrain-store/src/links.rs:70-71`), and a write finds an existing link by that key and updates it in place (`links.rs:639-647`). A duplicate raises the Postgres constraint text `links_from_to_type_source_origin_unique` with class `constraint_violation` (`links.rs:216-219`; `rust/crates/gbrain-store/src/error.rs:35`). How the key encodes a NULL `origin_page_id` is not verified.
- Sort order. `links.rs:19` mirrors `link_type COLLATE "C"` as a byte comparison of Rust `str`.
- `RETURNING`, interval math and UUID generation. Not verified. The store crate declares no `uuid` dependency in `Cargo.toml` (`rg -n uuid rust/crates/gbrain-store/Cargo.toml` gives no match), so how it makes a UUID default is not known from this pass.
- Every statement that the TypeScript side runs through `executeRaw` stays unserved (`src/core/rust-engine/members.ts:32`).

#### 6.3 Window functions, DISTINCT ON, LATERAL, FILTER, GROUPING

| Feature | Count (line matches) | Key sites |
|---|---|---|
| `DISTINCT ON` | 58 | `src/core/search/keyword-statement.ts:154` (best chunk per page), `src/core/engine-sql/graph-rank.ts:147` (fold target). Replace with `ROW_NUMBER() OVER (PARTITION BY ... ORDER BY ...) = 1`. |
| Window `OVER (...)` | 52 | `row_number()` at `src/core/engine-sql/links.ts:646`; SQLite supports window functions since 3.25. |
| `LATERAL` | 158 | Mostly in `vector-statement.ts:518-525` (`CROSS JOIN LATERAL (SELECT ... OFFSET 0)` key probes behind `OFFSET 0` fences). SQLite has no LATERAL; rewrite as correlated subquery or join with the planner forced by the Rust code. |
| `FILTER (WHERE ...)` aggregate | 346 | Used across aggregates; SQLite supports `FILTER` (3.30+). |
| `GROUPING SETS`, `ROLLUP`, `CUBE` | 9 (`rg -c -e 'GROUPING SETS|ROLLUP|CUBE' src` summed; `GROUPING SETS` alone gives 3) | Not studied in depth. The previous map gave 6, and at the old pin `GROUPING SETS` alone also gave 3, so the 6 is not reproducible. |
| `string_agg` | 30 | `src/core/schema-migrations` and `src/core/belief/*`; `summary || ' ' || detail` in the trigger (`fts-language.ts:217`). SQLite has `group_concat` with ordering caveats (no ORDER BY inside group_concat before 3.44). |
| `MATERIALIZED` CTE hints | 85 | Planner fences only; no semantic effect in a new engine. |

#### 6.4 Generated and identity columns, sequences

| Feature | Where | Notes |
|---|---|---|
| `SERIAL` / `BIGSERIAL` primary keys | many (e.g. `src/schema.sql:100` `pages.id SERIAL`, `:358` `content_chunks.id SERIAL`, `:599` `BIGSERIAL`) | Integer ids are visible to users in cursors and some CLI output; keep numeric ids. SQLite `INTEGER PRIMARY KEY` (rowid) is the analogue; `AUTOINCREMENT` differs in reuse behaviour. |
| `page_generation_clock_seq` sequence + `GREATEST` seed | `src/schema.sql:253-275` (sequence at `:255`, seed `:260`) | Monotonic counter via sequence `last_value`; a Rust engine needs an equivalent monotonic counter that survives replay. |
| `UUID DEFAULT gen_random_uuid()` | `src/schema.sql:739`, `:1597`, `:2472-2519` (generated region), `:2840`; also in conditional blocks at `:1938-2021` | Replace with Rust `uuid` v4. |
| `GENERATED ALWAYS AS (COALESCE(staging_id, '00000000-...')) STORED` | `src/schema.sql:2263` (page-body staging key) | SQLite generated columns (3.31+) support STORED. Must reproduce the sentinel UUID. |
| `GENERATED ALWAYS AS (octet_length(files::text)+octet_length(metadata::text)) STORED` | `src/schema.sql:2957` | `octet_length` of text is UTF-8 byte length; SQLite `length()` is characters: use `length(CAST(x AS BLOB))`. |
| `gbrain_count_modifications` statement triggers with `REFERENCING NEW TABLE` | `src/core/planner-stats-schema.ts:24-51` (PGLite only) | Transition tables are not in SQLite; use per-row triggers or app-level counters. |

#### 6.5 Timestamps and interval math

- Columns are `TIMESTAMPTZ` with `DEFAULT now()` (e.g. `created_at ... DEFAULT now()` at `src/schema.sql:57, 118-119`, plain `TIMESTAMPTZ` at `:31, :44`). `interval` appears 971 times as literal intervals (`INTERVAL '72 hours'` in a `src/schema.sql` comment at `:295`, `make_interval`, `now() - interval`). Count is over `src/` and includes TS string literals.
- `COALESCE(p.effective_date, p.updated_at, p.created_at)` used as the date axis in keyword filters (`keyword-statement.ts:102`), with `::text::timestamptz` cast on bound ISO strings (`:103-104`).
- `EXTRACT(` 60 matches; `date_trunc` 16 matches.
- `NOW()` 83 matches.

Rust store at the pin, timestamps are integer microseconds. `iso` prints them as `2026-08-10T12:00:00.000123Z`, with microsecond precision and the form Postgres `to_char` gives (`rust/crates/gbrain-store/src/env.rs:64-65`). The store reads the clock through an `Env` trait with `now_micros` and `clock_micros` (`env.rs:8-11`), so a test can pin it. Whether one transaction reads one `now()` value is not verified.

Rust replacement: store timestamps as integer microseconds or RFC 3339 text in UTC. Parity risks: PG microsecond precision, `now()` is transaction-start time (not statement time), and comparisons of text timestamps must be on normalized UTC strings. `interval` arithmetic needs a small date-math module (`time` or `chrono`).

#### 6.6 Regex and string operators

| Feature | Where | Notes |
|---|---|---|
| `regexp_replace(..., 'g')` | `src/core/fts-language.ts:157` (CJK boundary), `src/core/search/keyword-statement.ts:149` (trim), `src/core/engine-sql/pages.ts`, `src/schema.sql:283` (`regexp_replace(slug, '^.*/', '')` in an expression index for basename lookup) | Needs a Rust regex (`regex` crate) or SQLite `REGEXP` registered function. POSIX class `[[:space:]]` needs translation. |
| `~` (POSIX match) | `src/schema.sql:563` (`link_source ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'`), `src/core/fts-language.ts:160` (`FTS_CJK_BOUNDARY_REGEX`) | CHECK constraint must be enforced in Rust at write time. |
| `LIKE ... ESCAPE '\'` | `src/core/engine-sql/pages.ts:538`, `keyword-statement.ts:65`, `cjk-search.ts` | SQLite supports `ESCAPE`; case-folding differs for non-ASCII. |
| `ILIKE` | 47 matches | SQLite has no ILIKE: emulate with `lower(x) LIKE lower(y)` (ASCII-only lower in SQLite) or a Rust function. The Rust store lowers both sides per character with `pg_lower`, PGLite's `C.UTF-8` table (`rust/crates/gbrain-store/src/keyword/cjk.rs:10`). |
| `COLLATE` | 186 matches (`rg -c -e COLLATE src` summed) | Check for `"C"` vs locale collations used in ORDER BY; mismatch changes sort order for mixed case. Most of the count is in the doctor and access SQL: `engine-sql/doctor-persistence.ts` (20), `doctor-derived.ts` (20), `doctor-sources.ts` (16), `facts-purge.ts` (14) and `access-control.ts` (10). |
| `char_length`, `LENGTH`, `REPLACE`, `position` | `src/core/search/cjk-keyword-sql.ts` | `LENGTH()` counts characters in PG; SQLite `length()` counts characters for TEXT too, but BLOB differs. |
| `unaccent` | 1 match (doc only, `src/core/fts-language.ts:13`) | Not installed in the schema. Multi-language docs suggest unaccent in custom configs. |
| `citext` | 0 | Not used. |

#### 6.7 Advisory locks, row locks, and concurrency primitives (affects the embedded store design)

| Feature | Count | Where |
|---|---|---|
| `pg_advisory_lock` / `pg_try_advisory_xact_lock` | 64 matches (`pg_(try_)?advisory`); `advisory` alone gives 328 | `src/core/db-lock.ts`, `src/core/persistence/*`, `src/core/cycle/*`. Used for cross-process write locks. |
| `SKIP LOCKED` | 36 | `src/core/minions/queue.ts` (job claim). |
| `FOR UPDATE` | 289 | Many (queues, sync). |
| `SET LOCAL statement_timeout` | `src/core/engine-sql/cjk-search.ts:138`, `src/core/vector-prewarm.ts:152`, `src/core/search/vector-settings.ts` | Per-query deadlines (`statement_timeout` via `set_config`). An embedded engine needs an interrupt-based equivalent (e.g. SQLite progress handler / `sqlite3_interrupt`). |
| `pg_stat_activity` probes | `src/core/vector-index.ts:189-254` (zombie CREATE INDEX detection) | Replaced by a single-process lock in the embedded engine. |

Rust store at the pin, none of these primitives exist in the store. It has no advisory lock, no `FOR UPDATE`, no `statement_timeout` and no `pg_stat_activity`. Part 2 sections 3, 4 and 9 give the details with cites. In short, a single writer is the default and an opt-in optimistic mode checks conflicts at commit (`rust/crates/gbrain-store/src/lib.rs:149-151, 227-243`). `lockPageKeys` keeps its locks in memory per transaction layer (`rust/crates/gbrain-store/src/transactions.rs:704`). The store has no statement deadline, so `readLivePageFrontmatter` does not read `timeoutMs` (`src/core/rust-engine/store-members/cli-entities.ts:9-12`) and `countKeywordPages` skips it (`store-members/keyword.ts:84`).

#### 6.8 Planner statistics and ANALYZE

| Item | Where | Notes |
|---|---|---|
| Row-delta planner stats for PGLite (no autovacuum): triggers record modification counts in `planner_stats_deltas`, state in `planner_stats_state` | `src/core/planner-stats-schema.ts:1-51` (tables `pages`, `links`, `facts`, `takes`, `content_chunks`, `timeline_entries`) | PG keeps autovacuum; triggers only applied to PGLite (`sqlFor.pglite`). |
| Threshold `max(500, 10% reltuples)` | `src/core/planner-stats.ts:101-102` | Decides when to ANALYZE. |
| Per-table ANALYZE + watermark publication | `src/core/planner-stats.ts:104-137` (`has_stats`, `stale`), `:137-161` (expression-index stats) | |
| `hnsw` plan proof, `vector_plan` doctor check | `src/commands/doctor/checks/vector-plan.ts` (142 lines) | Checks that the vector query uses the HNSW index. Not portable as-is; a Rust engine would test the chosen path (index vs exact) instead. |
| `reltuples` used as a corpus-size proxy | `src/core/engine-sql/cjk-search.ts:153-156` | The PGLite CJK capping decision (`PGLITE_CJK_CAPPED_CHUNKS`). Rust should use its own row count. |
| Planner GUC tweaks | `src/core/postgres-engine/jit-off-statement.ts` (jit off), `search-settings.ts` | Not needed in embedded. |

Rust store at the pin, it has no planner, so it has no `ANALYZE`, no planner statistics and no fences. `rg -n 'ANALYZE|VACUUM|CONCURRENTLY' rust/crates --glob '*.rs'` gives no match. The seed lists `planner_stats_deltas` and `planner_stats_state` as machine-local tables that it does not copy, with the reason "PGLite planner accounting" (`rust/crates/gbrain-store/src/seed/not_copied.rs:353-361`). `getStats` is served (`src/core/rust-engine/store-members/stats.ts:48`). The `vector_plan` doctor check (`src/commands/doctor/checks/vector-plan.ts`, 142 lines) has no Rust counterpart, because the Rust vector path is an exact scan with no index to prove (Part 1 section 1.6). `reltuples` has no Rust use; the Rust CJK path counts chunks exactly (`rust/crates/gbrain-store/src/keyword/cjk.rs:31-37`).

Rust replacement: SQLite `ANALYZE` exists and writes `sqlite_stat1`, but the planner fences (`OFFSET 0`, `MATERIALIZED`) exist only to stop the PG planner from making bad choices. A new engine should not replicate them; it should keep the observable result (same rows, same ordering, same caps).

---

### 7. Hybrid search and fusion (`src/core/search/hybrid*`)

| Item | Where | Notes |
|---|---|---|
| RRF constant `RRF_K = 60` | `src/core/search/hybrid.ts:62` | Default; override via `rrfK`. |
| Pipeline comment | `src/core/search/hybrid.ts:2-9` | Keyword and vector lists go through RRF, then normalize, boost, cosine rescore and dedup, in that order. Compiled-truth boost 2.0x (`:8`). Cosine blend 0.7 rrf + 0.3 cosine (`:9`). |
| `rrfFusion`, `rrfFusionWeighted` | `src/core/search/hybrid.ts:1465` (`rrfFusionWeighted`) and `:1521` (`rrfFusion`) | Divide by observed max; then boost. Weighted form `w / (k + rank)`. |
| Per-list accumulation with page-level vote key `(source_id, slug)` | `src/core/search/rrf-page-fusion.ts:19-80` (`rrfPageKey` at `:36`, `w / (k + rank)` at `:80`) | Lead chunk carries the page's summed score. |
| Pre-fusion candidate floor | `src/core/search/hybrid.ts:65-84` (`D-3002`) | Keeps the pool deep enough for RRF. |
| Fusion list composition with budget normalization | `src/core/search/fusion-lists.ts:1-30, 65-80, 174-235` | |
| Keyword arm + OR fallback + CJK arm (deadline) | `src/core/search/hybrid/arms.ts` (563 lines) | |
| Vector arm pooling | `src/core/search/vector-pool.ts`, `src/core/search/hybrid/arms.ts` | |
| Page-level RRF (`rrf-page-fusion.ts`) | yes | |
| Dedup | `src/core/search/dedup.ts` | |

RRF is pure arithmetic in JS and it ports unchanged to Rust. Parity depends only on the order each arm returns. Keyword order = `score DESC, page_id ASC` (`keyword-statement.ts:157-159`). Vector order = `score DESC NULLS LAST, page_id ASC, chunk_id ASC` (`vector-statement.ts:595`). Tie-breaking must match these or RRF rank numbers shift.

Rust store at the pin, it does not implement fusion. `rg -n -i 'rrf' rust --glob '*.rs'` gives no match (the one `reciprocal` hit, `rust/crates/gbrain-store/src/keyword/cjk.rs:19`, is about `1.0 / position`). RRF stays in TypeScript (`hybrid.ts:62`, `:1465`, `:1521`; `rrf-page-fusion.ts:80`), and it reads the arms through the served members. Keyword rows come in the order the Rust store gives. For chunk and page results that order is `score DESC, page_id ASC` (and chunk id on chunk grain), as in `keyword/cjk.rs:23-25` for the CJK arm. Vector rows come from the exact scan with tie order page id then chunk id (`rust/crates/gbrain-store/src/vectors.rs:625-628`). So the map's claim that RRF "ports unchanged" holds, because the port is no port. The parity risk moves to the arm order and to the refusals listed in sections 1 and 2.

---

### 8. Feature-to-user-visible-behaviour map

| Feature | User-visible effect |
|---|---|
| `websearch_to_tsquery` + `ts_rank` | `search`/`query` keyword ranking, `keyword_total` count, cursor pages |
| `ts_rank_cd` on weight-A slice | Title match ranking, `get_page` title fuzzy |
| CJK ILIKE + TF scoring | Chinese/Japanese/Korean keyword hits |
| `pg_trgm similarity` | Fuzzy slug/title resolution (`resolveSlug` fallback), entity matching, `put_page` auto-link reconciliation |
| HNSW cosine | Semantic search ordering, `hasMore`, recall-dependent results |
| `iterative_scan` | Filtered vector search completeness |
| RRF | Final hybrid ordering |
| `frontmatter @>` | `--where key=value` filter on search/query/list |
| Recursive BFS + caps | `traverse`, neighbour graph, `rank_entities` |
| `NULLS NOT DISTINCT` uniqueness | Duplicate link suppression |
| Row-delta ANALYZE | Only performance (and plan-proof doctor checks) |

Rust status for each row is in the section that owns the feature: FTS in 2.3 to 2.6, trigram in 3, JSONB in 4, graph in 5, uniqueness in 6.1, RRF in 7. The vector rows (HNSW and `iterative_scan`) have no Rust counterpart, because the Rust store scans exactly (1.2, 1.6).

---

### Parity risks noted

1. ts_rank vs BM25: scores exposed in `score_details` and used for phrase factor (x2) and source-boost multiplication (`keyword-statement.ts:78-86`) will change if BM25 is used. Only list order survives into RRF. Rust at the pin, the store ports `ts_rank` and `ts_rank_cd`, not BM25 (`rust/crates/gbrain-store/src/keyword/rank.rs:21, 138, 333`), and the phrase factor is applied (`keyword/page_search.rs:12, 46`).
2. Postgres English Snowball stemmer and stop words vs FTS5 porter / tantivy English stemmer: different stems and stop words; query results differ for some terms. Keep config name `GBRAIN_FTS_LANGUAGE`, and rebuild indexes on change. Rust at the pin, the store ports the English stemmer and stop words (`keyword/stem.rs:1-3`, `keyword/tsearch.rs:1-20`), and the TypeScript members refuse any other configuration (`src/core/rust-engine/store-members/keyword.ts:78`). Stems equal to Postgres on every word are not verified.
3. `gbrain_fts_input` CJK/ASCII boundary spacing (`fts-language.ts:154-160`) must be reproduced exactly before tokenization or `Redis7` / `升级PostgreSQL17` queries break. Rust at the pin, `fts_input` ports it (`keyword/tsearch.rs:410-440`).
4. tsvector 1 MB cap is enforced by truncating page text to 65,536 + 32,768 characters (`fts-language.ts:172-173`, `schema.sql:1255-1258`). A Rust index without the same truncation returns extra hits; with truncation it matches. Rust at the pin, the same caps are in place (`keyword/titles.rs:73, 75`; `keyword/tsearch.rs:34, 169-183`).
5. Chunk search_vector trigger fires only on text columns (`schema.sql:457-461`); a Rust writer must not recompute keyword vectors on embedding-only updates, or ordering changes when only vectors change (not parity-visible but costly). Rust at the pin, no `search_vector` column is stored. The store builds vectors from text and keeps keyword postings current in `Store::write` (`keyword/index.rs:5-7`). Whether a write that changes only a vector touches the postings is not verified.
6. `websearch_to_tsquery` syntax (quoted phrases, `or`, `-negation`) must be re-implemented by translation; `plainto_tsquery` / `phraseto_tsquery` (11 and 3 matches) are used for phrase factor and need equivalents. `rg -c plainto_tsquery src` gives 11 line matches and `rg -c phraseto_tsquery src` gives 3. The phrase factor uses `phraseto_tsquery` (`sql-ranking.ts:482`); the `plainto_tsquery` sites are facts and storage-manifest code (Part 1 section 2.1). Rust at the pin, all three parsers are ported (`keyword/tsearch.rs:799, 808, 966`).
7. CJK ILIKE: case-folding and `LENGTH()` character counting must match (`cjk-keyword-sql.ts:1-20`, `keyword-statement.ts:56-71`). LIKE on SQLite is ASCII-only case-insensitive. Rust at the pin, `keyword/cjk.rs` ports the matcher with `pg_lower` and character counts (`cjk.rs:1-40`), but no TypeScript member serves it and the keyword members refuse CJK queries (`store-members/keyword.ts:77`).
8. HNSW is approximate and the cosine metric is `1 - <=>`. Exact order from pgvector `vector_cosine_ops` is the reference; ANN crates will change top-k at the margin. Keep the exact path as a parity oracle (`vector-statement.ts:488-497`, the `exact` variant). Rust at the pin, the store has no ANN. Its only vector path is an exact scan (`rust/crates/gbrain-store/src/vectors.rs:8-18`), so this risk becomes an advantage on recall.
9. `hnsw.ef_search` window = max(candidate, 40) capped at 1000 (`vector-index.ts:152-155`). A Rust ANN with a different knob will return a different candidate set at the same limit. Rust at the pin, no knob exists, because no ANN exists.
10. halfvec (f16) vs vector (f32) columns: rounding differs; the dim-change path swaps types losslessly for same-dim (`embedding-dim-check.ts:672`). Rust must keep the two storage types or accept the rounding difference. Rust at the pin, facts vectors round to `f16` (`rust/crates/gbrain-store/src/facts/embedding.rs:80-100`) and chunk vectors are `f32` (`embeddings.rs:121`).
11. pgvector dims: fresh-install DDL says `vector(1536)` (`schema.sql:363`) but the default model is 1024 dims (`ai/defaults.ts:16`). Dim is reconciled at connect (`embedding-dim-check.ts`). A Rust store must reproduce the reconciliation, not the DDL literal. Rust at the pin, the width is the config value `embedding_dimensions`, 1536 when unset (`chunks.rs:520-525`). The reconciliation itself is not verified.
12. pg_trgm: `%` threshold 0.3 is a session GUC (`pages.ts:1021-1025`); fuzzy title winner tie-break is `ORDER BY sim DESC, slug` (`pages.ts:1049`, `:1057`). Trigram padding rules must match pg_trgm exactly for identical rankings. Rust at the pin, `keyword/trgm.rs` ports the scorer with the same thresholds, and `findByTitleFuzzy` is served (`store-members/keyword.ts:40-48`).
13. JSONB: `@>` containment and number-vs-string equality (`frontmatter-where.ts:1-20`); jsonb canonical key order and deduplication. Use a canonical JSON type in Rust. Rust at the pin, `jsonb.rs:18-22` orders keys, and `frontmatter_holds` does containment (`keyword/filters.rs:317-327`).
14. Recursive BFS row cap `TRAVERSE_WALK_ROW_CAP = 20000` (`engine-constants.ts:48`) and `MAX_RETIREMENT_HOPS = 5` (`entities/resolve.ts:235`): cut points depend on the `row_number()` ordering (`links.ts:646`). A Rust BFS must emit rows in the same layer order before capping. Rust at the pin, BFS in code with the same cap (`rust/crates/gbrain-store/src/links.rs:39-40, 490-555`). Cut-point equality on a graph past the cap is not verified.
15. `NULLS NOT DISTINCT` unique constraints (`schema.sql:582-586`) do not exist in SQLite; duplicate-suppression behaviour for NULL origin must be enforced in code. Rust at the pin, a byte key enforces uniqueness in code (`links.rs:70-71, 639-647`). The NULL-origin encoding is not verified.
16. `DISTINCT ON` with `ORDER BY page_id, score DESC, chunk_id ASC` (`keyword-statement.ts:154`) is the "best chunk per page" rule. ROW_NUMBER equivalence requires the same tie order. Rust at the pin, the page search keeps the best chunk per page in code (`keyword/page_search.rs:120-143`).
17. Keyset pagination on float8 `score` plus `page_id` (`keyword-statement.ts:157-159`): the Rust score must be f64 and computed identically, or cursors skip or repeat rows. Rust at the pin, not verified. The keyset option refuses on the graph members (`store-members/graph.ts:1`).
18. Statement timeouts (`SET LOCAL statement_timeout`, `cjk-search.ts:112-148`) and the 2/3 + 1/3 deadline split: an embedded engine needs interruptible queries, and the capped fallback (`CJK_CANDIDATE_CAP = 2000`) must match in result cap behaviour. Rust at the pin, the store has no statement deadline (`store-members/cli-entities.ts:9`), and no deadline split was found in `keyword/cjk.rs`.
19. Planner-driven behaviours (`OFFSET 0` fences, `MATERIALIZED`, planner-stats ANALYZE, `reltuples` used as a corpus size in `cjk-search.ts:153-174`) do not port. Replace `reltuples` with a real row count. Rust at the pin, no planner exists and the CJK stage reads an exact chunk count (`keyword/cjk.rs:31-37`).
20. Timestamp and interval semantics: `now()` is transaction time; `COALESCE(effective_date, updated_at, created_at)` date axis (`keyword-statement.ts:102`) and `::text::timestamptz` casts on bound strings. Keep a single UTC representation. Rust at the pin, integer microseconds with an ISO printer (`env.rs:64-65`).
21. `SERIAL`/`BIGSERIAL` integer ids are exposed through cursors and sort tie-breaks (`page_id ASC`). A new engine must keep stable, monotonic integer ids and not reuse them after delete. Rust at the pin, counters are allocated in the key-value layer (`kv.rs:41-50`; `NEXT_PAGE_ID` at `pages.rs:41`, `NEXT_CHUNK_ID` at `chunks.rs:20`). Reuse after delete is not verified.
22. Advisory locks, `FOR UPDATE SKIP LOCKED` (the queue claim and reapers in `src/core/minions/queue.ts` have 6 of the 36 `SKIP LOCKED` line matches in `src`), and `pg_stat_activity` zombie-index probes need an embedded-process equivalent (single-writer lock or DB-level transactions). `SKIP LOCKED` is 36 line matches. Rust at the pin, none of these exist. A single writer is the default (`lib.rs:227-243`). See Part 2.


---

## Concurrency, access control and runtime features

Scope: concurrency and runtime features of the Postgres and PGLite engines in garrytan/gbrain (commit cc206354a3, VERSION 0.60.786.0). Paths are relative to that repo unless absolute. Line numbers were read at that commit in this pass. Where I only sampled a file, I say so.

Headline: gbrain does not use Postgres as a passive store. It leans on triggers (plpgsql guards and derived-state maintainers), transaction-scoped advisory locks, row locks (`FOR UPDATE`, `FOR SHARE`, `FOR KEY SHARE`), `SKIP LOCKED` for a job queue, a TTL lease table, and `LISTEN/NOTIFY` for worker wake-up. Access control is mostly application code plus GUC-based write guards inside triggers. No `CREATE POLICY`, no `GRANT` and no `SECURITY DEFINER` is executed in the repo. One migration executes `REVOKE ALL ... FROM PUBLIC` on two tables (`v347-people-candidates.ts:60-61`), and an event trigger enables RLS on every new `public` table (`v035-auto-rls-event-trigger.ts:92`). Several correctness properties depend on the server behaving the way Postgres does, not on gbrain code alone.

### 0. Summary of mechanisms

| Mechanism | Used for | Where (main) |
|---|---|---|
| plpgsql triggers (43 trigger functions, 19 in `schema.sql` and 24 in migrations or TS; method in section 1). A trigger function is not a trigger: `schema.sql` holds 26 `CREATE TRIGGER` statements (24 static and 2 inside `EXECUTE format`), one function can back several triggers, and `managed_writer_guard` is created per table at run time | derived-state maintenance, revision counters, fail-closed write guards, job-queue protocol, NOTIFY | src/schema.sql:182-3152 |
| `pg_notify('minion_jobs', ...)` | wake idle job workers | src/schema.sql:1879-1891 (function `:1879`, trigger `:1890-1891`) |
| `pg_advisory_lock(42)` / `pg_try_advisory_lock(42)` (session) | schema migration / init-schema lock | src/core/db.ts:600-611, src/core/postgres-engine/init-schema-lock.ts (`acquireInitSchemaAdvisoryLock` at `:94`, transaction form `holdSchemaMigrationTransactionLock`, session form `holdSchemaMigrationSessionLock`) |
| `pg_advisory_xact_lock(hashtext(...))` (transaction) | per-key serialization: queue admission, quotas, budgets, generations, origin, page-body chunks, facts by entity | see section 3 |
| `gbrain_cycle_locks` row lease (`INSERT ... ON CONFLICT ... WHERE ttl < now()`) | cycle lock, sync lock, maintenance leases; pooler-safe | src/core/engine-sql/cycle-locks.ts:25-39 (acquire), 41-59; src/core/db-lock.ts:229-330 (`tryAcquireDbLock`); src/core/lease-schema.ts |
| `FOR UPDATE SKIP LOCKED` | minion job claim, timeout/stall reapers, segment derive | src/core/minions/queue.ts:1510, 1584, 1719, 2210, 2227; src/core/page-body/ (see 5) |
| Fenced UPDATE on `lock_token` + `status='active'` | job complete/fail/renew, lease fencing | src/core/minions/queue.ts:1766, 1884, 2013, 2033, 2059, 2076, 2106 |
| `LOCK TABLE ... NOWAIT` (SHARE UPDATE EXCLUSIVE) | defer ANALYZE instead of cancelling autovacuum | src/core/analyze-lock.ts:11-24 |
| `SET LOCAL` / `set_config(..., true)` | per-transaction statement_timeout, lock_timeout, jit, GUC guards | many; see 8 |
| Session-level startup GUCs | statement_timeout 5 min, idle_in_transaction 5 min | src/core/db.ts:346-347, 453-456 |
| `current_setting('gbrain.*', true)` guards | write allowlists, protocol versions | src/schema.sql:1987, 2624, 2632, 2666, 2675, 3021, 3090, 3113 |
| `ALTER FUNCTION ... SET search_path = ..., pg_temp` | function search_path hardening | src/core/function-search-path.ts:37-180 |

---

### 1. Triggers and trigger functions (Postgres DDL: src/schema.sql)

Unless noted, every function below is `LANGUAGE plpgsql`, carries `SET search_path = pg_catalog, public, pg_temp` (function-search-path.ts, #7632), and is SECURITY INVOKER (the default). No SECURITY DEFINER anywhere (see 6).

| Function | Trigger / event | Lines | What it maintains or enforces |
|---|---|---|---|
| `gbrain_try_jsonb(text)` | none (IMMUTABLE helper) | 64-65 | Safe text-to-jsonb cast used by generated indexes |
| `bump_page_generation_fn()` | `bump_page_generation_trg` on pages | 182-212 | Page generation counter (body not read in detail) |
| `bump_page_generation_clock_fn()` | `bump_page_generation_clock_trg` | 267-278 | Calls `nextval('page_generation_clock_seq')`; sequence created and set at 255-263 with the comment that nextval avoids a tuple-level hotspot |
| `gbrain_forget_page_retrievals()` | `pages_forget_retrievals` AFTER DELETE, FOR EACH STATEMENT | 316-337 | Deletes retrieval log rows for deleted pages |
| `update_chunk_search_vector()` | `chunk_search_vector_trigger`, FOR EACH ROW | 447-461 (uses `gbrain_fts_input`, 435) | Maintains tsvector on chunks |
| `update_page_search_vector()` | `trg_pages_search_vector` BEFORE INSERT/UPDATE | 1262-1300; re-created dynamically with the column list at 2753 | Page tsvector maintenance |
| `enforce_minion_queue_protocol()` | `minion_queue_protocol` BEFORE INSERT OR UPDATE ON minion_jobs | 1855-1876 | Rejects rows without submission_authority; forces `claim_generation` to advance by exactly 1 on every claim into 'active'; spend protocol check (`spend_claim_token`) |
| `notify_minion_job_change()` | `minion_job_notify` AFTER INSERT OR UPDATE OF status | 1879-1891 | `pg_notify('minion_jobs', json)` with id, status, name, queue, prev_status |
| `gbrain_advance_page_revision()` | `pages_knowledge_revision` BEFORE UPDATE | 1970-2002 | Advances `knowledge_revision`, unless `current_setting('gbrain.materializing_revision')` matches OLD (line 1987; set by page-body/rechunk.ts:167-182) |
| `gbrain_advance_tag_revision()` | `tags_knowledge_revision` AFTER I/U/D on tags | 2003-2027 | Tag-side revision bump |
| `gbrain_mark_derivation_scope_entry()` | `page_body_manifest_derivation_scope_retire`, `..._delete`; `pages_derivation_scope_delete` | 2366-2412 | Takes `pg_advisory_xact_lock_shared(hashtextextended('gbrain:derivation-scope:'||src,0))` (2398) and enqueues `page_segment_derivation_purge_pages` rows |
| `gbrain_refuse_purging_derivation()` | `page_segment_derivations_refuse_purging` BEFORE INSERT OR UPDATE OF output, receipt | 2413-2450 | Refuses writes to derivation rows when the purge guard applies (body only partly read; the name indicates a purge interlock) |
| `gbrain_require_managed_writer()` | `managed_writer_guard` BEFORE I/U/D, created dynamically on many tables | 2590-2703 (trigger created dynamically at 2703) | Fail-closed writer guard: reads `persistence_brain.enabled` (P0001 `writer_coordinator_required` if the row is not visible), checks `gbrain.write_sources` allowlist (2624, 2666), `gbrain.topology_change` (2632), `gbrain.git_protocol` (2675), `git_canonical_brain.strict_sources` |
| `gbrain_count_git_canonical_sources()` | `git_canonical_sources_count_{insert,update,delete}` on sources | 2715-2736 | Counts git-canonical sources into `git_canonical_brain` |
| `gbrain_queue_page_projection()` | `pages_projection_queue` AFTER I/U/D on pages | 2765-2834 | Enqueues projection work for search/attribution derivations |
| `gbrain_require_persistence_protocol(int)` | called by triggers | 3019-3024 | Requires `gbrain.persistence_protocol = '2'` when required >= 2 |
| `gbrain_guard_request_protocol()` | `gbrain_request_protocol` BEFORE I/U/D on persistence_requests | 3025-3066 | Protocol and state guards for write requests |
| `gbrain_guard_effect_protocol()` | `gbrain_effect_protocol` BEFORE I/U/D on persistence_effects | 3067-3078 | Same for effects |
| `gbrain_guard_protocol_activation()` | `gbrain_protocol_activation` BEFORE UPDATE on persistence_brain | 3079-3105 | Refuses `enabled` / protocol-floor changes unless `gbrain.writer_quiesced = 'true'` (3090) |
| `gbrain_guard_skill_publication()` | `gbrain_skill_publication` on shared_skill_packs/heads/revisions | 3106-3131 | Publication guard (allowlist via `gbrain.write_sources`, 3113) |
| `gbrain_lease_shared_skill_delivery()` | `shared_skill_delivery_lease` AFTER INSERT OR UPDATE OF revisions ON shared_skill_delivery_batches (`schema.sql:3150-3152`; body not read) | 3132-3152 | Shared-skill delivery lease |

Also present in the file and tracked by the function-search-path list (src/core/function-search-path.ts:37-54): `gbrain_access_*` (readers, folder rules, lineage, origin, refresh-serves trigger, mark-restricted, etc.), `gbrain_guard_guest_records`, `gbrain_guard_inserted_facts` (insert-guard-schema.ts:89-116), `gbrain_preserve_fact_withdrawal`, `gbrain_refuse_purged_{fact,page,take}`, `gbrain_release_refresh_barrier`, `gbrain_graduation_fence`, `gbrain_bump_trust_generation` (eligibility/generation-schema.ts:30, :72), `gbrain_snapshot_version_trust`, `gbrain_stamp_{revision,version,write}_attribution`, `gbrain_stamp_trust_tier`, `gbrain_clear_atom_page_state`, `gbrain_concept_inputs_private`, `gbrain_count_modifications`. The list has 68 names (`schema.sql:3903`, and the TS list at `function-search-path.ts:37-54`, counted by quoted names). Their bodies were not read in this pass; the tables they touch are covered in `schema.md`.

Other trigger-like guards defined outside schema.sql (module-level DDL emitted by TS fragments):
- src/core/facts/insert-guard-schema.ts:89-116: `FOR SHARE OF s` on sources (`:89`), then `set_config(FACT_WITHDRAWAL_STAMP_SETTING, 'on', true)` (`:112`).
- src/core/facts/purge-schema.ts:129: `PERFORM id FROM sources ... FOR SHARE`.
- src/core/facts/withdrawal-schema.ts:88: same FOR SHARE pattern.
- src/core/persistence/writer-guard-schema.ts (128 lines) and src/core/shared-skills/persistence-schema.ts (137 lines): copies of the protocol and allowlist guards for the persistence subsystem.
- src/core/derived-state-maintainers.ts:3-13: states that the maintainer triggers run SECURITY INVOKER and "No SECURITY DEFINER (#7659)".

Counts and later additions. The count of trigger functions is 43 distinct names (a script over non-test, non-generated `.ts` and `.sql` files under `src` that matches `FUNCTION <name>(...) RETURNS trigger`). Of these, 19 are in `schema.sql` (`rg -ic 'RETURNS trigger' src/schema.sql` gives 19) and 24 come from migrations or TS fragments. Trigger functions differ from `CREATE TRIGGER` statements. `rg -c 'CREATE TRIGGER' src/schema.sql` gives 26, which is the figure in `docs/designs/RUST_ENGINE.md:144` ("Triggers (26 in `src/schema.sql`, more from migrations"). Several functions back more than one trigger (`gbrain_guard_skill_publication` backs three, `gbrain_count_git_canonical_sources` backs three), and the migrations add functions and triggers beyond those 26.

- Event trigger. `auto_rls_on_create_table` calls `auto_enable_rls()` after `CREATE TABLE`, `CREATE TABLE AS` and `SELECT INTO` (`src/core/schema-migrations/v035-auto-rls-event-trigger.ts:92-95`). It is created only when absent and is a no-op on PGLite (`:35-37`, `:51`, `:134`). A table can opt out with a `GBRAIN:RLS_EXEMPT` comment (`:20-23`). `schema.sql:1057` relies on it for the `model_batches` tables.
- New tables with locking or uniqueness rules. `model_batches`, `model_batch_items`, `model_batch_attempts` and `model_batch_source_grants` are at `schema.sql:1058-1117`. `write_gate_holds` has `page_candidates BIGINT[]` (`:3613`) and two partial unique indexes, `write_gate_holds_bound_dedupe_idx` and `write_gate_holds_unbound_dedupe_idx` (`:3615-3616`). `write_gate_hold_rechecks` is at `:3626`. `learning_items` has `learning_items_target_uniq UNIQUE (kind, target_table, target_id)` (`:3885`).
- New engine-SQL homes for locking and lease SQL. `src/core/engine-sql/cycle-locks.ts` (lease upserts), `persistence-housekeeping.ts`, `persistence-claims.ts` and the `doctor-*.ts` files (13 files match `ls src/core/engine-sql | grep -c doctor`).

Rust store at the pin. The Rust store has no SQL triggers (`src/core/rust-engine/members.ts:41-43`, a comment). Four trigger jobs were found as Rust store code. The projection queue is kept by `queue_page_projection` on each page write, as the `gbrain_queue_page_projection` trigger does (`rust/crates/gbrain-store/src/persistence/projection_queue.rs:11-13`, `rust/crates/gbrain-store/src/page_projection.rs:2-5, :20`). The knowledge revision bump is `bump_page_knowledge_revision` (`write_guards.rs:430`), with origin bind and detach at `write_guards.rs:256, :405` (`bind_page_origin`, `detach_page_origin`). The access folder-rule stamp is `stamp_page_put`, as the `pages_access_stamp_folder_rules` trigger does (`access_policy.rs:17-18`). Write trust is passed into each write by `write_as` (`lib.rs:575`) and `write_under` (`lib.rs:583`). The store comments say it does not keep the `trust_generation_update` trigger (`jobs/access_tokens.rs:22`, `jobs/oauth_clients.rs:16`). No Rust counterpart was found for the `minion_job_notify` trigger (no `pg_notify` or LISTEN in `rust/crates`), and the `ownerOnlyMarkTriggers` member refuses (`members.ts:44`). The remaining trigger functions, including the managed-writer, protocol and skill-publication guards, were not mapped one by one, so which of them have a Rust counterpart is not verified.

Behavior that depends on triggers:
- Crash safety: none directly; triggers run inside the statement's transaction, so they commit or roll back with the row.
- Multi-process writers: the `managed_writer_guard` and protocol triggers are the only enforcement that a non-coordinator writer cannot change canonical rows. They key off GUCs that a session sets itself (`set_config(..., true)`), so the guard blocks accidental writers, not hostile ones.
- Exactly-once: the job protocol trigger (1789-1810) is what stops old workers from claiming upgraded jobs.

### 2. LISTEN/NOTIFY

| Actor | Role | Location |
|---|---|---|
| Trigger `notify_minion_job_change` | NOTIFY on every insert and status update of `minion_jobs` | src/schema.sql:1879-1891 (function `:1879`, trigger `:1890-1891`) |
| Trigger is absent from the PGLite blob | PGLite has no NOTIFY; the trigger function name is only listed in the function-search-path inventory | src/core/pglite-schema.generated.ts (grep: no `minion_job_notify` creation); schema.sql:1878 comment "Postgres only, not PGLite" |
| `sql.listen('minion_jobs' channel)` | LISTEN for the idle claim loop | src/core/minions/sync-queue-wake.ts:6-98 (`sql.listen` at `:87`, probe NOTIFY at `:91`, `LISTEN_PROBE_MS = 3_000` at `:25`, channel `SYNC_WAKE_CHANNEL = 'minion_jobs'` at `:23`) |
| Probe NOTIFY | verifies the LISTEN is live; if no notification arrives within 3 s, the worker polls | src/core/minions/sync-queue-wake.ts:11, :85, :91 |
| Idle waiter integration | wakes `jobs work` claim loop | src/commands/jobs/work.ts:268-269; src/core/minions/idle-wait.ts |
| `wait-for-completion` | comment says it does not depend on NOTIFY | src/core/minions/wait-for-completion.ts:3 |

Notes:
- A LISTEN is only attempted on a direct session (`chooseSyncQueueWake`, `sync-queue-wake.ts:38-47`). `GBRAIN_WORKER_SYNC_WAKE=0` turns the wake off, and a non-Postgres engine gets no wake. Behind a transaction pooler, `sync-queue-wake.ts:9-10` says a LISTEN outlives the transaction that ran it, so notifications reach a different client or nobody. The fallback is one indexed `minion_jobs` read every `GBRAIN_WORKER_SYNC_WAKE_POLL_MS` (default 1000 ms, clamped to 250-5000 ms, `sync-queue-wake.ts:24, :49-52`).
- Notifications are not durable. The claim loop's own poll is the backstop (sync-queue-wake.ts:16).
- A probe NOTIFY is sent from the same connection (`engine.executeRaw('SELECT pg_notify($1, $2)')`, sync-queue-wake.ts:91).
- No other module calls `pg_notify` (`src/core/postgres-engine/search-settings.ts:64` names it only inside a pattern that rejects it). The `server.listen` hits in src are Node HTTP/Unix socket listeners, not Postgres LISTEN.

Rust store at the pin. The Rust store has no NOTIFY or LISTEN. `rg -n 'pg_notify|LISTEN' src/core/rust-engine src/core/rust-engine.ts rust/crates --glob '!*.test.ts'` matches only a word in a test fixture (`english_stem.tsv:48060`). `chooseSyncQueueWake` gives `off` when `engine.kind` is not `postgres` (`sync-queue-wake.ts:40`), and the Rust engine's `kind` is `'rust'` (`src/core/rust-engine.ts:169`), so a Rust brain gets mode `off` from this function (`sync-queue-wake.ts:40`). The worker then relies on its own claim-loop poll. The commit notifier does not use NOTIFY either. It is a lease claimed by `claim_notifier_lease` (`rust/crates/gbrain-store/src/persistence/notifier.rs:1-4`, `:274`, `:1032`). `rust/docs/store/jobs-wake.md:1-10` is about the Wakeshift report-back tables and their background drainer. It is not a replacement for the job-queue NOTIFY.

### 3. Advisory locks

Session-level (held until unlock or disconnect):

| Key | Acquire / release | Purpose | Location |
|---|---|---|---|
| `42` (int, brain-global) | `pg_advisory_lock(42)` / `pg_advisory_unlock(42)` | legacy initSchema path in db.ts | src/core/db.ts:600, 611 |
| `42` | `pg_try_advisory_lock(42)` poll with 500 ms interval, 10 min deadline, 5 s heartbeat | initSchema lock for the engine; names holder pid from pg_locks | src/core/postgres-engine/init-schema-lock.ts:94-100 (`acquireInitSchemaAdvisoryLock`, `INIT_SCHEMA_LOCK_KEY = 42` at `:29`), `waitForSchemaLock` at `:101-156`, defaults at `:34-35`, holder query (`lockHolder`) at `:66-74` |
| `42` session fallback | used only when every pool has one connection (GBRAIN_POOL_SIZE=1 or a short-lived command) | src/core/postgres-engine.ts:822-835 (`holdSchemaMigrationLock`; session lock only when no pool has more than one connection, `:824-825`); init-schema-lock.ts:227-239 (`holdSchemaMigrationSessionLock`, unlock at `:237`) |

Transaction-level (released at COMMIT or ROLLBACK):

| Key | Purpose | Location |
|---|---|---|
| `42` via `pg_try_advisory_xact_lock(42)` inside `BEGIN ISOLATION LEVEL READ COMMITTED`, with `idle_in_transaction_session_timeout = 0` and `application_name='gbrain-schema-migration-lock'` | schema migration lock held across the whole migration run; `assertHeld` checked before each migration | src/core/postgres-engine/init-schema-lock.ts:190-226 (`holdSchemaMigrationTransactionLock`; `BEGIN ISOLATION LEVEL READ COMMITTED` at `:198`, `pg_try_advisory_xact_lock` at `:203`); src/core/schema-migration-lock.ts:12-38 (`withSchemaMigrationLock`, `assertSchemaMigrationLockHeld`) |
| `hashtext('minion_admission:'||queue||':'||name||':'||...)` | admission check for queue submissions | src/core/engine-sql/jobs.ts:192 |
| `hashtext('minion_quota:'||queue)` | queue quota | src/core/engine-sql/jobs.ts:208 |
| `hashtext('minion_maxwaiting:'...)` | max-waiting cap | src/core/engine-sql/jobs.ts:215-218 (the cap is enforced under this lock, taken at `:218`) |
| client-id hash (`clientLockKey`) | budget check-and-reserve (per client, and per budget key for a command group) | src/core/engine-sql/spend-log.ts:26-33 (`clientLockKey`), 83, 171; re-exported by src/core/minions/budget-meter.ts:279 |
| `$1::bigint` from `hashKey` (FNV-1a, 64 bit, `rate-leases.ts:40-50`) | rate-lease reservation | src/core/minions/rate-leases.ts:75, 81 |
| `hashtextextended('gbrain:derivation-scope:'||src, 0)` shared (trigger) and exclusive (segment-derive) | serialize derived-state purge against derivation writes | src/schema.sql:2398; src/core/page-body/schema.ts:255-256 (`derivationScopeLockSql`), :279 (shared, in the trigger text); src/core/page-body/segment-derive.ts:552 (try), :567 (blocking) |
| `hashtextextended('gbrain:page-body-chunks:'||pageId, 0)` | rechunk per page | src/core/engine-sql/page-body.ts:236 |
| `hashtextextended(source||':'||entitySlug, 0)` | facts per entity | src/core/engine-sql/facts.ts:126, 155 |
| `hashtext(generationKeyLock(key))` | generation fence and publish | SQL at src/core/engine-sql/fence-holds.ts:46, 58-59 (`lockGenerationKey`); callers src/core/generations/fence.ts:124; publish.ts:72; managed.ts:149; adapters/fact-rows.ts:104, 127 |
| `hashtext(registerClientNameLockKey(name))` | agent client registration | SQL at src/core/engine-sql/client-grants.ts:25, 101-103 (`lockOauthClientName`); callers src/commands/agent-register.ts:550; src/commands/serve-http-registration.ts:197; src/commands/mcp-provision.ts:42 |
| `hashtextextended('gbrain:origin:'||[source,key], 0)` | origin guard | src/core/engine-sql/write-guards.ts:56 (`listOriginClaims`, one lock per origin key) |
| `hashtext('memory_proposals:'||principal)` | memory proposal serialization | src/core/persistence/memory-proposals.ts:123 |
| `hashtext('gbrain:mention-entries:'||sourceId)` | mention pass | src/core/engine-sql/mention-pass.ts:190 |
| `hashtext(...)` on the output writer | output writer serialization | src/core/output/writer.ts:186-193 (comment says hashtext, not hashtextextended, must behave the same on both engines) |
| `hashtext(AGENT_WRITEBACK_KEY)` | writeback settings | src/core/facts/writeback-settings.ts:122 |
| `hashtext('gbrain:chronicle:daily_reservation')` | daily chronicle reservation | src/core/chronicle/ledger.ts:97 |
| `pg_advisory_xact_lock($1::int4, $2::int4)` | graduation target nonce | src/core/persistence/graduation-target.ts:332 |
| `hashtextextended('gbrain:access-serves', 0)` | access serve refresh (migration v309) | src/core/schema-migrations/v309-requester-scope.ts:40 |

Other lock primitives:
- `src/core/db-lock.ts:8-9` states why the cycle lock is a row and not an advisory lock. The comment calls the lock session-scoped and says PgBouncer transaction pooling drops session state. The migrate.ts comment (`cycle_locks_table`) says the same. The xact-level keys above are used in the opposite way, so they survive transaction pooling.
- `src/core/cycle.ts:32-34`: the cycle lock is a TTL row, not `pg_try_advisory_lock`, for the same reason.

Rust store at the pin. The Rust store has no advisory locks. `rg -n -i 'advisory' rust/crates --glob '*.rs'` gives comments that say the Postgres advisory locks and row locks are no-ops because the store runs one write transaction at a time (`persistence.rs:43-45`, `mention_state.rs:12-14`, `write_guards.rs:11-13`, `identity_reviews.rs:14`; the full match list was not read). The page-key lock is `hold_page_keys` (`rust/crates/gbrain-store/src/transactions.rs:704`). It sorts keys by source id then slug (`:709-710`), checks each source incarnation, and holds the keys in memory until the innermost savepoint or the transaction ends. `keys::LOCK_QUEUE` (`keys.rs:74`) is reserved and no record is written under it (`transactions.rs:32-38`). An explicit transaction holds the store writer exclusively, so no other writer reaches a held key. The TS `lockPageKeys` member is served in the `transactions` class (`transactions.rs:1-3`). The schema migration lock is left undefined on the Rust engine (`src/core/rust-engine/members.ts:38-40`), so a migration serializes in the process only (`schema-migration-lock.ts:12-27`). Across processes the lock is the file lock of the store (`store_locked`, `redb_kv.rs:76-78`). The `minion_admission`, `minion_quota` and `minion_maxwaiting` locks have no Rust key. The Rust queue serializes through the single writer or OCC (`jobs.rs:54-58` for claims, `:1060-1066` and `:1143` for admission and idempotency coalescing, each in one write). The origin-guard and mention locks are the same case (`write_guards.rs:11-13`, `mention_state.rs:12-14`). No Rust counterpart of the derivation-scope or client-name locks was found by name (this is not proof of absence). The `cycle_locks` rows are served (`acquireCycleLock` and related members, section 5).

### 4. Row locks

| Lock | Where | Target |
|---|---|---|
| `FOR UPDATE` (page identity) | src/core/engine-sql/chunks.ts:121, 1088; src/core/engine-sql/page-body.ts:339; src/core/engine-sql/pages.ts:479; src/core/facts/conversation-incremental.ts:369; src/core/repair/readers.ts:218 | pages by (source_id, slug) or id |
| `lockPageKeys` / `lockUnheldPageKeys` / `withHeldPageKeys` | src/core/page-state/guards.ts:21-130 (`lockPageKeys` at `:21`, `lockUnheldPageKeys` at `:114`, `withHeldPageKeys` at `:121`; sorted by sourceId then slug at `:28`; `FOR SHARE` on sources and `FOR UPDATE` on pages at `:32-49`); called from 89 files (`rg -l 'lockPageKeys|lockUnheldPageKeys|withHeldPageKeys' src`) | per-page guard for writes, sorted to avoid deadlock; the comment at line 15 says source locks precede auth/request locks |
| `FOR KEY SHARE` on pages | src/core/engine-sql/links.ts:125-197 (link insert holds the endpoints' key so a page delete waits); src/core/engine-sql/timeline.ts:51; src/core/engine-sql/page-body.ts:236 | prevent delete during insert of dependent rows |
| `FOR SHARE` on pages | src/core/facts/reconcile-watermark.ts:81; src/core/mentions/pass.ts:614; src/core/questions/refresh.ts:352-374 | read-consistent check |
| `FOR SHARE` on sources | src/core/attendance-repair.ts:329; src/core/embed-facts.ts:191; src/core/facts/backstop.ts:731; src/core/facts/insert-guard-schema.ts:89; src/core/facts/purge-schema.ts:129; src/core/facts/withdrawal-schema.ts:88; src/core/shared-skills/policy.ts:141-196 | writes wait for incarnation/purge |
| `FOR UPDATE` on sources | src/core/facts/withdrawal.ts:109; src/core/facts/purge.ts:516; src/core/guests/sources.ts:87, 107; src/core/url-source-origin.ts:229; src/core/repair/segmented-mirror.ts:160; src/core/access/attest-sources.ts:72-74; src/core/shared-skills/retention.ts:143 | purge and attestation take exclusive |
| `FOR NO KEY UPDATE` / `FOR UPDATE` on access state | src/core/access/policy.ts:112-113 | access policy rows, sources first |
| `FOR UPDATE` on config | src/core/heal-audit.ts:57; src/core/line-grammar-config.ts:42; src/core/repair/content-receipt-root.ts:113; src/core/embedding-migration-budget.ts:104 | read-modify-write of config keys |
| `FOR UPDATE` on facts / takes / timeline | src/core/repair/extractor-facts.ts:376; src/core/repair/unwithdrawn-facts.ts:312; src/core/repair/conversation-labels.ts:373; src/core/repair/purged-page-facts.ts:206; src/core/facts/purge-reasons.ts:85; src/core/trust/fence-guard.ts:81, 220, 249; src/core/trust/propagation.ts:44 | batch writers take rows before editing |
| `FOR UPDATE` on oauth clients/codes/tokens | src/core/oauth-grants.ts:193, 331, 352, 458; src/core/harness/client-setup.ts:46 | code exchange and refresh single-use |
| `FOR UPDATE` on write gates | src/core/trust/owner-actions.ts:196; src/core/trust/release-publish.ts:262 | hold resolution |
| `FOR UPDATE` on budget and spend | src/core/page-spend.ts:85; src/core/budget/daily-ledger.ts:106 | per-page and per-day ledger |
| `FOR UPDATE` on questions and proposals | src/core/questions/refresh.ts:451; src/core/questions/store.ts:110, :112 (opt-in `forUpdate`); src/core/trust/proposals.ts:111 (opt-in) | pinned questions |
| `FOR UPDATE SKIP LOCKED` | src/core/minions/queue.ts:1510 (claim), 1584 (timeouts), 1719 (wall clock), 2210 and 2227 (stalled reaper); src/core/engine-sql/page-body.ts:563; src/core/shared-skills/retention.ts:95 (`FOR UPDATE OF r SKIP LOCKED`) | queue claim, reapers, retention batches |
| `FOR KEY SHARE` on lease row | src/core/db-lock.ts:225-227 (`fenceLockRow`) | fence that the lease row is still owned (#7442) |
| `FOR KEY SHARE` on schema-guard rows | src/schema.sql:3140; src/core/shared-skills/schema.ts:65 | guard triggers |

`NOWAIT`: only one use, src/core/analyze-lock.ts:11-24: `LOCK TABLE <t> IN SHARE UPDATE EXCLUSIVE MODE NOWAIT`. SQLSTATE 55P03 means defer the ANALYZE (#7083). It is Postgres-only (`tx.kind !== 'postgres'` returns early).

`lock_timeout` as a bound on waits (not NOWAIT): src/core/postgres-engine/schema-lock-timeout.ts:1-165 (session lock_timeout, default 60 s, GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS; on 55P03 it samples pg_blocking_pids and throws `schema_lock_blocked`); src/core/planner-stats.ts:210-211 (`lock_timeout` 2 s, then `lockTableForAnalyze`); src/core/persistence/git-durability-administration.ts:353; src/core/attendance-repair.ts:326 (`lock_timeout='5s'`, then `LOCK TABLE config IN SHARE MODE` at `:328`); src/core/repair/missing-tables.ts:65; src/core/migrate.ts:231 (per migration).

Rust store at the pin. Row locks do not exist in the Rust store. With `GBRAIN_RUST_CONCURRENT_WRITES=1` (`rust/crates/gbrain-store/src/lib.rs:149`) the store runs optimistic transactions. A transaction reads a snapshot, keeps its reads and writes in memory, and a single pipeline thread checks the read set against later commits. A conflict gives the internal `write_conflict` error and `Store::write` runs the closure again (`rust/crates/gbrain-store/src/occ_kv.rs:1-15`, conflict check `:531-533`, error `:68-73`). The module says this gives the result Postgres gives with `SELECT ... FOR UPDATE` plus `UPDATE` (`occ_kv.rs:14-15`). Without that variable the writer is single and one write transaction runs at a time (`occ_kv.rs:4-5`). The default and whether the concurrent mode is production ready is not verified here. `FOR UPDATE SKIP LOCKED` has no Rust form. The Rust `claim_next_job` scans in order under the writer (`jobs.rs:1218`, `:1288-1301`), so two claimants never get one row. The `FOR SHARE` on sources from the facts guards is replaced by the incarnation check in `hold_page_keys` (`transactions.rs:704-712`). The `LOCK TABLE ... NOWAIT` of `analyze-lock.ts` has no Rust form because there is no ANALYZE in the Rust store (`rg -n 'ANALYZE|VACUUM|CONCURRENTLY' rust/crates --glob '*.rs'` gives no match). The lock timeouts have no Rust form either (`rg -n 'statement_timeout|lock_timeout' rust/crates --glob '*.rs'` gives no match).

### 5. Job queue (minions) with SKIP LOCKED, leases and retries

Files: src/core/minions/queue.ts (2573 lines; the main module), worker.ts (1793), supervisor.ts (1454), lock-renewal-tick.ts (680), child-worker-supervisor.ts (845), watchdog-attribution.ts, submission-authority.ts (395), admission.ts (383), idempotency-coalesce.ts (78), backoff.ts (26), handler-timeouts.ts (158), global-maintenance-stall.ts (117), src/commands/jobs/*.ts (work.ts 435, supervisor.ts 442, submit.ts 332, stats.ts 324).

Schema: `minion_jobs` (schema.sql:1314-1368). Key columns: `status` (CHECK `chk_status` at schema.sql:1358: waiting, active, completed, failed, delayed, dead, cancelled, waiting-children, paused), `priority`, `claim_generation BIGINT`, `attempts_made`, `attempts_started` (`chk_attempts_order` at schema.sql:1362), `stalled_counter`, `max_stalled` (default 5), `lock_token TEXT`, `lock_until TIMESTAMPTZ`, `lock_duration_ms`, `timeout_ms`, `timeout_at`, `idempotency_key`, `parent_job_id` (FK, ON DELETE SET NULL), `private_queue_owner_job_id`, `private_queue_lease_until`, `submission_authority`, `spend_authorization`, `spend_claim_token`.

Indexes: `idx_minion_jobs_claim (queue, priority, created_at) WHERE status='waiting'` (schema.sql:1370); `idx_minion_jobs_stalled (lock_until) WHERE status='active'` (:1372); `idx_minion_jobs_timeout (timeout_at) WHERE status='active' AND timeout_at IS NOT NULL` (:1375); `uniq_minion_jobs_idempotency (idempotency_key) WHERE idempotency_key IS NOT NULL` (:1377); private-queue recovery and owner indexes (:1381-1387).

| Operation | Lines (queue.ts) | SQL shape | Semantics |
|---|---|---|---|
| submit (`add`) | 227-690 | `SELECT ... FOR UPDATE` on parent (561); `INSERT ... ON CONFLICT (idempotency_key) WHERE NOT NULL DO NOTHING RETURNING *` (623-627) | idempotent submit; a conflicting concurrent submit returns 0 rows (669) and the caller reads the winner |
| claim | 1463-1520 | `UPDATE minion_jobs SET status='active', claim_generation = claim_generation+1, lock_token=$1, lock_until = now() + clamp(lock_duration_ms, 5 s, 1 h), attempts_started+1, started_at = COALESCE(started_at, now()) WHERE id = (SELECT id ... WHERE queue=$3 AND status='waiting' AND submission_authority IS NOT NULL AND name=ANY($4) ... ORDER BY priority, created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *` (the ORDER BY puts watchdog-suspect jobs that waited past `suspectWaitMs` first when the caller passes that option, 1485-1509) | exactly one claimant per row; ordering by priority then created_at; uses `executeRawDirect` (direct session pool, comment at 1466-1469, call at 1489) |
| renewLock (heartbeat) | 2096-2110 | `UPDATE minion_jobs SET lock_until = now()+$1ms WHERE id=$2 AND lock_token=$3 AND status='active'` | fenced by token; cancellable; a late renewal can only extend a lock nobody else has taken (2092-2094) |
| lock-renewal tick | src/core/minions/lock-renewal-tick.ts (whole file) | timer wrapper with `Promise.race` timeout and "verify-before-evict" at the soft deadline (lockDuration - safetyMargin) | a timed-out renew is not proof of loss |
| completeJob | 1745-1775 | parent `FOR UPDATE`, then `UPDATE ... WHERE id=$2 AND status='active' AND lock_token=$3 RETURNING *` in `retryOnStalePlan` | fenced; a stale completion returns null |
| failJob | 1853-1890 | same fencing; `attempts_made = attempts_made+1`; sets delay_until from backoff; `status` = delayed (retry) or failed / dead | exhausting `max_attempts` dead-letters |
| releaseLeaseFullJob | 2000-2016 | `status` set to delayed, backoff, does NOT bump attempts (rate-lease bounce) | fenced on lock_token |
| releaseConfigurationJob | 2041-2061 | fenced release to waiting, returns 'released' / 'no_op' / 'unconfirmed' | |
| handleStalled | 2166-~2250 | candidates `WHERE status='active' AND lock_until < now() - grace`; `DELETE` of stale lease-beacon rows whose gbrain_cycle_locks row is gone (2180); co-runner requeue (watchdog-attribution.ts); dead-letter when `stalled_counter+1 >= max_stalled` (lockParentsOrdered first) | stall means the lock expired; grace from `GBRAIN_MINION_STALL_RECLAIM_GRACE_MS` (queue.ts:88) |
| handleTimeouts | 1547-1585 | `timeout_at < now() AND lock_until > now()` sets the job to dead with 'timeout exceeded', `FOR UPDATE SKIP LOCKED` | a stall leads to a retry and a timeout leads to dead; `lock_until > now()` tells them apart |
| handleWallClockTimeouts | 1687-1722 | `timeout = 2 * lockDuration * max_stalled` fallback; `FOR UPDATE SKIP LOCKED` | |
| promoteDelayed | 2153-2164 | `UPDATE ... SET status='waiting' WHERE status='delayed' AND delay_until <= now()` | retried by lockRetry (issue #1678) |
| retryJob | 1227-1245 | resets attempts, stall counter, lock fields | operator retry |
| private queue lease renewal | 823-853 | `SET private_queue_lease_until = GREATEST(COALESCE(...), now()+lease)` | lease only extends |
| killJobs (shared tail) | 1614-1672 | parents locked first, then `SELECT id ... ORDER BY id FOR UPDATE` (1673), notify parents | |

Lease tokens: `minion_jobs.lock_token` is a per-claim random token (`claim(lockToken, ...)` at 1463). The `gbrain_cycle_locks.acquisition_token UUID` (lease-schema.ts:1-5, applied in schema.sql:1596-1598 as a GENERATED region from lease-schema.ts) is a separate lease identity for cycle, sync and maintenance locks; the beacon queue `LEASE_BEACON_QUEUE` stores that UUID in `lock_token` so a drain lease can be reaped (queue.ts:2179-2180).

Retry semantics: `max_attempts` default 3 (queue.ts:635) and `backoff_type` exponential with jitter 0.2 (635-638). `attempts_made` counts completed failures; `attempts_started` counts claims (chk_attempts_order at schema.sql:1362). Retries are bounded by `retryOnStalePlan` (retry-matcher.ts:132) for lost plan races and `lockRetry`/`withRetry` only for idempotent promoteDelayed (queue.ts:2114-2139). claim and renewLock deliberately do not retry (comment at 2119-2125).

Exactly-once: a job is executed by at most one worker at a time because claim is `FOR UPDATE SKIP LOCKED` under one UPDATE. "Exactly-once effect" is not guaranteed: a stalled job is re-claimed, so handlers must be idempotent. The protocol trigger (schema.sql:1855-1876) rejects a claim that does not advance `claim_generation` by exactly 1, so an old binary cannot claim.

Wake-up: see section 2 (NOTIFY). The claim loop also polls.

Multi-process: the worker runs in `jobs work` (CLI), `serve`, child processes (child-worker-supervisor.ts, run-child.ts) and the supervisor (supervisor.ts). All of them use the same SQL claim, so the database is the coordination point. PGLite is a single process (see 11).

Dedup and admission: src/core/minions/admission.ts (383) and submission-authority.ts (395) combine the advisory-locked count (queue.ts:385-488) with the `ON CONFLICT` idempotency key.

Rust store at the pin. The store has its own job queue. `claim_next_job` is one write transaction, so a claim is exclusive without `SKIP LOCKED` (`rust/crates/gbrain-store/src/jobs.rs:1218`), and it advances `claim_generation` and sets `lock_token` and `lock_until` (`jobs.rs:1288-1301`). Renew, complete and fail each require `status == "active"` and a matching `lock_token` (`jobs.rs:1316-1413`). The stalled reaper is `reclaim_stalled_jobs` (`jobs.rs:1481`), admission is `admit_job` (`jobs.rs:1068`) and the idempotency key is handled in `coalesce_on_idempotency_key` (`jobs.rs:1143`). The napi addon exports these (`rust/crates/gbrain-napi/src/families/jobs.rs:161-172`). No TS engine member calls them. The TS queue reads and writes `minion_jobs` through `executeRaw` (`queue.ts:704, 751, 760`), and the Rust engine refuses `executeRaw` (section 11). So on a Rust brain the TS claim, complete, fail and admit paths are not served. The `minion_queue` members that are served are `acquireCycleLock`, `refreshCycleLock` and `releaseCycleLock` (`src/core/rust-engine/store-members/jobs.ts:12-20`) and the health reads (`src/core/rust-engine/store-members/jobs-health.ts:14-24`). `readCycleLocks`, `deleteCycleLock`, `deleteCycleLockIfStale` and `takePageEmbeddingLease` are refused. `admit_job` applies a per-name quota and refuses with `queue_quota_exceeded` (`jobs.rs:1060-1066`, `quota_max_waiting` at `:605`). The module header lists a `sweeps` submodule that covers cancel, kill, prune and promote (`jobs.rs:14`). Whether it matches `promoteDelayed` was not verified.

### 6. Roles, RLS, grants, SECURITY DEFINER, search_path

RLS:
- src/schema.sql:1896-1927: a `DO` block enables RLS on 35 named tables (pages, content_chunks, links, tags, raw_data, timeline_entries, page_versions, ingest_log, config, files, minion_jobs, sources, access_tokens, mcp_request_log, minion_inbox, minion_attachments, subagent_*, gbrain_cycle_locks, dream_verdicts, eval_*, calibration_profiles, take_*, oauth_clients, oauth_tokens, oauth_codes, and others; the array is at `:1912-1921`, counted by quoted names) only when the current role has BYPASSRLS or is superuser (the check at `:1907`, which also accepts an inherited role). If not, it prints a WARNING (`:1927`) and enables nothing.
- The same conditional pattern appears for each later table. `ENABLE ROW LEVEL SECURITY` is on 34 lines of `schema.sql`, one of them a comment (`rg -c 'ENABLE ROW LEVEL SECURITY' src/schema.sql`), spread over `:1922`, `:2461`, `:2745`, `:3162` (the `shared_skill_*` and `persistence_writer_protocols` loop), `:3227-3381` (decision and `decide_*` tables, `fact_relink_attempts`), `:3409-3487` (`link_*`, `core_edit_notices`), `:3507-3562` (`fact_purges`, `take_purges`, `page_purges`, `derivation_inputs`, `needs_rederive`), `:3621-3638` (`write_gate_receipts`, `write_gate_holds`, `write_gate_hold_rechecks`), `:3706-3813` (`pinned_questions`, `question_evidence`, `belief_*`) and `:3890` (`learning_items`). Later migrations repeat the block for their own tables, for example `v347-people-candidates.ts:62-65`.
- Comment at schema.sql:1897-1899: "Enabling RLS with no policies means the anon key can't read anything. Only enable if the current role actually has BYPASSRLS privilege."
- No `CREATE POLICY` statement is executed anywhere in src. The only `CREATE POLICY` text is printed for the operator by the doctor (`src/commands/doctor/checks/owner-only-marks-triggers.ts:35-42`) and named in a v322 HINT (`v322-owner-only-marks.ts:54-55`). So RLS is "on with no policies": the table is denied to every role without BYPASSRLS. Access for those roles is the separate GRANT model (see below).
- Error classification for these denials: src/core/pg-access-classify.ts:59 and :243 (SQLSTATE 28000 and 42501 map to `permission_denied`, "RLS or missing GRANT").

GRANT / REVOKE: no `GRANT` is executed in src. One migration executes `REVOKE ALL ... FROM PUBLIC` on two tables, `people_promotion_receipts` and `people_candidate_labels` (`src/core/schema-migrations/v347-people-candidates.ts:60-61`). Other privileges are assumed to come from the hosting platform (Supabase roles, the `postgres` role). Migrations v278 and v281 say they change no privileges (v278-writer-fence-fail-closed.ts:25, v281-derived-state-maintainers-fail-closed.ts:27), and v283 says it adds no SECURITY DEFINER (v283-folder-access-rules.ts:35). The doctor prints the `GRANT` text for the operator and does not run it (`owner-only-marks-triggers.ts:33-42`).

SECURITY DEFINER: none declared. `derived-state-maintainers.ts:13` says so explicitly (#7659), and the same words are in the v278, v281, v283, v322 and v332 headers (`rg -n 'SECURITY DEFINER' src` matches only comments). No trigger function declares it, so each runs with the default SECURITY INVOKER.

search_path hardening: src/core/function-search-path.ts:
- `LEGACY_SEARCH_PATH_SETTINGS` (`function-search-path.ts:25`): `pg_catalog, public` and `pg_catalog`.
- `PINNED_FUNCTION_NAMES` (`:37-54`): 68 function names gbrain installs in public (counted by quoted names). The list is used by hardening, the doctor check and tests (test/function-search-path-pglite.test.ts, test/e2e/function-search-path-postgres.test.ts, scripts/check-search-path.sh).
- `hardenFunctionSearchPaths(engine)` (`:138`): re-creates the ledger guards, then appends pg_temp with `ALTER FUNCTION ... SET search_path = ..., pg_temp` for owned functions only (the `pg_has_role(current_user, p.proowner, 'USAGE')` check at schema.sql:3904). The same SQL is the last statement of the schema blob (comment at `:57-63`) and runs at the end of every migration run (`migrate.ts:460`).
- Why pg_temp is appended. A pinned path that does not name pg_temp lets a temp table shadow the ledgers a guard reads (fact_purges, page_purges, take_purges, fact_withdrawals). Comment at function-search-path.ts:1-10 (#7632).
- Schema blob list: schema.sql:3903 repeats the names (`proname IN (...)`, 68 names).

Event trigger. `v035-auto-rls-event-trigger.ts` creates the event trigger `auto_rls_on_create_table` (`:92`), which runs the function `auto_enable_rls` after `CREATE TABLE`, `CREATE TABLE AS` and `SELECT INTO` (`:92-95`) in `public` and enables RLS on the new table, and it backfills RLS on existing `public` tables that lack it and carry no `GBRAIN:RLS_EXEMPT` comment (`:20-23`). Both objects are created only when absent (`:35-37`, `:88`), and the migration is a no-op on PGLite (`:51`, `:134`). The name `auto_enable_rls` is first in the pinned-function list at `schema.sql:3903`. Creating an event trigger needs a superuser, so the migration raises one actionable error when the role cannot (`:98`).

Access control model (application level):
- src/core/scope.ts (35 matches of the scope patterns), src/core/access/* (policy, members, attest-sources, open-pages, folder rules), src/core/grants/* (model, service, legacy-token, profiles, shared-exposure, lifecycle), src/core/oauth-grants.ts, src/core/oauth-provider.ts, src/core/persistence/authority.ts and ownership.ts, src/core/minions/submission-authority.ts. These decide who may read or write a page, source, job or shared skill. They run in the gbrain process, not in Postgres.
- Postgres-side authority is limited to the GUC guards listed in section 1, which read values set by the same gbrain process. A session with direct database access can set those GUCs itself.

Supabase assumptions:
- The `postgres` role with BYPASSRLS is assumed (schema.sql:1896-1899; connection-manager.ts:6-7 mentions the Supabase pooler and its 2-minute statement_timeout).
- Pooler URL conventions: src/core/supabase-pooler-url.ts (deriveDirectUrl, deriveSessionPoolerUrl, isSupabasePoolerUrl), used by connection-manager.ts:46 and :121-133.
- `application_name` is `gbrain <kind>:<pid>:<nonce8>` (db.ts:349-358) so the owner can be found in pg_stat_activity; the comment says this is partial behind a transaction pooler.

Rust store at the pin. The store has no roles, no `GRANT`, no `SECURITY DEFINER` and no `search_path`. `rg -n -i 'bypassrls|security definer|create policy' rust/crates/gbrain-store/src` matches only test and comment text (not verified line by line). Access decisions are made in store code over its own records. For folder rules the store answers the reads that `engine-sql/access-control.ts` runs as SQL, and its header says "The store has no row-level security" (`rust/crates/gbrain-store/src/access_rules.rs:1-10`; policy writes in `access_policy.rs:1-12`). The TS engine class `access_control` has 8 members and none is served by a Rust brain (`isFolderRestricted` at `src/core/rust-engine/members.ts:323`, seven more in `src/core/rust-engine/members/access.ts:6-13`, and no `store-members` entry for `readFolderAccess`), so those store functions are not reachable from the TS access layer yet. `row_security` appears only as a mark the shadow seed copies (`src/core/rust-engine/store-members/private-provenance.ts:269`). `ownerOnlyMarkTriggers` is classed `raw_sql` and refused (`members.ts:44`). The event trigger, the 35-table RLS loop and the `REVOKE` have no Rust counterpart, because there is no second role to protect against. A brain on the Rust store is protected only by the process lock (section 11) and by the filesystem permissions of its directory (not verified).

### 7. Transactions, isolation, timeouts, cancellation, retries

Transaction entry points:
- `beginReadWrite(pool, fn)` (src/core/postgres-engine/read-write-transactions.ts:47): `pool.begin('read write', fn)`. On a standby (SQLSTATE 0A000 "read-write mode during recovery", `standbyRefusal` at `:42-43`) it reopens without the mode.
- `readWriteTransactions(conn)` (read-write-transactions.ts:59): wraps a pool so every `begin` is read-write.
- `retryReadOnlyAutocommit(conn, run)` (read-write-transactions.ts:65-76): on 25006 (read_only_sql_transaction) re-runs the statement inside `BEGIN READ WRITE` once; a 25001 retry error reports the original (`:73`).
- `reservedTransactions(reserved)` (src/core/postgres-engine/reserved-transactions.ts:39-111): BEGIN READ WRITE, savepoints named `s0..sN` (`:50-54`), pipelines BEGIN with the first statement unless the pool is a transaction pooler (`max_pipeline` 0, `:49`); a COMMIT that does not answer COMMIT throws 25P02 (reserved-transactions.ts:68).
- `withTransactionAbort(signal, run)` (src/core/postgres-engine/transaction-abort.ts:51-87): on abort, `cancelAndDiscard()` sends a CancelRequest, waits for settle, then discards. Throws `AbortError` with `cause` and `cancelFailure` (`CANCEL_UNCONFIRMED`, `:14`).
- `reserveWithCancellation(reserve, signal)` (src/core/postgres-engine/cancellation.ts:17-43): races the connection reserve against the signal. A driver without `discard` fails with `postgres_cancellation_unavailable` (cancellation.ts:7-14).

Bounded statements:
- `runBoundedStatement` (src/core/postgres-engine/bounded-statement.ts:36-77): `BEGIN READ WRITE; SET LOCAL statement_timeout = <ms>; [SET LOCAL jit = off]` pipelined with the statement and COMMIT, on one reserved connection. Used for #6278 preparation reads.
- `runDeadlineRead` (bounded-statement.ts:93-140): `BEGIN READ ONLY; SET LOCAL statement_timeout = <time left>`, with `stuck` discard after `settleMs` if COMMIT does not return (comment at `:85-86`).
- `jitOff` (src/core/postgres-engine/jit-off-statement.ts:1-60): reads `current_setting('jit')` once per pool, adds `SET LOCAL jit = off` only when JIT is on. Restores the caller's value inside a caller's transaction.
- Keyword timeout (src/core/postgres-engine/keyword-statement-timeout.ts:1-78): transaction-local `statement_timeout` around keyword/title/CJK search, default 8000 ms, range 1000-60000 (lines 28-30). Resolved once per connection.
- Keyword negative cache (src/core/postgres-engine/keyword-timeout-cache.ts): after a 57014 on a keyword statement, the same statement (hashed with its parameters) is refused for `search.keyword_timeout_negative_cache_seconds` (default 600).
- CJK search: src/core/engine-sql/cjk-search.ts:12, 138 (`set_config('statement_timeout', ..., true)`).
- Planner refresh: src/core/planner-stats.ts:210-211 (`statement_timeout='60s'`, `lock_timeout='2s'`).
- Vector prewarm: src/core/vector-prewarm.ts:152 (`SET LOCAL statement_timeout = 0`).
- Migrations: src/core/migrate.ts:212-231 (per-migration `SET LOCAL statement_timeout = migrationStatementTimeoutMs()` and `SET LOCAL lock_timeout = resolveSchemaLockTimeoutMs()`, inside `engine.transaction` unless `transaction: false`).
- Session defaults: src/core/db.ts:346-347 (`statement_timeout` and `idle_in_transaction_session_timeout` = 5 min; env `GBRAIN_STATEMENT_TIMEOUT` and `GBRAIN_IDLE_TX_TIMEOUT` at `:453-454`), delivered as startup parameters (`:453-456`) and the connection option at db.ts:544. A transaction pooler drops them (db.ts:337-340), so the guarantee is absent through port 6543.
- DDL pool (src/core/connection-manager.ts:100-103, 453-454): `statement_timeout` 30 min, idle-in-transaction 5 min.
- Initial lock acquisition for init: `SET LOCAL idle_in_transaction_session_timeout = 0` (init-schema-lock.ts:201) so the migration lock transaction can sit idle.

Isolation levels:
- READ COMMITTED explicitly for the migration lock transaction (init-schema-lock.ts:198, comment at `:196-197`) with the comment that a snapshot would make CREATE INDEX CONCURRENTLY wait on it.
- REPEATABLE READ is set at eight places (`rg -n 'REPEATABLE READ' src` minus comments): src/core/ops/pages.ts:168, src/core/ops/valid-time-read.ts:321, src/shadow/write-capture.ts:93, src/shadow/read-pool.ts:45, src/shadow/seed.ts:184, src/core/engine-sql/transaction-settings.ts:97, src/commands/export.ts:113 and src/core/persistence/sync-pass.ts:389.
- No SERIALIZABLE anywhere in src (grep: zero). Serialization conflicts are not retried by code.

Retry and error classification:
- `isRetryableConnError` (src/core/retry-matcher.ts:157-165): connection-class SQLSTATEs (08xxx, 57P01-03, 53300), excludes 57014 and lock timeouts.
- `isStatementTimeoutError` 57014; `isLockTimeoutError` 55P03 (retry-matcher.ts:145).
- `withRetry` and `BULK_RETRY_OPTS` (src/core/retry.ts, 359 lines): `maxRetries=3, delayMs=1000, delayMaxMs=10000, jitter='decorrelated'`.
- Deadlock: src/core/migrate.ts:259-268 retries once after 250 ms on 40P01, and `isDeadlockError` at `:368-372` matches the code or the message.
- Persistence transient codes: src/core/persistence/transient-retry.ts:62 lists 40001, 40P01, 55P03, 57014, 53300, 57P01-03, 08xxx.
- Repair/item classification: src/core/connectors/item-holds.ts:110 maps 57014 to `statement_timeout`, 55P03 to `lock_timeout`, 40001 and 40P01 to `database_contention`.
- Engine error predicates: src/core/engine-errors.ts (PageMissingError only; no SQLSTATE here). The 42703 predicate guard is scripts/check-schema-error-predicates.ts (ALLOWLIST and `isMissingSchemaObject`).

SQLSTATEs named in src (counts are matching lines of `rg -c "['\"]<code>['\"]" src --glob '!*.test.ts' --glob '!*generated*' --glob '!*schema-migrations*'`, summed over files, so they include lists and comments): 57014 (49 lines), 42501 (42), P0001 (39, raised by gbrain guard triggers), 55P03 (20), 40P01 (10), 25006 (2), 25001 (1), 25P02 (6), 0A000 (4), 42P01 (20), 42703 (12), 42P07 (1), 23505 (6), 23503 (7), 53300 (5), 57P01 (4), 57P02 (3), 57P03 (4), 08006 (5). The authoritative list is `rg -n "'[0-9A-Z]{5}'" src`.

Cancellation:
- Query cancel is `CancelRequest` through the driver's `cancelAndDiscard`, not `pg_cancel_backend`. No `pg_cancel_backend` call exists in src. `pg_terminate_backend` appears only in operator-facing text or comments (`rg -n pg_terminate_backend src`; for example init-schema-lock.ts:143-145, migrate.ts:70, 142, 569, schema-lock-timeout.ts:92-93, doctor.ts:700).
- The worker's abort path is `renewLock` with an `AbortSignal` (`renewLock` at queue.ts:2095-2110, call at `:2104` with the `opts` that carry the signal). The statement is cancelled and the reservation discarded.
- Pool stuck watchdog: db.ts:400-440 (`inflight_max` at `:440` = statement_timeout + grace; `onstuck` at `:434`).

The `engine.transaction` callback form is the normal write path. The engine-level wiring was not re-verified line by line in this pass; the read-write wrapper is `beginReadWrite` (read-write-transactions.ts:47).

Rust store at the pin. Transactions: `Store::write` is the unit of atomic write. An explicit transaction holds the writer exclusively (`begin_write_exclusive`, `rust/crates/gbrain-store/src/occ_kv.rs:738`), and writes inside it are not conflicted or retried. Layers give statement-level rollback and savepoints (`transactions.rs:609` `savepoint`, `:633` `release_savepoint`, `:644` `rollback_savepoint`, `:659` `commit_transaction`). A read-only transaction is `begin_transaction(read_only)` (`transactions.rs:564`), and a write inside it fails with `read_only_transaction` (`transactions.rs:527, :1031`; `error.rs:66-67`), which the TS engine maps to SQLSTATE 25006 (`src/core/rust-engine/store-errors.ts:63-64`). The TS members `transaction`, `transactionDirect` and `lockPageKeys` are served (`src/core/rust-engine/store-members/transactions.ts:279, 288, 304`; `members.ts:46-50`). `beginSnapshotRead`, `declarePersistence` and `requireSynchronousCommit` are refused. `rust/docs/store/transactions.md:6-8` still says the TS side has not landed, which no longer matches the code. Timeouts: the Rust crates have no `statement_timeout`, `lock_timeout` or idle-in-transaction setting (`rg -n 'statement_timeout|lock_timeout' rust/crates --glob '*.rs'` has no match). The TS member comments say the store has no statement deadline and drop `timeoutMs` (`src/core/rust-engine/store-members/cli-entities.ts:9`, `keyword.ts:84`). So the 8 s keyword bound, the 57014 negative cache and the migration `SET LOCAL` timeouts do not exist on a Rust brain, and no negative cache was found (`keyword/vector_cache.rs:1-3` is a vector cache). Cancellation works only at the writer gate. An `AbortSignal` is honored while a transaction waits for the open one and ends with `cancelled` (`src/core/rust-engine.ts:154-156, :550`). Once the callback runs, the signal is ignored (`rust/docs/store/transactions.md:100`). The napi addon has a `CancelToken` (`rust/crates/gbrain-napi/src/binding.rs:279-299`), and whether it reaches store calls was not verified. Errors: the store has its own codes (`error.rs:9-71`; table at `rust/README.md:185-192`) and TS maps `store_closed` to `engine_closed`, `store_locked` to `rust_store_locked` and `read_only_transaction` to 25006 (`store-errors.ts:33-71`). No other SQLSTATE is produced (`rust/docs/store/vectors.md:50-51`, "the store has no SQLSTATE codes"), so a caller that branches on 57014, 40P01, 55P03 or P0001 never sees those codes from the Rust store. `write_conflict` is retried inside `Store::write` and reaches TS only after 1,000 failed attempts (`lib.rs:245-246, :601-625`).

### 8. Connection-level and runtime features

Pools and modes:
- `ConnectionManager` (src/core/connection-manager.ts): three pools. `read` (lines 273-277: `max = resolvePoolSize`, `idle_timeout 20 s`, `max_lifetime` from `resolveMaxLifetimeSeconds`); `direct` (:436-446: `prepare: true`, the DDL and session-mode path); `ddl` (statement_timeout 30 min, `:453`). Pool sizes: `GBRAIN_POOL_SIZE` (db.ts:246-253, default 10 at `:62`), `GBRAIN_DIRECT_POOL_SIZE` (connection-manager.ts:168-175, default 3 at `:98` for the resident profile and 1 otherwise, values above 20 ignored).
- Transaction pooler detection: port 6543 is a transaction pooler (connection-manager.ts:110-112 `isTransactionPoolerUrl`; db.ts:76 `AUTO_DETECT_PORTS`). On that port: `prepare: false` (`resolvePrepare`, db.ts:67-91) and `max_pipeline: 0` (db.ts:112-146) unless the URL or env overrides.
- `max_lifetime` is jittered per connection (db.ts:301-302); `GBRAIN_POOL_MAX_LIFETIME_S` overrides it, and 0 turns recycling off (db.ts:277-298).
- Connection timeout: `resolveUrlConnectTimeout` (db.ts:234, used at `:526`) reads `connect_timeout` from the URL.
- Pool stats: src/core/postgres-engine/pool-stats.ts (driver queue counters: max, open, busy, full, reserved, connecting, queued, inflight_oldest_ms; the comment at `:9` says the driver's query queue is one a transaction-mode pooler cannot see).
- Pool stall watch: src/core/postgres-engine/pool-stall-watch.ts:1-76; 30 s tick (`POOL_STALL_TICK_MS`, line 12); warns `pg_pool_stalled` when connections are checked out and no statement completed for two ticks; `pg_pool_recovered` on recovery.
- Pool gauge: src/core/pool-gauge.ts (CheckoutGauge: acquire, checkedOut, release).
- Pooler notices: src/core/pooler-notice.ts (warnPoolerPrepareOffOnce).
- Direct vs pooled routing for each operation: `executeRawDirect` (queue.ts:1466-1469 comment and call at `:1489`; renewLock comment at `:2100-2103`, call at `:2104`) runs on the session pool; `executeRaw` uses the read pool. The comments say the heartbeat must not run on the transaction pooler.

Introspection used at runtime:
- `pg_stat_activity` and `pg_locks`: init-schema-lock.ts:66-74, 166-169 (holder pid for the advisory lock); schema-lock-timeout.ts:60-63 (`pg_blocking_pids`); migrate.ts:103-137 (idle-in-transaction blockers older than 5 min, `:119-122`, excludes the migration lock's application_name).
- `current_setting('server_version_num')`: db.ts:211; migration-preludes.ts:123; graduation-target.ts:203; schema-migrations/v011-links-provenance-columns.ts:26.
- `current_setting('jit')`: jit-off-statement.ts:37, 48.
- `pg_size_bytes(current_setting('max_wal_size'))` etc.: pglite-engine/checkpoint-guard.ts:118 (PGLite only).
- `pg_proc.proconfig`, `pg_roles`, `pg_class.relrowsecurity`, `pg_has_role`: schema.sql:1907 and 3903-3904; function-search-path.ts:79 (`legacySearchPathFunctions`).
- `pg_stat_*`: src/core/planner-stats.ts, src/core/search/projection-statistics.ts (27 `pg_` identifiers by `rg -o 'pg_\w+'`), src/core/embedding-dim-check.ts, src/core/schema-verify.ts, src/core/owned-table-shapes.ts. These read planner statistics and table shapes; detailed use is covered in Part 1 and in `schema.md`.
- `information_schema`: used by schema verification (grep count per file was highest in test helpers and src/core/schema-verify.ts).
- COPY: no `COPY` statement in src. Bulk loads use multi-row INSERT and `unnest` (Part 1, section 6).
- VACUUM: only `VACUUM <tables>` on PGLite, built in `src/core/engine-sql/facts-purge.ts:609-613` and run from `purge-verify.ts:518-519`, and a text suggestion `VACUUM (VERBOSE)` for Postgres (purge-verify.ts:544-545, 678-679). No autovacuum tuning in code.
- ANALYZE: planner-stats.ts (PGLite row-delta ANALYZE, header lines 2-23, `planner.auto_analyze` setting, `import.analyze_every_pages` default 500 at line 38); Postgres ANALYZE is wrapped in `lockTableForAnalyze` (analyze-lock.ts:11-24) so it is deferred rather than waiting (behavior-change-notice.ts:985).
- CREATE INDEX CONCURRENTLY: src/core/vector-index.ts:306 (`CREATE INDEX CONCURRENTLY IF NOT EXISTS <tempName>` then swap); src/core/embedding-ann-build.ts:100-103 (drop-invalid then CREATE CONCURRENTLY on a reserved backend, session timeout lifted because CONCURRENTLY cannot run in a transaction; comment at 101-102); src/core/backfill-base.ts:16, 105; many migrations with `transaction: false` (47 lines match in `src/core/schema-migrations`).
- Sequences: SERIAL and BIGSERIAL primary keys throughout schema.sql (for example :100, :358, :476, :501); `page_generation_clock_seq` (schema.sql:255, nextval at `:269`) via nextval, which is non-transactional in Postgres.
- Error codes at connection level: 08xxx treated as retryable (retry-matcher.ts:157-165); 08006 in src/core/audit/lock-renewal-audit.ts.

Prepared statements: `prepare: false` through the transaction pooler (db.ts:65-79); `prepare: true` on the direct pool (connection-manager.ts:443). `runBoundedStatement` takes a `prepare` option (bounded-statement.ts:33-77, default true) and passes it through to the statement.

### 9. Introspection, planner and maintenance interactions (cross-cutting)

- A brain that the planner misjudges (no ANALYZE) reads slowly. The engine owns ANALYZE timing, which runs after embed drains, imports (every 500 pages), and by row delta on PGLite. These call sites are in src/core/planner-stats.ts and src/core/embed-*.
- ANALYZE and autovacuum share SHARE UPDATE EXCLUSIVE. An ANALYZE that waits cancels a non-wraparound autovacuum after deadlock_timeout (analyze-lock.ts header). gbrain prevents that with NOWAIT.
- `CREATE INDEX CONCURRENTLY` cannot run in a transaction and waits for older snapshots. The migration lock uses READ COMMITTED for that reason (init-schema-lock.ts:196-198).
- Schema replays (CREATE INDEX, ALTER TABLE ENABLE ROW LEVEL SECURITY) take ACCESS EXCLUSIVE. The RLS block at schema.sql:1903-1925 is conditional so a re-run does not take the lock (#5227 note at `:1909-1911`).

Rust store at the pin. The Rust store has no `ANALYZE`, `VACUUM` or `CREATE INDEX CONCURRENTLY` (`rg -n 'ANALYZE|VACUUM|CONCURRENTLY' rust/crates --glob '*.rs'` has no match), so the ANALYZE deferral, the planner refresh and the concurrent index build have nothing to attach to. Space is managed by redb, and a compaction call was not found (not verified). Row ids come from counters that are never reused, including after a rollback (`rust/crates/gbrain-store/src/transactions.rs:1-30`), unlike a Postgres sequence, which leaves gaps. On disk the store writes `FORMAT_VERSION = 7` and reads versions 1 to 7, and an unknown version fails with `format_unknown` (`format.rs:39-41, :71`). Snapshot, seed and engine migration live in `snapshot.rs`, `seed.rs` and `engine_migration.rs`. Their fidelity against a Postgres or PGLite brain was not verified. The TS side picks the engine in `src/core/engine-construct.ts:21-38` (`case 'rust'` needs an absolute `database_path` and the addon, found through `GBRAIN_RUST_ENGINE_ADDON`) and the config type allows `'postgres' | 'pglite' | 'rust'` (`src/core/config.ts:37`). `servedCapabilities` reports only a capability whose members are all served (`src/core/rust-engine/store-capabilities.ts:10-19`), which gives 18 capabilities. A count by script over `members.ts` and `store-members/index.ts` gave 581 members, of which 285 are served (7 marked `implemented` and 278 `STORE_MEMBERS` keys) and 296 are refused with `engine_capability_missing`. By class, served over total, `transactions` 5/8, `minion_queue` 11/20, `persistence_journal` 6/71, `access_control` 0/8, `raw_sql` 0/49, `keyword_search` 6/6, `vector_search` 2/2 and `managed_persistence` 0/1.

### 10. Multi-process concurrency model (central risk)

Processes that can touch one brain at the same time: the CLI (each `gbrain <cmd>` is a separate process with its own pool or PGLite handle), `gbrain serve` (MCP server, HTTP), `gbrain jobs work` and the supervisor (child processes), cron or launchd jobs (autopilot, cycle), and hook commands (`src/commands/hook.ts`, short CLI processes). Evidence: src/core/minions/child-worker-supervisor.ts, src/commands/jobs/supervisor.ts, src/core/autopilot-lock.ts, src/core/cli-socket/server.ts, src/core/persistence/ipc.ts (Unix socket IPC, 548 lines), src/core/persistence/coordinator.ts (910 lines, 'writer coordinator').

Postgres: each process has its own connection pools. Coordination is by:
1. Advisory locks (key 42 schema; per-key xact locks), section 3.
2. TTL lease rows (`gbrain_cycle_locks`), section 5 and db-lock.ts. Holder pid, host, token; steal only after TTL expiry and only when the holder has not refreshed within the steal grace (`engine-sql/cycle-locks.ts:36-38`, grace from `resolveStealGraceSeconds` at `db-lock.ts:97`), refresh fenced by pid and token (`cycle-locks.ts:41-45`), and reap dead same-host holders after a grace window (`isHolderDeadLocally` at `db-lock.ts:165`, "PID reuse" comment at `:78`).
3. Row locks and `SKIP LOCKED`, section 4-5.
4. The persistence coordinator (persistence_brain singleton, persistence_requests, effects, writer guards; section 1). It appears to be the design for "one writer per brain", with `persistence.single_consumer` as a switch (behavior-change-notice.ts:983).

PGLite: one process at a time per data dir. Lock is a kernel lock through a native binding (src/core/persistence/native-lock.ts:1-25, `tryAcquireNativeLock`, "Stable OS locks for cooperating writers on one owner host. No TTL takeover"), with metadata (pid, process start time, boot id, pid namespace) in `<dataDir>/.gbrain-lock/lock` (`src/core/pglite-lock.ts:1-12`, `LOCK_FILE` at `:17`). Heartbeat every 30 s (pglite-lock.ts:13, timer at `:288`). Contention returns `PgliteBusyError` (`pglite_busy`, `:20-21`). A legacy `.gbrain-lock` folder with an unverifiable owner returns `LegacyOwnerUnverifiedError` (`:33`, which extends `PgliteBusyError`). Whether each is retryable was not re-checked.

Consequences:
- On Postgres, several processes run concurrently and rely on the database locks above. This is the supported multi-writer mode.
- On PGLite, only one gbrain process can hold the data dir; a second CLI command, or the MCP server while a CLI runs, gets `pglite_busy` (or waits, depending on the caller's wait budget). The MCP server and cron are therefore single-owner.
- Hooks and cron jobs inherit the same constraint; the code surfaces it as a typed error, not as silent corruption.
- The single-writer design is also why the PGLite checkpoint guard and in-process write queue exist (section 11).

Rust store at the pin. The Rust store has one owner per brain directory. redb's `DatabaseAlreadyOpen` becomes the store error `store_locked` (`rust/crates/gbrain-store/src/redb_kv.rs:31`, `lib.rs:262-263`), and the TS engine reports it as `rust_store_locked` (`src/core/rust-engine/store-errors.ts:48-49`). `Store::open_dir_read_only` (`lib.rs:318`) writes no bytes, but it still fails with `store_locked` while a writable handle exists (`lib.rs:316-317`). So a second process cannot open the directory, which is the same failure shape as PGLite's `pglite_busy`. The Rust crates contain no daemon. Sharing across processes is done in TS. The first process to take the owner lock (`<db>.gbrain-owner.lock`, `src/core/rust-engine/owner-ipc/protocol.ts:76-77`) serves its engine on a Unix socket, and later processes connect as clients (`owner-ipc/election.ts:1-13`). The server bounds calls with a permit pool and `owner_busy` (`owner-ipc/server.ts:7-27`) and checks the peer uid (`server.ts:28-30`). The owner socket refuses `transaction`, `transactionDirect`, `withReservedConnection`, `holdSchemaMigrationLock` and `keywordBoundedRead` (`owner-ipc/routes.ts:33`). Within one process, writes use one write transaction at a time by default. The napi binding turns on optimistic concurrent writes only when `GBRAIN_RUST_CONCURRENT_WRITES=1` (`rust/crates/gbrain-napi/src/store_binding.rs:176-182`, `gbrain-store/src/lib.rs:149-151, :227-243`). Under that option a commit that read a stale key fails with `write_conflict` (`occ_kv.rs:68-73, :531-537`), and `Store::write` re-runs it up to `WRITE_RETRY_LIMIT = 1_000` times (`lib.rs:245-246, :601-625`). The Rust store has no isolation setting (`rg -n 'REPEATABLE|SERIALIZABLE' rust/crates --glob '*.rs'` has no match). A line-by-line comparison of the PGLite lock protocol (`src/core/pglite-lock.ts`) and the Rust owner election was not done.

### 11. PGLite-specific runtime behavior

| Feature | Behavior | Location |
|---|---|---|
| Single connection | all statements go through one `PGlite` handle; `_dbWork.admit` serializes writes and page transactions | src/core/pglite-engine.ts:842-860, 893, 1305-1318 (`transaction` uses `db.transaction` and the admit gate) |
| No advisory locks | PGLite takes no advisory lock in initSchema (comments at init-schema-lock.ts:22, engine-sql/executor.ts:69-71 and engine-sql/facts.ts:7). The schema lock is the in-process `inProcessSchemaLocks` WeakMap | src/core/schema-migration-lock.ts:12-36 (`inProcessSchemaLocks` at `:12`) |
| No row-level concurrency | `FOR UPDATE` and `SKIP LOCKED` are accepted but meaningless with one connection; the same SQL runs and succeeds. The queue claim is still `FOR UPDATE SKIP LOCKED` | src/core/minions/queue.ts:1510 |
| Checkpoint guard | before an outermost write transaction, runs `CHECKPOINT` when WAL since redo passes half of the automatic trigger (256 MB cap). Prevents a nested checkpoint that spins at 100% CPU on PGLite 0.4.x | src/core/pglite-engine/checkpoint-guard.ts:1-171 (comment at `:8-9`, `CHECKPOINT_GUARD_MAX_BYTES` at `:16`) |
| No statement timeout | keyword searches run with no statement timeout | src/core/postgres-engine/keyword-statement-timeout.ts:23 ("PGLite runs these statements with no statement timeout") |
| No autovacuum; manual VACUUM | purge verification runs `VACUUM <tables>` on PGLite and suggests `VACUUM (VERBOSE)` on Postgres | src/core/engine-sql/facts-purge.ts:609-613; src/core/facts/purge-verify.ts:518-519 |
| Planner ANALYZE by row delta | PGLite has no autovacuum, so gbrain runs ANALYZE itself | src/core/planner-stats.ts:2-23 |
| WASM heap | pglite.wasm caps its heap at 2 GiB; HNSW build is restricted | src/core/vector-index.ts:66-73 (comment) |
| Init failure classification | `wasm-abort`, `corrupt`, `bunfs` verdicts for WASM init errors | src/core/pglite-engine.ts:499-510 (comment) |
| WAL repair | `pglite-repair` backups and restores `pg_wal` and `pg_control` | src/core/pglite-engine.ts:614-615; src/core/pglite-resetwal.ts |
| Schema blob | no `notify_minion_job_change` trigger, no `minion_job_notify` trigger in the PGLite template (src/core/pglite-schema.generated.ts); function names are still in the pinned list | src/core/pglite-schema.generated.ts |
| Savepoint-free transactions | PGLite transaction helper `composablePgliteTransaction` and `transactionMemo` (page-state) | src/core/page-state/transactions.ts:28, 59 |

### 12. Access control and authorization summary

- Database-level: RLS enabled, no policies, bypass by the gbrain role (section 6). No `GRANT` runs in code. One migration runs `REVOKE ALL ... FROM PUBLIC` (`src/core/schema-migrations/v347-people-candidates.ts:60-61`), and the v35 event trigger turns RLS on for new tables (`v035-auto-rls-event-trigger.ts:92`). The platform provides roles.
- Application-level: `src/core/access/*`, `src/core/grants/*`, `src/core/scope.ts`, `src/core/persistence/authority.ts`, `src/core/minions/submission-authority.ts` decide read and write rights. All checks run in process before SQL, plus GUC allowlists inside triggers.
- Token-level: src/core/oauth-grants.ts (FOR UPDATE on codes and tokens, single-use exchange), src/core/token-mint.ts, src/core/grants/legacy-token.ts.
- Job-level authority: `submission_authority` must be set (trigger function at schema.sql:1855-1876, insert check at `:1858`) and `spend_authorization` gates spend-bearing jobs (`:1865-1867`).
- Rust store at the pin, access control is application code in the store. `rust/crates/gbrain-store/src/access_rules.rs:1-10` and `access_policy.rs:1-12` hold the rules. Of the 8 members in the `access_control` class, 0 are served (the per-class counts are in section 9). The Rust store has no roles, `GRANT` or `SECURITY DEFINER` (section 6). The Rust `admit_job` refuses a job over the name quota (`jobs.rs:1060-1066`).

### 13. Candidate embedded Rust replacements

Notation: "parity" is what the agent-facing contract needs. The contract only needs the observable results, not the Postgres locks.

The columns "Rust candidates", "Tradeoffs" and "Parity risks" are the proposals of the original map, and several of them name SQLite. The last column states what the Rust store does at the pin. The store is built on redb, not SQLite (`rust/crates/gbrain-store/src/redb_kv.rs:76-78`). The `rg` commands that back the cells are given in sections 2 to 9.

| Feature | Rust candidates | Tradeoffs | Parity risks | Rust store at the pin |
|---|---|---|---|---|
| Single-writer transactions (BEGIN, savepoints, read-write vs read-only) | rusqlite (bundled SQLite) with WAL + `BEGIN IMMEDIATE` for writers and one reader pool; redb (MVCC, one write txn at a time); fjall (LSM with keyspaces) | SQLite gives SQL and savepoints; BEGIN IMMEDIATE serializes all writers DB-wide (coarser than the per-key xact locks here); redb has no SQL, so all queries are hand-coded | Savepoints map to SAVEPOINT; READ COMMITTED vs REPEATABLE READ snapshots differ (WAL read txn is a snapshot per read transaction); the two REPEATABLE READ sites and the READ COMMITTED migration lock have no direct counterpart | The store chose redb with one write transaction at a time, plus opt-in optimistic concurrency (`gbrain-store/src/lib.rs:227-243`, `occ_kv.rs:1-15`). Savepoints exist (`transactions.rs:609-659`). No isolation setting exists. TS `transaction` is served (`store-members/transactions.ts:279`). |
| Advisory locks (42 and per-key xact keys) | In-process keyed mutex (dashmap of tokio/parking_lot mutexes) for per-key work; BEGIN IMMEDIATE for cross-process writes; file lock on the DB path (fs4 / fd-lock) for the schema lock | Keyed mutexes are not cross-process; file locks are advisory and need stale-holder reaping (reuse the pid + start-time + boot-id logic in pglite-lock.ts) | Shared vs exclusive derivation-scope locks (page-body/schema.ts:279) need an RW lock per source; hash collisions in hashtext keys disappear | `lockPageKeys` is an in-memory lock per layer with no record written (`transactions.rs:704`). The reserved `LOCK_QUEUE` key tag is unused (`transactions.rs:1-30`). The schema lock is `holdSchemaMigrationLock`, which the Rust engine leaves undefined so a migration serializes in-process (`members.ts:38-40`). The cross-process lock is redb's file lock (`redb_kv.rs:78, :84`). |
| Row locks (FOR UPDATE / FOR SHARE / KEY SHARE / NOWAIT) | Under single-writer, all of these become "the write transaction holds"; NOWAIT becomes `busy_timeout = 0`; FOR SHARE on sources (writers wait for purges) becomes a per-source RW lock | Coarser serialization than Postgres row locks: writers on different sources wait on each other unless the app keeps per-source locks | Deadlock-free ordering in lockPageKeys (page-state/guards.ts) is a Postgres requirement; with one writer lock it is moot but any per-key locking added later needs the same sorting | No row locks. Single writer or the OCC read-set check replaces them (`occ_kv.rs:531-537`). No NOWAIT and no per-source RW lock were found. |
| SKIP LOCKED job queue | Queue table with lease columns (lock_token, lock_until, claim_generation, attempts_*) claimed with `UPDATE ... WHERE id = (SELECT ... LIMIT 1) RETURNING` inside BEGIN IMMEDIATE; or a separate job store (redb table keyed by (queue, priority, created_at, id)) | SQLite has no SKIP LOCKED but single-writer serialization gives the same exactly-one claim; throughput is bounded by the writer | Lease timing uses `now()` and interval math; the Rust port needs one clock source (monotonic for lease duration, wall for persisted timestamps); `claim_generation` trigger rules must become app-level invariants | Built in the store, not as a SQLite table. `claim_next_job` runs in one write transaction (`jobs.rs:1218`), fenced renew, complete and fail exist (`jobs.rs:1316-1413`), and napi exports them (`gbrain-napi/src/families/jobs.rs:161-172`). No TS member calls them, and the TS queue uses `executeRaw`, which the Rust engine refuses, so the queue is not served. |
| Fenced lease token (gbrain_cycle_locks, acquisition_token) | same table in SQLite with `INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE ttl < ?` (SQLite supports upsert with WHERE since 3.24) | Same semantics; holder pid and host are diagnostic | `FOR KEY SHARE` fence (db-lock.ts:226) has no SQLite equivalent; a fence check inside the same write transaction is equivalent under single-writer | Built in the store (`jobs.rs:1605-1667`), with a TS-served `acquireCycleLock`, `refreshCycleLock` and `releaseCycleLock`. The other cycle-lock reads and deletes are refused. The store checks the lease with `assert_cycle_lease` (`jobs.rs:1810`). |
| LISTEN/NOTIFY (wake idle workers) | tokio::sync::watch or broadcast inside one process; cross-process: `PRAGMA data_version` polling on a read connection, or inotify/notify crate on a sentinel file or the WAL file; Unix socket (the existing persistence/ipc.ts pattern) | Inotify is not reliable on network filesystems; data_version is a poll, cheap (no SQL write) | Loss tolerance is already part of the design (poll backstop, sync-queue-wake.ts:16) so a lossy wake is acceptable | None. No `pg_notify` or LISTEN in `rust/crates/`, `src/core/rust-engine/` or `rust-engine.ts` (`rg -n 'pg_notify|LISTEN' ...` has no match). The commit notifier uses lease polling (`persistence/notifier.rs:1032`). A wake drainer is described in `rust/docs/store/jobs-wake.md:1-10` (body not verified). |
| Triggers (43 plpgsql functions) | SQLite triggers (BEFORE/AFTER, RAISE(ABORT, msg)) for row maintenance; app-level hooks for the GUC guards and cross-table checks | SQLite triggers can not call functions, read other GUCs or call pg_notify; the GUC allowlists (gbrain.write_sources, persistence_protocol) must become app-level checks or a config table read inside the trigger | The managed-writer and protocol triggers are fail-closed: the Rust port must fail the same writes, with the same error codes (P0001 messages) if the contract shows them | Replaced in store code for the four seen. `queue_page_projection` (`persistence/projection_queue.rs:1-13`), the knowledge revision bump (`write_guards.rs:430`), the access folder-rule stamp (`access_policy.rs:1-12`) and write trust (`write_trust.rs`). The `trust_generation_update` trigger is not kept (`jobs/access_tokens.rs:22`). No equivalent for the `minion_job_notify` trigger was found. The other trigger functions were not mapped one by one. |
| Advisory xact lock for derivation scope (shared trigger) | write-side "shared" holder = normal write transaction; purge = BEGIN IMMEDIATE | Equivalent when one writer | None if writers are serialized | No Rust equivalent of the derivation-scope lock was found by name. The store has no SQL triggers (`members.ts:41-43`, a comment), and page write checks are Rust functions (`write_guards.rs:1-10`). |
| RLS / GRANT / roles | Application authorization in Rust (typed access context passed to every query, as src/core/scope.ts and access/* already do); file permissions on the DB file; no DB roles | Loses defense in depth for a second SQL client; any process with file access sees everything | Hosted Supabase RLS deny-by-default (schema.sql:1896-1898) has no embedded counterpart; the anon key path does not exist in an embedded store. The doctor checks for RLS (pg-access-classify.ts) become moot | No roles, GRANT or RLS in the store. Folder rules are answered from store records, and the header says "The store has no row-level security" (`access_rules.rs:1-10`). The TS `access_control` class is 0 of 8 served. |
| SECURITY DEFINER / search_path hardening | Not needed in an embedded store; SQLite has no schemas to shadow and no pg_temp equivalent (temp tables still shadow main if not qualified; use `main.` qualifiers) | Shadowing risk is a Postgres-only failure mode | A temp table named `fact_purges` must not shadow in SQLite either; qualify names or disable temp_store for the guard connections | No `search_path`, no `SECURITY DEFINER` and no temp-table shadow in the store (`rg` over `rust/crates/gbrain-store/src`, see section 6). |
| Statement timeout / lock_timeout / idle_in_transaction | SQLite `busy_timeout` for lock waits; `sqlite3_interrupt` plus a progress handler for statement deadlines (rusqlite `InterruptHandle`, `progress_handler`); idle transaction timeout via an app-side timer that rolls back | The Postgres timeouts are server-side; the SQLite ones are client-side and need the interrupt to run | Keyword search 8 s bound (keyword-statement-timeout.ts) and the 57014 negative cache must be re-expressed as a deadline on the interrupt; the cache semantics are app-level and portable | None in the store. `timeoutMs` is dropped (`store-members/cli-entities.ts:9`, `keyword.ts:84`). Cancellation works only at the writer gate (`rust-engine.ts:154-156, :550`). |
| Cancellation (cancelAndDiscard, CancelRequest) | Cancellation token + `InterruptHandle::interrupt()`; dropping the connection rolls back | In SQLite the interrupt aborts the statement and the transaction is rolled back by the caller | "CANCEL_UNCONFIRMED" class (transaction-abort.ts:51-87) disappears; keep the observable error shape (AbortError with cause) | Only while a transaction waits for the writer gate (`rust-engine.ts:154-156, :550`). A napi `CancelToken` exists (`gbrain-napi/src/binding.rs:279-299`, scope not verified). `CANCEL_UNCONFIRMED` does not exist in Rust. |
| Retries on 40P01 / 40001 / 55P03 | Under single-writer these become SQLITE_BUSY / SQLITE_LOCKED (busy after busy_timeout); retry on BUSY with bounded backoff | No deadlock exists in one-writer design; the retry matcher still needs a BUSY class | Error-class names used by doctor/item-holds (item-holds.ts:110) must map SQLITE_BUSY to the same labels | Store code `write_conflict` is retried inside `Store::write` up to 1,000 times (`lib.rs:245-246`). No SQLSTATE other than 25006 is produced (`rust/docs/store/vectors.md:50-51`). |
| Pools, PgBouncer, pooler routing | Not needed: one connection per process plus a read pool (rusqlite connection pool or r2d2) | Removes PgBouncer parity entirely; the executeRawDirect vs executeRaw split disappears | Pool stall watch (pool-stall-watch.ts) and in-flight watchdog (db.ts:400-440) lose their subject; keep a stall detector on the writer mutex if the contract exposes pg_pool_stalled | No pools. One owner process holds the store, and other processes use the TS owner socket (`owner-ipc/election.ts:1-13`). No `executeRawDirect` split exists. |
| Introspection (pg_stat_*, pg_locks, pg_blocking_pids, information_schema) | sqlite_master, PRAGMA table_info, PRAGMA index_list, PRAGMA stats; lock holder = lock-file metadata | Different shape; doctor and schema-verify rewrites | Doctor output and schema-verify messages name Postgres views; keep JSON shape where the CLI contract needs it | Not reproduced. The `raw_sql` class is 0 of 49 served, so a caller that runs `pg_*` SQL through `executeRaw` is refused. |
| CREATE INDEX CONCURRENTLY, VACUUM, ANALYZE | `CREATE INDEX` (blocks writers, brief), `PRAGMA optimize` / ANALYZE, `VACUUM` (needs no open transaction; blocks writers) or `auto_vacuum=incremental` | The concurrent index build is not needed for correctness; it is needed only to avoid writer stall on large brains | The ANALYZE deferral (analyze-lock.ts) becomes moot; index build duration becomes a visible stall | None. No ANALYZE, VACUUM or CONCURRENTLY in `rust/crates` (`rg` command in section 9). |
| Sequences (SERIAL, nextval, page_generation_clock_seq) | rowid / AUTOINCREMENT; a counter table updated in its own tiny write txn | Postgres sequences are non-transactional (gaps on rollback, not undone); SQLite rowids roll back with the transaction | If any consumer relies on non-rollback uniqueness across aborted transactions (page_generation_clock_seq, 250-269), a separate durable counter is needed | Counters never reuse ids, including after rollback (`transactions.rs:1-30`). `page_generation_clock_seq` has no counterpart that was checked. |
| COPY | none needed; batched INSERT with prepared statements | none | none observed | No COPY. Bulk import is `import_members.rs` (served status not verified). |
| JSONB operators and trigger-backed JSON validation | SQLite JSON1 functions | out of scope here (JSONB parity is in Part 1, section 4) | | No `jsonb` functions in the store. Frontmatter containment is `frontmatter_holds` (see section 4). |
| Process model (CLI + MCP + cron + hooks on one brain) | (a) single writer daemon that owns the DB file and serves CLI/MCP over a Unix socket (reuse persistence/ipc.ts and cli-socket/server.ts design); (b) SQLite WAL multi-process with BEGIN IMMEDIATE and busy_timeout (CLI and MCP each open the file, writers queue); (c) redb or fjall: exclusive open per process, so only (a) works | (a) gives exact single-writer semantics and one lease owner; (b) needs no daemon but every process must handle SQLITE_BUSY and long write transactions block others; (c) cannot be shared across processes at all | This is the central risk: today on Postgres many processes write concurrently; on PGLite they cannot. Pick (a) or (b) deliberately. (c) reproduces the PGLite single-owner failure (pglite_busy) for every concurrent command | redb exclusive open. A second open fails `store_locked` (`redb_kv.rs:31`, `lib.rs:262-263`), as in option (c) of the original map. The TS side supplies the owner-socket election of option (a) (`owner-ipc/election.ts:1-13`), which refuses transactions (`owner-ipc/routes.ts:33`). |

Suggested first cut of the original map (for discussion): SQLite WAL with one writer connection and BEGIN IMMEDIATE, a table-based job queue with lease columns and fenced updates (portable from queue.ts), `PRAGMA data_version` for cross-process wake, a keyed in-process mutex for per-source work, and application-level authorization. Keep the schema-level guards as app checks and a small set of SQLite triggers for the pure row maintenance (search vector, revision counters).

What the Rust store did at the pin. It chose redb with a single writer (an optional OCC mode behind `GBRAIN_RUST_CONCURRENT_WRITES=1`, `lib.rs:149`). The job queue is a keyed record set with fenced updates (`jobs.rs:1316-1413`). There is no cross-process wake, no triggers and no SQLite. Guards are Rust functions (`write_guards.rs`) and authorization is application code. A second process cannot open the store for writing and fails with `store_locked` (`redb_kv.rs:76`).

### 14. Parity risks noted

1. Multi-process writers: Postgres supports concurrent writers from CLI, MCP, cron and hooks; PGLite supports one process. The Rust port must pick a model (daemon owner, SQLite multi-writer with BUSY handling, or exclusive file lock) and say which commands fail or wait when another process holds the brain. Any choice that is not a daemon re-creates the pglite_busy failure for concurrent commands. Rust at the pin, redb opened writable by one process only; a second open fails `store_locked` (`rust/crates/gbrain-store/src/redb_kv.rs:76-78`). The owner socket in TS lets other commands use the owner (`src/core/rust-engine/owner-ipc/server.ts:7-27`). Section 10 has the detail.
2. Job exactly-once: the claim relies on `FOR UPDATE SKIP LOCKED` plus `claim_generation` checked by a trigger. Without a DB-level trigger, the protocol invariant (advance by exactly 1 on claim) must be an app invariant and tested. Rust at the pin, `claim_next_job` raises `claim_generation` by one in code (`jobs.rs:1288`) and no trigger exists. The Rust queue is not called by the TS queue, which uses `executeRaw` (refused), so a Rust brain does not run this queue path end to end (`queue.ts:704, 751, 760`, section 5).
3. Lease fencing: every completion and renewal is `WHERE lock_token = $token AND status = 'active'`. Keep this exact predicate; a non-fenced update lets a stalled worker finish someone else's job. Rust at the pin, fenced updates are in `jobs.rs:1316-1413`, and `renew_job_lease` takes the `lock_token` (`jobs.rs:1316-1322`).
4. Time semantics: lock expiry is `lock_until < now() - grace` and `timeout_at < now() AND lock_until > now()`. Postgres `now()` is the transaction start time. Rust must not evaluate these twice with different clocks inside one transaction. Rust at the pin, the store reads the time once per write transaction and reuses it, as `now()` does (`env.rs:134-139`, `transaction_now` at `:167`).
5. Non-durable wake: NOTIFY is lossy; the poll backstop must remain. A `PRAGMA data_version` poll or a file watch is also lossy under load; keep the poll. Rust at the pin, no NOTIFY and no `PRAGMA data_version` (section 2); the worker polls.
6. Fail-closed guards: the managed-writer, protocol and allowlist triggers reject writes with SQLSTATE P0001 and typed messages (for example `writer_coordinator_required`, `git_protocol_required`). Parity requires the same refusal, not only the same data. Rust at the pin, the store has the refusal code `writer_coordinator_required` (`repair_failed_writes.rs:6, :32`). Whether every trigger refusal has the same code and message is not verified.
7. Derived-state triggers: about 10 of the 43 trigger functions (an estimate, not counted by script) update derived tables (search vector, revision counters, projection queue, derivation scope). Missing one silently breaks search or purge. Port them as explicit write-path functions with tests that compare outputs with the trigger version. Rust at the pin, no SQL triggers (`members.ts:41-43`); the projection queue and the revision bump are Rust functions (section 1). The other trigger functions were not mapped one by one.
8. Statement deadlines: keyword search has an 8 s server-side bound (default) and a 600 s negative cache; the Rust port needs an interrupt-based deadline with the same refusal (KeywordSkippedAfterTimeoutError) so callers see the same skip. Rust at the pin, no statement timeout and no `KeywordSkippedAfterTimeoutError` in `rust/crates`, `src/core/rust-engine` or `rust-engine.ts` (`rg -n 'KeywordSkipped|keyword_statement_timeout|negative_cache'` gives no match). `keywordBoundedRead` is refused as `raw_sql` (`members.ts:34`).
9. Isolation: REPEATABLE READ runs at 8 places (`ops/pages.ts:168`, `ops/valid-time-read.ts:321`, `shadow/write-capture.ts:93`, `shadow/read-pool.ts:45`, `shadow/seed.ts:184`, `engine-sql/transaction-settings.ts:97`, `commands/export.ts:113`, `persistence/sync-pass.ts:389`; section 7). A single-connection read transaction in SQLite gives an equivalent snapshot only if the read transaction is opened first. Rust at the pin, `rg -n 'REPEATABLE|SERIALIZABLE' rust/crates --glob '*.rs'` gives no match. How a Rust read gets a stable snapshot was not verified.
10. Access control: there are no RLS policies and no `GRANT` in code; the migration `REVOKE ALL ... FROM PUBLIC` (v347) and the v35 event trigger that turns RLS on are the only DDL. Authorization is application code. An embedded store exposes the file to any local process; the doctor checks for BYPASSRLS, RLS on every table and grants have no Rust counterpart and should be removed or reported as not applicable. Rust at the pin, no roles, RLS, `GRANT` or `SECURITY DEFINER`; `access_control` serves 0 of 8 members (section 6). The doctor RLS checks and the v347 `REVOKE` (section 6) have no Rust counterpart (not verified).
11. Sequences: `page_generation_clock_seq` (schema.sql:255, :269) uses nextval so concurrent writers do not serialize on a tuple. With SQLite and one writer the hotspot disappears, but the monotonic-across-rollback property is lost unless a separate counter is kept. Rust at the pin, counters never reuse ids, also after a rollback or a reopen (`transactions.rs:1-30`).
12. Maintenance: ANALYZE/VACUUM/CREATE INDEX CONCURRENTLY have no SQLite equivalent with the same non-blocking property. Index builds on a large brain will stall writers. Rust at the pin, no ANALYZE, VACUUM or CONCURRENTLY (`rg -n 'ANALYZE|VACUUM|CONCURRENTLY' rust/crates --glob '*.rs'` gives no match).
13. Connection-level SQLSTATEs: 19 distinct SQLSTATEs are branched on (section 7). Keep an internal error enum with a mapping table; do not expose SQLite codes in the contract. Rust at the pin, store errors map to a code set in `src/core/rust-engine/store-errors.ts:33-71`.
14. The PGLite checkpoint guard and WASM heap limits are PGLite-specific. The Rust port does not need them, but the migration from PGLite data dirs (pglite-repair, pglite-resetwal) is a separate parity item.
15. Migration lock: the schema lock is held across the whole migration run in a READ COMMITTED transaction (`holdSchemaMigrationTransactionLock`, init-schema-lock.ts:190-226). The Rust port needs a file lock or BEGIN IMMEDIATE held for the same span, with the same stale-holder reaping and the same operator-facing message. Rust at the pin, the lock is left undefined on the Rust engine, so a migration serializes in the process (`members.ts:38-40`).
16. Session defaults through a pooler. `statement_timeout` and idle_in_transaction are startup parameters that PgBouncer drops (db.ts:337-340). The fix in production is ALTER ROLE. The Rust port has no such gap but must not silently drop its bounds. Rust at the pin, no statement or lock timeout exists (`rg -n 'statement_timeout|lock_timeout' rust/crates --glob '*.rs'` gives no match).
17. Tests that cover this area: test/e2e/pgbouncer-transaction-pipeline-6930.test.ts, test/init-schema-lock.test.ts, test/e2e/init-schema-lock-blocked.test.ts, test/e2e/persistence-chaos.test.ts, test/e2e/analyze-yields-to-autovacuum-postgres.test.ts, test/e2e/rls-every-table-postgres.test.ts, test/e2e/function-search-path-postgres.test.ts, test/function-search-path-pglite.test.ts, test/jit-off-statement.test.ts, test/core/retry.test.ts, test/migrate.test.ts, test/e2e/postgres-stuck-connection-postgres.test.ts, test/e2e/core-memory-locks-postgres.test.ts. These are the parity suites to port first.

Not covered in depth (time-boxed): the bodies of the 68 pinned function names in `schema.sql:3903` (listed by name) and of most of the 43 trigger functions, the full persistence/ subsystem (about 150 files, only the lock, coordinator and ipc entry points were read), and the complete SQLSTATE inventory (the counts above are matching lines, not distinct call sites).


---

