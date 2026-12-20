# Pooled Postgres Operations and Workaround Retirement

Runbook for operating GBrain on multi-process PostgreSQL 16 behind a
transaction-mode pooler (PgBouncer or Supavisor), verifying post-upgrade health
with existing telemetry and server logs, and safely retiring temporary
deployment workarounds.

> **No automatic retirement.** This guide describes evidence gates for operator
> review only. Passing a local regression run, reading release notes, or seeing
> clean telemetry **never** authorizes automatic production retirement of any
> deployment workaround. Every retirement requires explicit operator
> verification of the running binary, measured post-upgrade signals, and a
> rollback-ready change.

## 1. Pooled Postgres multi-process topology

Production Postgres deployments that combine interactive MCP/CLI reads with
background indexing and scheduled upgrades separate traffic across three lanes:

| Lane | Connection target | Purpose and bounds |
|---|---|---|
| Transaction-pooled search and read lane | Transaction pooler URL (`?prepare=false`, e.g. port `6543`) | High-concurrency `search`, `query`, `recall`, and normal reads. GBrain automatically sets `max_pipeline: 0` on transaction-mode pooler URLs so statements never cross transaction boundaries ([cancellation ownership](../architecture/postgres-cancellation.md)). |
| Capped direct control and DDL lane | `GBRAIN_DIRECT_DATABASE_URL` with `GBRAIN_DIRECT_POOL_SIZE` (for example `3`) | Schema replay under advisory lock `42`, migrations, `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY`, and control-plane probes that require a session-scoped connection. |
| Process-isolated background indexing workers | Separate worker processes (`gbrain jobs` / sync workers) | Ingests pages, rebuilds projections, and runs embeddings without sharing event-loop or pool starvation with foreground search servers. |

### How the pooled-Postgres reliability layers work together

1. **Per-request search-outcome telemetry** — `search`, `query`, and `recall`
   record privacy-safe numeric counters in reserved `(date, 'search_outcome', <key>)`
   rows of `search_telemetry` (zero new DDL, zero stored query text or slugs)
   and expose them via `gbrain search stats`, MCP `search_stats`, and
   `_meta.retrieval.outcome`.
2. **Graceful timeout fallbacks** — when PostgreSQL cancels a slow search
   statement (`SQLSTATE 57014`), keyword searches return honest degraded
   responses instead of hard errors, hybrid search falls back to lexical/title
   results when the vector arm times out empty, and operator-bearing `recall`
   preserves saved facts alongside a degraded marker.
3. **Streaming broad vector index walk** — broad vector searches stream HNSW
   candidates (`WITH ann AS NOT MATERIALIZED`) and probe `content_chunks` and
   `pages` by primary key instead of materializing wide candidate sets before
   visibility filtering, eliminating avoidable 2-second speculative timeouts.
4. **Lock-safe DDL replay and warm fast-path skip** — inside advisory lock
   `42`, `initSchema({ ifNeeded: true })` skips full DDL replay when
   `config.version` is at head and `schema.replay_fingerprint` matches the
   running binary. Guarded `DROP TRIGGER` / `ENABLE ROW LEVEL SECURITY`
   statements, consistent `sources`-before-`pages` lock ordering, bounded
   `lock_timeout`, direct-lane `CONCURRENTLY` index builds, and bounded
   autocommit read-only `40P01` retries prevent reader-vs-DDL deadlocks.
5. **Skinny keyword projection (`chunk_fts`)** — migration `v354` adds a
   Postgres-only skinny `chunk_fts` projection table with one composite partial
   GIN index (`idx_chunk_fts_l8b`) and an online lock-free backfill and
   two-pass reconciler (`gbrain repair chunk-fts --dry-run` / `--apply`),
   keeping keyword scans off wide `content_chunks` TOAST rows. Operators can
   bypass projection routing in under a millisecond with
   `gbrain config set search.use_chunk_fts off` (and restore with `on`).

## 2. Expected release contents vs. actual installed version

Knowing that a release **should** contain a fix (expected release contents from
release notes or git history) is **never** proof that a deployment is running
that fix or that the fix held under live traffic.

Before starting any post-upgrade observation window, confirm **both** actual
installed state and a clean telemetry baseline:

1. **Verify the running binary on every process** (HTTP/stdio `gbrain serve`,
   autopilot, cron runners, and background job workers):
   ```bash
   gbrain --version
   gbrain doctor --json
   ```
   Check `runtime_build_skew` in `gbrain doctor`. Restart any long-lived
   process that is still running an older build before counting observation
   days.
2. **Confirm schema replay and keyword projection state** on the database:
   ```sql
   SELECT key, value
   FROM config
   WHERE key IN ('version', 'schema.replay_fingerprint', 'search.chunk_fts_state', 'search.use_chunk_fts');
   ```
   ```bash
   gbrain repair chunk-fts --dry-run --json
   gbrain doctor --only keyword_plan --json
   ```
   Confirm `state = ready`, `indexValid = true`, and `sampledDrift.total = 0`
   before counting post-upgrade keyword-cancellation observation days. If the
   projection is still `pending` or `building`, run
   `gbrain repair chunk-fts --apply` (or let scheduled maintenance finish)
   before starting the measurement window.
