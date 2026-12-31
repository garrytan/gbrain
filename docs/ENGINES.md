# Pluggable Engine Architecture

Every GBrain operation goes through `BrainEngine`. Swap the storage engine and keep the CLI, MCP server, skills, and search pipeline unchanged.

## Choosing an engine

Two production engines ship today, plus a third experimental engine that stays off by default:

- **`PGLiteEngine` (`kind: 'pglite'`)** — embedded Postgres via WASM (`@electric-sql/pglite`), the zero-config keyless default. No server, no Docker, no account.
- **`PostgresEngine` (`kind: 'postgres'`)** — Supabase or self-hosted Postgres + `pgvector`, for large brains (10K+ pages or >200K chunks) and multi-user concurrency.

| Need | Recommended engine |
|---|---|
| Getting started, zero config, keyless | `PGLiteEngine` (default) |
| Local single-user brain (< 200K chunks) | `PGLiteEngine` |
| Large brain (10K+ pages, > 200K chunks) | `PostgresEngine` + Supabase or self-hosted |
| Multi-user / team access, RLS, concurrent writes | `PostgresEngine` |

Move between v1 production engines with `gbrain migrate --to postgres` ([walkthrough](guides/move-to-postgres.md)) or `gbrain migrate --to pglite` (history-free brains only).

### GBrain v2 direction and transitional status

PGLite (local default) and PostgreSQL + `pgvector` remain GBrain v1's live, supported production engines today with zero behavior or default changes. Looking ahead, **GBrain v2 targets one native Rust engine everywhere** (`local`, `server`, and `hosted` — one local executable and owner-controlled directory for local users) with a single transactional authority and strictly disposable, rebuildable indexes, retiring **both** PostgreSQL and PGLite once independent evidence bars are satisfied.

During the transition, PostgreSQL and PGLite stay supported strictly for **comparison, migration, and rollback** with explicit exit conditions — permanent multi-engine parity is not the destination. **Zero (`0`) components are authorized for deletion today.** Every migration review must explicitly answer **"What existing complexity does this allow us to permanently delete?"**, counting complexity removed only when operational burden is demonstrably eliminated without being recreated elsewhere (`0` deletion credit for database responsibilities transferred into Rust: WAL/crash recovery, transactional locking/concurrency, backup/restore `fsync` hygiene, and hosted replication/HA — hosted replication and HA remain open prerequisites before retiring PostgreSQL). See the [Rust Engine Roadmap](architecture/rust-roadmap.md#reconciled-transitional-retirement-inventory) for the full reconciled transitional retirement inventory and the seven independent evidence bars required before retirement.

## Capability matrix

| Capability | `PGLiteEngine` (default) | `PostgresEngine` |
|---|---|---|
| Setup | `gbrain init --pglite` (keyless) | Connection URL (Supabase / Docker / local) |
| Full-text & fuzzy search | `tsvector` + `ts_rank`, `pg_trgm` | Same SQL |
| Vector search | `pgvector` HNSW (up to ~250K chunks) | `pgvector` HNSW (no WASM ceiling) |
| Graph traversal | Recursive CTE (BFS) | Same SQL |
| Concurrency | Single process (kernel lock) | Pooled multi-process + RLS |
| Largest page | 128 MiB (segmented) | 256 MiB (segmented) |

## The interface

**The single source of truth is `export interface BrainEngine` in `src/core/engine.ts`.** Read the interface directly rather than any prose copy; `test/e2e/engine-parity.test.ts` and `test/pglite-engine.test.ts` verify parity across engines.

- **Lifecycle + identity** — `connect` / `disconnect` / `reconnect`, `initSchema`, `transaction`, `withReservedConnection`, and the `kind` discriminator (`'pglite' | 'postgres'`) for the rare engine-specific branch.
- **Core domains** — pages CRUD (slug-based API, never database IDs), keyword/vector/takes search, chunks & embeddings, typed graph links & traversals, tags/timeline/versions, takes/facts/eval/salience, stats/health/config/migrations.
- **Shared SQL layer** — both SQL engines delegate migrated domains to `src/core/engine-sql/<domain>.ts` ([storage domains and engine-sql](reference/engines-internals.md#storage-domains-and-engine-sql)).

## PGLiteEngine

Embedded Postgres compiled to WASM (`@electric-sql/pglite`), stored at `~/.gbrain/brain.pglite` (configurable). Speaks the same Postgres SQL dialect as `PostgresEngine`, supports `pgvector` HNSW, `tsvector`, and `pg_trgm`, and falls back to keyword-only search when no embedding key is configured.

### PGLite vector index ceiling

PGLite caps WASM memory at 2 GiB, and `pgvector` builds its HNSW graph inside `maintenance_work_mem` (~4.7 KB per 1,024-dim chunk; ~1.16 GiB at 250K chunks). gbrain launches PGLite with `max_parallel_maintenance_workers=0` and `max_wal_size=8GB`, and sizes `maintenance_work_mem` automatically during `gbrain migrate embeddings` and `gbrain reindex --vectors` (`withHnswBuildMemory` in `src/core/vector-index.ts`).

- **Build ceiling:** graphs past the 1.5 GiB budget (~300K chunks at 1,024 dims) refuse with `pglite_vector_index_too_large`; vector search keeps working via exact scan, and the fix is `gbrain migrate --to postgres --plan --json`.
- **Early warning:** `gbrain doctor` (`pglite_scale`) warns at 65% of the build budget (~200K chunks, roughly 30K ordinary note pages) so you can migrate before hitting the wall.
- **Database-only state:** the belief ledger (`belief_events`) lives only in the database, not Markdown. Back up the database file itself; after restoring a backup, replay subsequent purges (`gbrain doctor --only belief_ledger_coverage`).
- **Graduation:** `gbrain migrate --to postgres` prints a read-only plan (exit 3) without `--yes`, then `--yes --expect <plan_hash>` drains pending writes, copies every table verbatim with primary keys, verifies counts/digests, runs `gbrain doctor`, and flips routing ([walkthrough](guides/move-to-postgres.md)). The old data dir stays as `<path>.graduated-<run_id>`.

<a id="engine-migration-refused"></a>**Engine migration refused (`writer_coordinator_required`).** The legacy copier (used for `--to pglite`, history-free Windows brains, or when `migrate.graduation` is `false`) refuses brains with durable write history, withdrawals, page versions (`reason: page_history`), or a belief ledger, and any database role that may not see every row; verify any branch with `gbrain doctor --no-migrate --json`:

| Refusing side | `fix.next` | Next step |
|---|---|---|
| PGLite with history + graduation off | `ask_user` (`egress`) | Re-enable graduation (`gbrain config unset migrate.graduation`) and preview `gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --plan --json`, or stay on PGLite and share via `gbrain mcp expose`. |
| Postgres moving to PGLite | `report` | Stay on Postgres; moving down would drop write history. |
| Target already holds persistence history | `tell_user_to_run` | Rerun against an empty target database (`--path` for PGLite). |
| Source or target role is subject to row-level security (`reason: row_security`) | `report` | Nothing was copied. Connect as the role that owns every table (without `FORCE ROW LEVEL SECURITY`) or one with `BYPASSRLS`, then rerun. |

On Windows, a PGLite brain with history returns `graduation_unsupported_platform`; keep it on PGLite and share with `gbrain mcp expose`.

<a id="graduation-writer-held"></a>**Graduation refused: brain is held (`graduation_source_writer_held`).** Graduation needs the PGLite kernel lock. A live stdio `gbrain serve` hands off automatically and autopilot pauses; if another holder (HTTP serve, daemon, CLI) stays attached past 30 s, graduation refuses and names its PID and transport (`fix.next: tell_user_to_run`). Stop that process, rerun `gbrain migrate`, and verify with `gbrain migrate --status --json`.

### Troubleshooting: startup abort (`RuntimeError: Aborted()`)

**Cause:** torn WAL/checkpoint state in `brain.pglite` after an unclean shutdown (for example an OS reboot mid-write), not a macOS/WASM incompatibility.

**Recovery ladder:**

1. **Auto-repair (default):** `PGLiteEngine.connect()` copies the whole brain folder to `<dataDir>.wal-repair-backup-<ts>/` (last 3 kept; on macOS and other file systems that clone, a copy takes almost no space), resets the WAL in place, and retries once. Then it rebuilds every index but the vector ones from the rows, moves the id counters past the stored ids, and reads every row once: what can't be read is named and stays as it is. Without room for the copy it changes nothing and says so. If the command is cut short, the next one goes on from there. Afterwards run `gbrain reindex --vectors` and `gbrain doctor`. Kill switch: `GBRAIN_PGLITE_WAL_REPAIR=off`; cooldown: `GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS` (default 3600).
2. **Manual repair:** `gbrain pglite-repair --dry-run` (read-only), then `gbrain pglite-repair --yes` (refuses if another gbrain process holds the brain). The next command that opens the brain rebuilds the indexes. To undo it, stop gbrain, move the brain folder aside and move the backup folder to its place.
3. **Restore a backup** if you have an archive from `gbrain backup create`: `gbrain backup restore <archive> --into <new folder>`.
4. **Start over (catalog corruption / 58P01 without a backup):** `gbrain reinit-pglite` moves the brain to `brain.pglite.bak`, never deletes it, and creates an empty one. It imports nothing: it lists the note folders it could still find, says what may come back when you add them (pages you purged, files your old rules kept out), prints the next commands and a way back, and exits 1. A brain that can still be read is left alone; use `gbrain migrate embeddings` to change its model or width.
5. **Switch to Postgres:** `gbrain init --supabase` or self-hosted Postgres (below). `gbrain doctor` (`pglite_data_dir`) flags recurring repairs so you know when to switch.

<a id="native-lock-addon-refused"></a>
### When the operating system refuses the writer-lock addon

PGLite keeps to one writer with a small native addon (`native/locks/prebuilds/`). Windows 11 with Smart App Control or another Application Control policy may refuse to load it (`ERR_DLOPEN_FAILED`). Reinstalling the same version brings the same file, which is refused again. What helps: run GBrain in WSL2, or allow the file in your policy. A Postgres brain opens without this lock, but `gbrain export`, `gbrain git commit-push` and shared skills still use it.

<a id="pglite-live-serve"></a>
### PGLite while `gbrain serve` runs (`pglite_busy` reason `live_serve`)

Only one process opens a PGLite brain at a time. While `gbrain serve` (stdio or `--http`) runs, everyday CLI reads (`find`, `list`, `search`, `query`, `get`, `tags`, `links`, `backlinks`, `timeline`, `history`, `graph`, `whois`, `entity`, `search-exact`, `waiting`) and `put`/`remember` forward through the live server and print the notices they print without one. Admin commands (`access`, `sources`, `auth`) and other exclusive commands refuse with `pglite_busy` (`reason: live_serve`) naming the server's PID: stop the server, run the command, and restart it (never delete the lock of a running server). For multi-person `serve --http` brains, migrate to Postgres ([guide](guides/move-to-postgres.md)) so admin commands run alongside the server.

- **A provider key set on only one side.** Only `search` and `query` can call a provider, so only they are refused (`pglite_busy`, `detail: read_env_differs=<names>`); the message names the variable and the way to run the read (`env -u <NAME> gbrain …`, or the same tool over MCP). Never stop the server for it. A program that wants the server's own provider settings, as a connected MCP client gets them, sets `GBRAIN_CALL_SERVE_PROVIDERS=1` for `gbrain call`. `search --match keyword` and every other read above run. A read-affecting `GBRAIN_*` setting that differs refuses each of them except `get` the same way.
- **Many commands at once.** The server runs 8 at a time; the rest wait for a turn inside their own timeout. One that never gets a turn ends with `queue_capacity` and `not_admitted: true`: nothing was written, so run it again with the same `request_id`. A retry of an id that was sent before carries no `not_admitted`, because its earlier attempt may have been saved; the same `request_id` returns that save instead of writing twice. When more than about 70 commands start in the same instant, some can still be cut off as "Submission state is unknown"; retry those the same way.
- **One long call.** Between two statements of a long call (`run_doctor`) the server answers other clients and `/health`. A single long statement still blocks them until it ends; Postgres has no such limit.

A server that is shutting down (its agent session ended, or it got a signal) writes a closing hint next to its lock, and a PGLite open waits up to 6 s for it to exit instead of refusing at once; a server that is not closing still refuses immediately. `gbrain transcripts archive run` also retries `live_serve` for up to 15 s (`GBRAIN_SERVE_TEARDOWN_WAIT_MS`, at most 60000; `0`, `--no-retry-connect` or `GBRAIN_NO_RETRY_CONNECT=1` turns the wait off), so archiving right after a session waits for that session's server to finish closing.

<a id="legacy-pglite-lock"></a>
### One PGLite brain in a container and on its host (`pglite_busy`)

The kernel lock is a file beside the data directory. A container that mounts only the data directory has its own copy of that file, and the lock does not reach virtual machines or other computers on a shared folder. Each open therefore also checks the owner's record inside the data directory. If that owner reported within the last 90 seconds and gbrain cannot prove it has stopped, the open is refused with `pglite_busy`. Close the other session and retry. After a crash or power loss the brain opens again at most 90 seconds after the last report. Report times come from the file system that holds the brain, so clocks that differ do not matter. A computer that slept with the brain open for longer than that defeats this check. Use Postgres when several machines or containers need the brain at the same time.

### Legacy PGLite lock (`pglite_busy` reason `legacy_owner_unverified`)

Current gbrain uses the sibling kernel lock `<data-dir>.gbrain-owner.lock`. An old `<data-dir>/.gbrain-lock/` folder is cleaned up automatically only when the recorded PID is proven dead in this namespace since boot; otherwise open refuses with `pglite_busy` (`reason: legacy_owner_unverified`, exit 3):

1. **Preview:** `gbrain pglite-repair --legacy-lock --dry-run --json [--path <dir>]` inspects recorded PID, open handles, and filesystem locality, printing `plan_hash` and the apply command.
2. **Apply (after user agrees):** `gbrain pglite-repair --legacy-lock --path <dir> --yes --expect <plan_hash>` re-verifies under the kernel lock (refusing live holders or network/unverified filesystems), moves the legacy folder aside with `receipt.json` and a restore command, and restores normal opens.

## PostgresEngine

Uses `postgres` (porsager/postgres) and `pgvector` for `tsvector` + GIN, HNSW vector search, `pg_trgm` fuzzy slugs, recursive CTE graph traversal, JSONB GIN, and connection pooling (Supabase Supavisor port 6543 or self-hosted PgBouncer). Managed hosting: Supabase Pro ($25/mo, pgvector built in). For multi-process transaction-pooler operations, search-outcome telemetry, and workaround retirement gates, see [Pooled Postgres Operations](guides/pooled-postgres-operations.md).

### Local Postgres

**Homebrew (macOS):**

```bash
brew install postgresql@17 && brew services start postgresql@17
createdb gbrain
cd /tmp && git clone --branch v0.8.0 https://github.com/pgvector/pgvector.git && cd pgvector && make && make install
psql gbrain -c "CREATE EXTENSION IF NOT EXISTS vector;"
gbrain init --url postgresql://localhost:5432/gbrain && gbrain doctor
```

To repoint an existing brain without re-initializing, run `gbrain config set database_url <conn>` (works even while the current DB is unreachable). If you also set `GBRAIN_DIRECT_DATABASE_URL` (in your shell, `~/.gbrain/env`, or `~/.gbrain/.env`), update or remove it at the same time and restart `gbrain serve` / `gbrain autopilot` — otherwise DDL and the persistence consumer refuse with `direct_database_mismatch` rather than splitting writes across two databases. For moving a Postgres brain to another server, see [Moving between Postgres servers](guides/move-to-postgres.md#moving-between-postgres-servers).

**Harness auto-selection:** `gbrain init --prefer-postgres` tries an env URL, Supabase Management API, a local server (`PG*` env or `--local-postgres`; `--allow-create-db` to create `gbrain`), or with `--allow-docker` gbrain's loopback container `gbrain-postgres` (`pgvector/pgvector:pg16`, port 5434, volume `gbrain-pgdata`) before falling back to PGLite. It refuses over an already-configured brain (use `gbrain db-repair` during outages).

### TLS and authentication for Postgres connections

Every Postgres TLS connection defaults to **TLS 1.3 minimum** (`minVersion: 'TLSv1.3'`), negotiates **`SCRAM-SHA-256-PLUS`** TLS channel binding (`tls-server-end-point`) when offered, and **refuses legacy MD5 password authentication** (`AuthenticationMD5Password`) by default (`src/core/pg-tls.ts`, `vendor/postgres`). Explicit URL and libpq environment settings (`PGSSLMODE`, `PGSSLROOTCERT`, `PGSSLMINPROTOCOLVERSION`, `PGCHANNELBINDING`) are honored and stripped from Postgres startup parameters.

| URL / host setting | Behavior |
|---|---|
| No `sslmode`, local host (`localhost`, `127.0.0.0/8`, `::1`, Unix socket) | Plaintext (driver default) |
| No `sslmode`, Supabase (`*.pooler.supabase.com`, `*.pooler.supabase.co`, `db.*.supabase.co`) | `sslmode=verify-full` + TLS 1.3 using system CAs (`NODE_EXTRA_CA_CERTS` included) plus the bundled Supabase Root 2021 CA |
| No `sslmode`, Neon (`*.neon.tech`) | `sslmode=verify-full` + TLS 1.3 using system CAs |
| No `sslmode`, other remote/RDS/Render-internal/Docker host | `sslmode=require` + TLS 1.3 (encrypted; supply `sslmode=verify-full&sslrootcert=/path/to/ca.pem` to verify private CAs such as AWS RDS) |
| `?sslmode=verify-full&sslrootcert=<path\|system>` | Encrypted + CA and hostname/IP verification |
| `?sslmode=verify-ca&sslrootcert=<path>` | Encrypted + CA verification (skips hostname match) |
| `?ssl_min_protocol_version=TLSv1.2` (or `PGSSLMINPROTOCOLVERSION=TLSv1.2`) | Explicit opt-out for TLS 1.2-only endpoints (such as older RDS Postgres <= 15) |
| `?allow_md5_auth=true` (or `GBRAIN_PG_ALLOW_MD5_AUTH=1`) | Explicit opt-in for legacy servers that still request MD5 password authentication |
| `?channel_binding=prefer\|require\|disable` (or `PGCHANNELBINDING`) | Defaults to `prefer` (`SCRAM-SHA-256-PLUS` when offered, `y,,` downgrade detection on TLS otherwise); `require` rejects unbound auth |
| `?sslmode=disable` | Plaintext opt-out on a trusted network |

Coded refusals never silently downgrade: [`postgres_tls_required`](guides/error-codes.md#postgres_tls_required), [`postgres_tls_cert_untrusted`](guides/error-codes.md#postgres_tls_cert_untrusted), [`postgres_tls13_unsupported`](guides/error-codes.md#postgres_tls13_unsupported), [`postgres_md5_auth_refused`](guides/error-codes.md#postgres_md5_auth_refused), and [`postgres_channel_binding_required`](guides/error-codes.md#postgres_channel_binding_required). Check active posture with `gbrain doctor --only postgres_tls`.

### Vector index sizing

At 1,024 dimensions, the chunk HNSW index uses ~7.6 GiB per million chunks (`m=16`, `ef_construction=64`). Before large deferred builds (`gbrain migrate embeddings`, `gbrain reindex --vectors`), set `maintenance_work_mem` to the index size + ~10% and `max_parallel_maintenance_workers` to ~half your cores so `CREATE INDEX CONCURRENTLY` stays in memory.

### Vector index prewarm

<a id="vector-index-prewarm"></a>

After a Postgres restart or cache eviction, cold HNSW walks can add 1.2–2.7 s per unseen query. `gbrain embeddings prewarm` loads every HNSW index into `shared_buffers` via `pg_prewarm` (opt-in, brain host only; requires total index size <= half of `shared_buffers`; when they are larger and the [fast search index](#vector-bits-index) exists, it loads only that one):

| Command | Does |
|---|---|
| `gbrain embeddings prewarm --dry-run --json` | Reports index sizes, `shared_buffers`, budget, and fit (read-only) |
| `gbrain embeddings prewarm` | Loads indexes when they fit and `pg_prewarm` is installed |
| `gbrain config set serve.vector_prewarm true` | Prewarms in the background at each `gbrain serve` start |

Refusals: `vector_prewarm_wont_fit` (raise `shared_buffers` to >= 2x index size), `vector_prewarm_extension_missing` (`CREATE EXTENSION IF NOT EXISTS pg_prewarm;`), and `vector_prewarm_unsupported_engine` (PGLite).

### Fast search index for large brains

<a id="vector-bits-index"></a>

A vector search reads the index blocks near its question. The full index holds whole vectors, about 7 KB per passage at 1,024 dimensions. Once it is larger than Postgres' memory, a new question reads thousands of blocks from disk, and one limited by `--since`, `--type` or a small source many more, because it passes every passage the limit drops. On such a brain GBrain builds a second, small index, `idx_chunks_embedding_bits`: one bit per number of each vector, about a twentieth of the full index, so it stays in memory. A search takes the nearest passages from it, four for each one it needs, or six when it is limited by date or type or to sources with less than half of the brain, and scores those with the whole vectors, so scores and order stay the canonical ones. Every access rule is tested in the same statement as before. Over about two million public web passages, with nothing else in memory, a search over the whole brain that took 2.1 s on the full index takes 0.6 s this way and finds the same share of the true nearest 50 passages.

- **When:** by itself, on Postgres with pgvector 0.8 or newer, up to 2,000 dimensions, from 375,000 passages, when the full index is larger than half of `shared_buffers`. Below that size a search with a date or type limit needs no index first, so only a build you start yourself makes one, and it serves searches without such a limit. Smaller brains and PGLite change nothing.
- **How:** `CREATE INDEX CONCURRENTLY` in one process, started by autopilot, `gbrain maintain --unattended` or `gbrain maintain --safe`. Searches and saves go on. About 400 MB and 5 to 10 minutes per million passages at 1,024 dimensions. It needs 2.5 times its size in free disk; where free disk can't be read (managed databases) it goes ahead if that is at most a tenth of the database's size.
- **Until it is complete,** and whenever it is missing, broken or turned off, searches use the full index. A build that ended early is dropped and built again, three times at most. Postgres finishes a build whose GBrain process ended.
- **`gbrain doctor`** says under `vector_plan` whether it is ready and how often searches walked it, whether it is being built, or why not.

| Command | Does |
|---|---|
| `gbrain embeddings bits status [--json]` | Says whether it is ready, how far a build is, its size, and how many index walks used it and when (read-only) |
| `gbrain embeddings bits build [--dry-run]` | Builds it now, on a brain of any size, waits, and turns its use back on if it was off; `--dry-run` gives size and time only |
| `gbrain config set search.vector_bits_index false` | Stops its use within a minute and its build at once; `true` or unset turns it back on |
| `gbrain embeddings bits drop` | Turns it off, waits until no search uses it, and removes it |

A build needs a direct Postgres connection; behind a transaction pooler set `GBRAIN_DIRECT_DATABASE_URL`.

### Halfvec expression index (resource-gated default on for Postgres)

<a id="vector-halfvec-index"></a>

On resource-eligible Postgres brains running pgvector `0.7.0+` (1..4,000 dimensions), GBrain enables the compact expression HNSW index `idx_chunks_embedding_halfvec` over `((embedding)::halfvec(D)) halfvec_cosine_ops` **by default** while keeping `content_chunks.embedding` stored in canonical `fp32` (`vector(D)`). Eligibility derives directly from measured valid `fp32` HNSW index size vs Postgres `shared_buffers` (zero arbitrary row-count cutoffs): the `50%` of `shared_buffers` threshold is a **build-eligibility heuristic** based on Postgres `shared_buffers`, **not** total OS page cache or a continuously adapting controller. Small warm brains whose `fp32` HNSW fits within `50%` of `shared_buffers` stay `fp32`-only; brains whose `fp32` HNSW exceeds that heuristic—and all `2,001..4,000`-dim brains where `halfvec` is the only ANN index—auto-enable `idx_chunks_embedding_halfvec`, reducing HNSW index footprint by ~3x at 1,024 dimensions without re-embedding or altering the column type. Selection stays sticky once built to avoid build/drop oscillation, while explicit opt-out (`search.vector_halfvec_index = false` or `GBRAIN_VECTOR_HALFVEC_INDEX=0`) switches back immediately (restart long-running `gbrain serve` / autopilot processes after changing config). Search serves Stage-1 `halfvec` cosine scores (approximate to `~1e-3` vs exact `fp32`); `exactSql` and `scopeScanSql` stay on canonical `fp32`. Populated upgrades never run blocking `CREATE INDEX` during `initSchema` and never auto-drop an existing `idx_chunks_embedding`—migration `v359` marks `search.vector_halfvec_state = 'pending'`, and `gbrain upgrade`, `gbrain maintain --safe`, or `gbrain maintain --unattended` serializes `CREATE INDEX CONCURRENTLY` on a session/direct connection under `pg_try_advisory_lock(289839)` (short-budgeted `gbrain serve` idle ticks and transaction-mode poolers without a session-capable DDL route skip cleanly; `gbrain maintain --safe` records disk/DSM deferrals as `skipped` rather than failing) with fail-closed disk and `/dev/shm` DSM headroom guards, bounded 3-attempt retry of interrupted `INVALID` builds (swept with `DROP INDEX CONCURRENTLY`), and automatic query cutover once valid. PGLite, Rust, pgvector `< 0.7.0`, unsupported widths, or explicit opt-out stay on canonical `fp32` search automatically:

| Command | Does |
|---|---|
| `gbrain embeddings halfvec status --json` | Reports pgvector version, column width, measured cache threshold (`50%` of `shared_buffers`), eligibility, upgrade state, fp32 and halfvec index state/sizes, and estimated peak temporary disk (read-only) |
| `gbrain embeddings halfvec build [--dry-run] [--drop-fp32-index] [--force] [--available-disk-mb <N>] [--disk-limit-mb <N>] [--shm-mb <N>]` | Runs fail-closed disk and `/dev/shm` DSM guards and builds `idx_chunks_embedding_halfvec` `CONCURRENTLY` on a session/direct connection under `pg_try_advisory_lock(289839)` (behind a transaction-mode pooler, the host brain can use `GBRAIN_DIRECT_DATABASE_URL`; a mounted brain needs a session-capable `database_url` or a direct route derived from its own Supabase URL; `--drop-fp32-index` refuses if opted out via env or file config, re-enables a DB-only opt-out, and drops `idx_chunks_embedding` only after the halfvec index is verified valid; `--force` overrides active-build / restricted-`pg_stat_activity` checks once verified; schema replays preserve compact-only even if transiently `INVALID`) |
| `gbrain config set search.vector_halfvec_index false` | Opts out to canonical `fp32` search (accepts `true` or `false`; unset = resource-gated default on; env override `GBRAIN_VECTOR_HALFVEC_INDEX=0`, file-plane `false` also stops background builders; set `true` / `1` to opt in unconditionally below the `50%` `shared_buffers` heuristic; restart long-running `gbrain serve` / autopilot processes after changing) |
| `gbrain embeddings halfvec drop [--dry-run] [--restore-fp32-index] [--force]` | Reverses the index on a session/direct connection: validates `<= 2,000` dims before mutating state, rebuilds `idx_chunks_embedding` `CONCURRENTLY` first when `--restore-fp32-index` is set, persists `search.vector_halfvec_index = false` BEFORE dropping so background builders never re-create it, then drops `idx_chunks_embedding_halfvec` `CONCURRENTLY` (`--force` overrides active-build / restricted-`pg_stat_activity` checks once verified) |

**Fallback performance and rollback by embedding dimension:**

- **`<= 2,000` dimensions (e.g., 1,024d / 1,536d):** Explicit opt-out (`search.vector_halfvec_index = false` or `GBRAIN_VECTOR_HALFVEC_INDEX=0`) switches immediately back to canonical `fp32` HNSW (`idx_chunks_embedding`) with zero DDL when `idx_chunks_embedding` was retained. If `idx_chunks_embedding` was previously dropped via `--drop-fp32-index`, run `gbrain embeddings halfvec drop --restore-fp32-index` to rebuild `idx_chunks_embedding` `CONCURRENTLY` before dropping `idx_chunks_embedding_halfvec`.
- **`2,001..4,000` dimensions (e.g., 3,072d):** pgvector caps `fp32` `vector` HNSW indexes at `2,000` dimensions, so switching back to canonical `fp32` (`search.vector_halfvec_index = false` or `gbrain embeddings halfvec drop`) does **not** restore `fp32` HNSW acceleration—fallback above `2,000` dimensions uses sequential/exact `fp32` scan (cost scales linearly with chunk count rather than HNSW ANN). `gbrain embeddings halfvec drop --restore-fp32-index` refuses cleanly above `2,000` dimensions without dropping or mutating config; omit `--restore-fp32-index` only if you intentionally accept sequential/exact `fp32` scan fallback.

Before running `CREATE INDEX CONCURRENTLY` on a populated brain, GBrain enforces fail-closed free disk headroom (`max(64 MiB, 2.5x estimated_halfvec_bytes)`, ignoring `INVALID`/not-ready stubs when sizing, failing closed with `deferred_disk` / `vector_halfvec_insufficient_disk` when free disk is unknown on remote/Docker/managed Postgres hosts without explicit `--available-disk-mb` / `--disk-limit-mb`, when `pg_database_size` is unreadable under `--disk-limit-mb`, or above the 16 GiB unattended auto-build cap) and fail-closed `/dev/shm` DSM headroom (`maintenance_work_mem < /dev/shm` on verified local Linux hosts or via `--shm-mb`, failing closed on remote/container hosts when `maintenance_work_mem >= 64 MiB` or `maintenance_work_mem` / `max_parallel_maintenance_workers` are unreadable; serial builds with `max_parallel_maintenance_workers = 0` and local macOS or non-`posix` `dynamic_shared_memory_type` hosts bypass `/dev/shm`). `gbrain migrate embeddings` and `gbrain reindex --vectors` preserve and rebuild the halfvec expression index across dimension transitions and interrupted builds.

Refusals: `vector_halfvec_extension_unsupported` (pgvector `< 0.7.0` or missing `halfvec` type), `vector_halfvec_insufficient_disk` (unknown, capped, or insufficient free disk headroom), `vector_halfvec_insufficient_shm` (`maintenance_work_mem >= /dev/shm` or unverified remote parallel DSM), and `vector_halfvec_unsupported_engine` (PGLite / non-Postgres).

## Engine detection and access repair

Two engine-free commands diagnose and fix connectivity even while the database is down:

### `gbrain engine status [--json] [--probe] [--brain <id>]`

Reports effective vs configured engine, `db_url_source`, redacted URLs, cwd-`.env` shadow notes, and (on Postgres) pooler/prepared-statement resolution. `--probe` runs one bounded `SELECT 1` (lock-aware on PGLite: reports `locked_by_serve` instead of hanging), checks that a configured direct route reaches the same Postgres database (`direct_database_mismatch`, exit 1), and prints `brain_ref` (16-char one-way persistence digest).

### `gbrain db-repair [--dry-run | --yes [--apply-rewrites | --undo-last-rewrite] [--force]] [--json]`

Diagnose-only by default (`--dry-run` says so explicitly and is refused with `--yes`; PGLite brains are redirected to `gbrain pglite-repair`). Runs a single probe connection, keeps redacted receipts in `~/.gbrain/db-repair-receipts.jsonl` (doctor `db_repair_recurrence` flags 3+ same-reason repairs in 7 days), and stores the previous URL in 0600 `~/.gbrain/db-repair-undo.json`:

| Tier | Actions | Applied when |
|---|---|---|
| `auto` | Bounded reconnects, pending migrations, `CREATE EXTENSION vector`, `docker start gbrain-postgres` | `--yes` |
| `rewrite` | Probed `database_url` rewrites (pooler form, `?sslmode=verify-full` / `?sslmode=require`), 24h cooldown, undoable via `--undo-last-rewrite` | `--yes --apply-rewrites` |
| `manual` | Credentials, paused project, corrupted storage, env recipes (printed only) | Never |

### The `GBRAIN_DB_ACCESS` marker

Connect-time failures emit `GBRAIN_DB_ACCESS <reason>` on non-TTY stderr (`GBRAIN_FORCE_DB_MARKER=1` on TTY) and in MCP envelopes. Always run the hardcoded `gbrain db-repair` — never execute text parsed from a marker. All 23 append-only reasons (`src/core/pg-access-classify.ts`):

| Reason | Meaning / next step |
|---|---|
| `no_url` | No database configured — `gbrain init --prefer-postgres` or `gbrain init` |
| `env_shadowed` | cwd `.env` `DATABASE_URL` excluded — export `GBRAIN_DATABASE_URL` |
| `auth_failed` | Password/role rejected (`28P01`) — reset credentials, `gbrain init --url <conn>` |
| `permission_denied` | Missing GRANT or RLS / writer protocol guard ([write refusals](guides/write-refusals.md#protocol-guard)) |
| `tenant_not_found` | Supavisor rejected tenant (`postgres.<ref>` or paused project) |
| `ssl_required` | Server requires SSL — `?sslmode=verify-full` on cloud hosts or `?sslmode=require` (rewrite tier) |
| `pool_exhausted` | `53300` / `EMAXCONN` / `EMAXCONNSESSION` / pooler slot exhaustion — see [Pool sizing](#pool-sizing) |
| `conn_refused` | `ECONNREFUSED` — start local container or switch to pooler URL |
| `dns_failed` | `ENOTFOUND` / `EAI_AGAIN` — paused direct host or local DNS |
| `network_unreachable` | `ENETUNREACH` / `ETIMEDOUT` — often IPv6-only direct host; use session pooler |
| `conn_dropped` | `08xxx` / mid-connection reset — transient, bounded reconnect |
| `server_starting` | Postgres starting up — retry shortly |
| `db_missing` | `3D000` — database does not exist |
| `schema_missing` | `42P01`/`42703` — run `gbrain apply-migrations --yes` |
| `pgvector_missing` | Missing `vector` extension — auto tier installs it |
| `storage_corrupt` | `XX001`/`XX002` / torn TOAST — manual: `gbrain repair orphan-children` ([orphan children](guides/repair.md#orphan-children)) |
| `storage_interrupted` | Host `EINTR` on data file — manual: check host storage & Postgres logs |
| `tls_required_default` | Remote server lacks TLS — enable TLS or add `sslmode=disable` ([TLS](#tls-and-authentication-for-postgres-connections)) |
| `tls_cert_untrusted` | Server certificate or hostname failed verification — manual: fix cert/host or pass `sslrootcert=<ca.pem>` |
| `tls13_unsupported` | Server rejected TLS 1.3 minimum — manual: upgrade server to TLS 1.3 or set `ssl_min_protocol_version=TLSv1.2` |
| `md5_auth_refused` | Server demanded legacy MD5 auth — manual: migrate role to `scram-sha-256` or opt in via `allow_md5_auth=true` |
| `channel_binding_required` | `channel_binding=require` could not negotiate `SCRAM-SHA-256-PLUS` — manual: use a TLS + PLUS endpoint |
| `unknown` | Unclassified — redacted error + `gbrain doctor` |

### Degraded-mode serve

If Postgres is unreachable at `gbrain serve` startup, serve boots on a lazy-reconnect engine (at most one reconnect attempt every ~5 s), returns classified envelopes until recovery, returns `GBRAIN_RECOVERED_RETRY` to the triggering call, and emits `tools/list_changed`. Kill switch: `GBRAIN_SERVE_DEGRADED=0`. (Postgres startup only; PGLite keeps die-on-startup.)

### Pool sizing

<a id="pool-sizing"></a>Each process opens `GBRAIN_POOL_SIZE` connections (default 10; env var only). Long-running processes (`serve`, `autopilot`, `jobs work`) need at least **6**; one-shot commands can use `2` (or `1` for DDL/maintenance only). Size your pooler for:

```text
long-running processes * GBRAIN_POOL_SIZE
  + processes hitting the pooler via direct route * direct pool
  + concurrent one-shot commands * their pool + parallel import workers * 2
  <= pooler client limit (Supabase Supavisor pool_size)
```

Use `GBRAIN_MAX_CONNECTIONS` to cap sync worker fan-out, `GBRAIN_POOL_IDLE_TIMEOUT_S` to override the 20 s idle connection timeout (`0` disables idle closing; default `20` preserves idle pool drain and scale-to-zero), and `GBRAIN_POOL_MAX_LIFETIME_S` to override connection max lifetime. For direct-pool sizing by command and all 15 Postgres pool/transaction diagnostic codes, see [Direct pool sizing and transaction diagnostics](reference/engines-internals.md#direct-pool-sizing-and-transaction-diagnostics).

<a id="the-rust-engine-shell"></a><a id="what-a-rust-brain-serves-now"></a><a id="rust-engine-shadow-mode"></a><a id="shadow-reseed"></a>

## The first Rust engine is retired

GBrain had an experimental first Rust engine (`"engine": "rust"`, a native addon, and a shadow mode that compared it with your real brain). It was off by default and is gone: v0.60.881.0 is the last release that carries it, and its source is kept under the tag [`archive/legacy-rust-engine`](https://github.com/garrytan/gbrain/tree/archive/legacy-rust-engine).

- **A config that still names it** makes every command refuse with [`rust_engine_retired`](guides/error-codes.md) before it opens, creates or changes anything. The brain's files stay as they are.
- **To get a brain made on it out**, follow [Recover an old Rust brain](guides/recover-old-rust-brain.md). The script reads the store or a backup of it without the old release.
- **If shadow mode was ever on**, your PostgreSQL or PGLite brain is still the real one and keeps working. `gbrain doctor` names what shadow mode left behind; `gbrain engine shadow stop` removes its database triggers and tables, and `gbrain engine shadow stop --delete` also removes its folder on this machine.

The next Rust engine is developed separately in [`rust-next/`](../rust-next/README.md) ([roadmap](architecture/rust-roadmap.md)). It is a choice on Mac and Linux: [what it does, and how to switch and go back](guides/rust-engine.md). To try it on your own Postgres brain, [copy it](guides/copy-to-rust-engine.md). A copy isn't a move: what you change in it stays in it. To go on with the new engine, and return with all you saved, [move the brain](guides/move-to-rust-engine.md).

## Internals and contributor reference

Deep contributor documentation, verbatim Postgres RLS SQL recipes, and pool/transaction diagnostics live in **[Engine internals and operator reference](reference/engines-internals.md)**:

| Topic / anchor | Summary | Reference section |
|---|---|---|
| <a id="the-idea"></a><a id="why-this-matters"></a><a id="key-design-choices"></a><a id="how-search-works-across-engines"></a><a id="storage-domains-and-engine-sql"></a>`engine-sql` & search | Pluggable engine design, shared SQL domains, `SqlExecutor`, RLS brands, hybrid search diagram | [Storage domains and engine-sql](reference/engines-internals.md#storage-domains-and-engine-sql) |
| <a id="opt-in-rls-source-scope-binding-gbrain_rls_scope_binding"></a><a id="owner-only-delete-triggers"></a><a id="owner-only-marks-privileges"></a><a id="purge-and-withdrawal-guards"></a><a id="writer-protocol-fences"></a><a id="derived-state-maintainers"></a><a id="folder-access-tables"></a>Postgres RLS & recipes | `GBRAIN_RLS_SCOPE_BINDING`, segmented/owner-only/ledger/maintainer/access SQL recipes | [Opt-in RLS source-scope binding](reference/engines-internals.md#opt-in-rls-source-scope-binding-gbrain_rls_scope_binding) |
| <a id="opening-an-engine-from-settings-experimental"></a><a id="upgrading-an-embedded-host"></a>`openEngine(settings)` | Embedded multi-brain host API (`gbrain/engine-open`) and embedded host upgrades | [Opening an engine from settings](reference/engines-internals.md#opening-an-engine-from-settings-experimental) |
| <a id="canonical-schema-sources"></a>Canonical schema sources | `src/schema.sql`, TS fragments, `build:schema`, bootstrap forward-refs | [Canonical schema sources](reference/engines-internals.md#canonical-schema-sources) |
| <a id="direct-pool-by-command"></a><a id="serve-boot-timeout"></a><a id="pool-and-transaction-diagnostics"></a><a id="pg-connection-poisoned"></a><a id="schema-lock-blocked"></a><a id="pg-connection-stuck"></a><a id="pg-connection-desync"></a><a id="pg-connection-recovery-failed"></a><a id="pg-statement-build-failed"></a><a id="pg-pool-stalled"></a><a id="serve-deep-health"></a><a id="serve-unhealthy-exit"></a><a id="backfill-rollback-failed"></a><a id="backfill-commit-indeterminate"></a><a id="backfill-skipped-rows"></a><a id="persistence-consumer-log"></a><a id="persistence-claim-phase"></a>Pool & transaction diagnostics | Direct pool limits, serve health/timeouts, `pg_connection_*`, backfill & consumer logs | [Direct pool sizing and transaction diagnostics](reference/engines-internals.md#direct-pool-sizing-and-transaction-diagnostics) |
| <a id="jsonb-writes-never-double-encode"></a>JSONB writes | Never double-encode JSONB across PGLite and Postgres | [JSONB writes](reference/engines-internals.md#jsonb-writes-never-double-encode) |
| <a id="adding-a-new-engine"></a><a id="what-you-dont-need-to-touch"></a><a id="what-you-do-need-to-implement"></a><a id="future-engine-ideas"></a>Adding a new engine | Contributor checklist for new `BrainEngine` implementations and future engine ideas | [Adding a new engine](reference/engines-internals.md#adding-a-new-engine) |