3. **Bracket the observation start timestamp** in UTC. Exclude telemetry rows
   and Postgres server log lines from before the last process restarted onto
   the upgraded build so pre-upgrade failures never mix with post-upgrade
   measurements.

## 3. Existing operational signals

Use the existing `search_telemetry` table, `gbrain search stats` CLI command,
MCP `search_stats` tool, and PostgreSQL server logs — no extra extensions or
custom tables are required.

### Five independent search-outcome buckets

Every `search`, `query`, and `recall` request lands in exactly one of five
mutually exclusive buckets:

| Bucket | Meaning | Operational interpretation |
|---|---|---|
| `normal` | Non-empty results with zero runtime degradation and zero internal timeout recovery. | Healthy steady-state retrieval. |
| `recovered` | Non-empty full-quality results returned after an internal timeout recovery (for example, a 2-second speculative `indexWalkSql` `57014` falling through to a clean pooled vector scan). | Callers saw full results, **not** timeout prevention — track alongside `speculative_index_walk_timeouts` so masked cancellations stay visible. |
| `partial_degraded` | Completed with at least one degraded, timed-out, or underfilled arm, **including** 0-result timeout degradations. | Honest partial answer; never conflated with `empty_legitimate`. |
| `empty_legitimate` | Zero matching results with zero runtime degradation and zero hard errors. | True corpus miss, not a hidden timeout. |
| `failed` | Unhandled runtime or database error (such as an uncaught `57014` or `40P01`). | Must be `0` before considering retirement of search-timeout workarounds. |

Also inspect:

- **`speculative_index_walk_timeouts`** and
  **`speculative_scope_scan_timeouts`**: counts of 2-second speculative
  statement cancellations inside the vector arm. Keeping these counters visible
  separates genuine timeout elimination from internal fallback masking.
- **`by_query_family`**: breaks volume and outcome counts across
  `broad_unfiltered`, `broad_source_scoped`, `narrowed_filtered`,
  `keyword_only`, and `recall` so you can check whether the post-upgrade query
  mix is comparable to your baseline.
- **`hard_errors_by_code`**: sanitized 5-character SQLSTATE / error-class
  rollup for any `failed` requests.
- **`keyword_paths`** and **`keyword_outcomes`**: Postgres keyword execution
  paths (`chunk_fts` vs `legacy`) grouped by normalized closed-enum routing
  reason, and terminal outcomes (`ok`, `timeout`, `skipped_after_timeout`,
  `error`) grouped by executed path (omitted on non-Postgres engines).
- **`outcome_causes`**: joint per-request attribution for `recovered`,
  `partial_degraded`, and `failed` searches grouped by
  `(outcome, contributor, kw_path, vector_fb, error_class)` sorted by count
  descending (strictly closed enums, zero raw query text).

Inspect via existing surfaces:

```bash
# CLI (human-readable or machine-readable JSON)
gbrain search stats --days 7
gbrain search stats --days 7 --json
```

From MCP, call `search_stats` with `{ "days": 7 }` (inspect the `outcomes`
object). Individual search responses also expose `_meta.retrieval.outcome`.

### PostgreSQL server logs (`postgres_logs`)

With `log_min_error_statement = error`, correlate server-side cancellations
and deadlocks directly from PostgreSQL stderr logs:

- **Search statement timeouts (`SQLSTATE 57014`, `canceling statement due to statement timeout`):**
  classify each logged `STATEMENT:` by SQL fingerprint:
  - Targeted vector + keyword statements: `WITH ann AS` (streaming or
    materialized), `WITH scope_scan AS`, `WITH hnsw_candidates AS`, and
    `WITH ranked_chunks AS`.
  - Other search statements: remaining read/count search queries cancelled by
    `statement_timeout`.
- **DDL / reader deadlocks (`SQLSTATE 40P01`, `deadlock detected`):**
  check both server logs (specifically whether `DETAIL:` or `STATEMENT:`
  references `pages` or `sources`) and the cumulative database counter:
  ```sql
  SELECT datname, deadlocks
  FROM pg_stat_database
  WHERE datname = current_database();
  ```

## 4. Dual-denominator normalization per 1,000 comparable searches

Never evaluate search-cancellation improvements using raw daily counts alone.
Absolute daily counts are illustrative only unless total search volume and
query-family mix remain comparable across the baseline and post-upgrade
windows.

Normalize **both** search cancellation metrics strictly **per 1,000 comparable
searches**:

```text
targeted_per_1k = (targeted_vector_and_keyword_57014 / comparable_searches) * 1000
all_per_1k      = (all_search_57014                  / comparable_searches) * 1000
```

Where:

- `comparable_searches` is the post-upgrade request count from
  `search_stats.outcomes.total_requests` (filtered to the same post-upgrade
  window and checked against `by_query_family` for comparable query mix).
- `targeted_vector_and_keyword_57014` counts PostgreSQL `57014` cancellations
  matching the targeted vector and keyword SQL fingerprints above.
- `all_search_57014` counts **all** search-related PostgreSQL `57014`
  cancellations in the same window so improvements in one SQL path cannot hide
  regressions shifted onto another query shape.

A healthy post-upgrade target requires a strong relative reduction (for
example, **`>= 90%` reduction on both `targeted_per_1k` and `all_per_1k`**
against your pre-upgrade baseline) together with `failed = 0` and low
`speculative_index_walk_timeouts`. Passing only one of the two denominators is
insufficient.

## 5. Per-workaround independent evidence gates

Deployment workarounds address distinct failure classes and must be retired
independently, one at a time, only when **that workaround's own evidence gate**
is satisfied.

| Workaround class (examples) | Independent evidence gate | Notes |
|---|---|---|
| **Search-cancellation workarounds** (e.g., temporary `search.keyword_statement_timeout_ms` overrides, temporary `search.vector_legacy_guard`, `search.use_chunk_fts = off`, or custom query-timeout wrappers) | 1. Actual installed version verified across all serving processes.<br>2. At least **7 days** of post-upgrade comparable telemetry.<br>3. **Both** `targeted_per_1k` and `all_per_1k` meet the relative reduction target (e.g. `>= 90%`) per 1,000 comparable searches.<br>4. `outcomes.by_outcome.failed = 0` and `speculative_index_walk_timeouts` within operator bounds. | Check `by_query_family` before comparing rates. Retire one setting at a time and re-check `gbrain search stats`. |
| **DDL deadlock workarounds** (e.g., serialized startup wrappers, disabled concurrent process starts, or manual deploy locks around `40P01` on `pages` / `sources`) | 1. Actual installed version verified across all processes (including job workers and deploy scripts).<br>2. At least **2 consecutive releases** observed.<br>3. At least **14 days** of post-upgrade observation.<br>4. **Zero** `SQLSTATE 40P01` deadlocks involving `pages` or `sources` in Postgres logs and zero unexplained `pg_stat_database.deadlocks` increases. | **Strictly independent:** a passing 7-day search-cancellation passive check **never** satisfies or shortcuts the 2-consecutive-releases + 14-day zero-`40P01` DDL deadlock requirement. |

### Safe retirement checklist (manual operator flow)

1. Confirm the expected release contents and verify the **actual installed
   version** on every running process (Section 2).
2. Collect the post-upgrade window's `gbrain search stats --days N --json`
   snapshot and PostgreSQL server log `57014` / `40P01` counts.
3. Verify the specific workaround's independent gate in the table above. Do not
   bundle unrelated workarounds into one change.
4. Record the exact rollback command (for example, restoring the prior config
   key or wrapper flag) before making the change.
5. Apply the single retirement change explicitly, restart affected processes if
   the setting is read at connect time, and watch `gbrain search stats` and
   Postgres logs for regressions.

## 6. Parameterized PG16 + PgBouncer regression profile

Before promoting a release or testing pool sizing changes, run the synthetic
multi-process PG16 + PgBouncer transaction-pooler regression profile locally.
It uses 100% synthetic data, zero network calls, and tears down all ephemeral
Docker containers and networks on exit.

```bash
# Run the full parameterized profile in isolated Docker PG16 + PgBouncer
bun scripts/bench/pooled-pg-topology-regression.ts \
  --manage-docker \
  --pages 300 \
  --queries 80 \
  --search-concurrency 6 \
  --tx-pool-max 10 \
  --direct-pool-max 3 \
  --job-workers 2 \
  --schema-cold-starts 24

# Run the E2E regression test suite against isolated Docker PG16 + PgBouncer
bun scripts/bench/pooled-pg-topology-regression.ts --manage-docker --run-e2e
```

Or point the E2E suite directly at an existing test PgBouncer + Postgres pair:

```bash
GBRAIN_PGBOUNCER_URL='postgresql://postgres:postgres@127.0.0.1:6543/gbrain_test?prepare=false' \
GBRAIN_PGBOUNCER_DIRECT_URL='postgresql://postgres:postgres@127.0.0.1:5434/gbrain_test' \
GBRAIN_CI_REQUIRE_PGBOUNCER=1 \
bun test --timeout=180000 test/e2e/pooled-pg-topology-regression.test.ts
```

Confirm zero leftover containers afterwards with `docker ps -a`.

## Related docs

- [Pluggable engine architecture](../ENGINES.md)
- [Troubleshooting search timeouts](troubleshooting.md#keyword-search-times-out-on-a-large-postgres-brain)
- [PostgreSQL cancellation ownership](../architecture/postgres-cancellation.md)
- [Pooler misroute audit](pooler-misroute-audit.md)
