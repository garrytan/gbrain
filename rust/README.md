# Rust engine (experimental)

This folder holds an optional Rust engine for gbrain: a Node-API addon (`crates/gbrain-napi`) over a brain
store (`crates/gbrain-store`, see "The brain store"). A brain whose config sets `engine: 'rust'` and an absolute
`database_path` opens it through `src/core/engine-construct.ts` (the `rust` case), which loads only a verified
cached addon or the development override (`src/core/rust-engine/addon-loader.ts`); no other engine loads it. The
TypeScript engine (`src/core/rust-engine.ts`) serves the BrainEngine members listed in
`src/core/rust-engine/store-members/index.ts` from the store and refuses every other member with
`engine_capability_missing` (`src/core/rust-engine/members.ts`). The store has more native methods than those
members call. The smoke scripts here prove that Bun can load the addon, call it, cancel its work, survive its panics
and shut it down cleanly. You do not need Rust to build, test or run gbrain.

## What you need

[rustup](https://rustup.rs). That is all. It reads `rust/rust-toolchain.toml` and installs the
pinned Rust version (with `clippy` and `rustfmt`) the first time you build.

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

## Build the addon

From the repo root:

```sh
bun run rust:build
```

It prints the path of the built file and the line to export:

```
Built /path/to/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
Point gbrain at it with:

  export GBRAIN_RUST_ENGINE_ADDON=/path/to/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
```

Run that `export` line in your shell. If cargo is missing the command stops with install
instructions and writes nothing. The build always goes to `rust/target/`: the command passes
`--target-dir`, so `CARGO_TARGET_DIR` and a `build.target-dir` setting are ignored and it never
packages an older library from another build directory.

## Check it works under Bun

```sh
bun rust/smoke/run.ts
```

It runs each check and prints `ok` or `FAIL`, then exits 0 only if all passed. It covers:

- the metadata the addon reports (target, ABI, build hash, catalog version);
- a JavaScript timer still firing while a native task runs;
- typed arrays: sum, scale into a new array, scale in place, offset views, empty arrays, async
  calls copying their input before they return, and a view of a `SharedArrayBuffer` being refused;
- a panic, sync or async, becoming a normal `Error` with `code: 'internal_error'` while the next
  call still works;
- a cancelled task rejecting with `code: 'cancelled'` and `completedSteps`;
- shutdown cancelling queued tasks, waiting a bounded time for running ones, then rejecting later
  calls with `code: 'engine_shutdown'`, from the moment `shutdown()` returns;
- a pool's worker count staying between 1 and 256, and a pool collected without `shutdown()`
  stopping its workers;
- the bounded callback queue answering `queue_full` and `closing` and losing nothing it accepted;
- a child process calling `process.exit(0)` while native work runs (must exit 0 at once);
- a `bun build --compile` executable loading the addon and passing the same core checks.

It is a plain script, not a `bun test` file, because the repo's test preloads can strip
`GBRAIN_*` variables.

The same checks run in CI on Linux x64 and macOS arm64 (`.github/workflows/rust-engine.yml`).

## Everyday commands

Run these in `rust/`:

```sh
cargo fmt --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test
cargo deny check      # licenses, sources, advisories; needs `cargo install cargo-deny --locked`
```

From the repo root, `node rust/scripts/check-store-boundaries.mjs` (plain Node, no Rust needed, about 4 seconds
on an 8-core Linux machine) fails when a file in `crates/gbrain-store` adds an import across the planned crate-split
boundaries that `rust/scripts/store-boundaries/allowlist.tsv` does not list; `--self-test` runs its fixtures. CI runs
both as the first step of the Rust engine workflow, then runs the bypass regression tests in
`test/rust-engine-store-boundaries.test.ts` with Bun. The plan: [docs/designs/RUST_STORE_CRATE_BOUNDARIES.md](../docs/designs/RUST_STORE_CRATE_BOUNDARIES.md).

## Build times

Measured on an 8-core, 30 GB Linux x64 machine with the crates already downloaded (a cold first
build also downloads them, which depends on your network):

| What | Time |
| --- | --- |
| First release build from an empty `target/` (`bun run rust:build`) | 8.7 s (20 s of CPU) |
| First `cargo test` from an empty `target/` | 7.3 s |
| First `cargo clippy --all-targets` from an empty `target/` | 3.6 s |
| Edit one source file, then `bun run rust:build` | 0.7 s |
| Edit one source file, then `cargo test` | 0.4 s |

The first rustup install of the pinned toolchain is extra and was not timed. `rust/target/` is
ignored by git.

## What `engineBuild` is

The addon reports `engineBuild`, a SHA-256 of the Rust sources it was built from, so a loader can
tell two builds apart. It hashes, in sorted path order, each file under `rust/` as
`path NUL length NUL bytes`. It leaves out `target/`, `bench/`, `smoke/`, `scripts/`, `deny.toml`,
`.gitignore` and every `*.md`, so changing the README or a smoke test does not change the build.
The rule lives in `crates/gbrain-napi/build.rs`.

## The brain store

`new addon.Brain(pool)` is one brain on disk, opened with `open` and run on the pool you pass it, so
the event loop is never blocked. The records live in a directory (`~/.gbrain/brain.rust/` in the
design): `FORMAT` (JSON: `format_version`, `engine_abi`, `catalog_version`, `schema_version`,
`brain_id`, `created_by`) and `records.redb`. The store is `crates/gbrain-store`: redb behind a
narrow key-value trait (`kv.rs`); only `redb_kv.rs` names redb. This is a bake-off store: its keyword and title
search is a port of PostgreSQL's english full-text search and `ts_rank`, and matches PGLite (`docs/store/keyword.md`).

Rules for every method:

- Arguments and results are plain JSON-shaped values. Dates are ISO strings with microsecond
  precision (`2026-08-10T12:00:00.000123Z`), never `Date`; the TypeScript wrapper converts. A result
  is `null` where the PGLite method returns `null`.
- Every call returns a promise. A failure rejects with an `Error` whose `code` is in the table
  below. A call on a closed brain rejects `store_closed`.
- One process owns a brain. A second `open`, from this process or another, rejects `store_locked`
  while the first is open; nothing is waited for.
- `FORMAT` is read before the records are opened. A `format_version` this build does not read
  (`addon.formatVersions` lists them) rejects `format_unknown` before writable record-file open. Native format stays 25;
  new seeds use 28. Known-context historical seeded formats retain the documented compatibility paths. A missing
  `FORMAT` is rebuilt from the records. Every format number, its upgrade and what an older build
  does with a newer brain are in [`docs/store/format.md`](docs/store/format.md).

### Lifecycle

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `new Brain(pool)` | the handle, closed | `PGLiteEngine` constructor |
| `brain.open(path, options?)` | `{ brain_id, format_version, schema_version, created }` | `connect` and `initSchema` |
| `brain.close()` | `undefined`; a closed handle is a no-op | `disconnect` |
| `brain.info()` | the same record as `open` | `readBrainIdentity` (`persistence/identity.ts`) |
| `brain.isOpen` | `boolean` (a getter, not a promise) | none |

`options` is `{ schemaVersion?: number, createdBy?: string, concurrentWrites?: boolean,
embeddingModel?: string, embeddingDimensions?: number, chunkStrategy?: string,
writeGateDetectorVersion?: number, keepSeedFormat?: boolean }`. `schemaVersion` is what a fresh brain stores as config
`version`; pass `LATEST_SCHEMA_VERSION`. `embeddingModel`, `embeddingDimensions` and `chunkStrategy`
are config entries a fresh brain records ([docs/store/config.md](docs/store/config.md));
`writeGateDetectorVersion` is the detector version of the write gate's scan baseline;
`concurrentWrites` lets many write transactions run at once (off unless true or
`GBRAIN_RUST_CONCURRENT_WRITES=1`). `keepSeedFormat` leaves a store that holds a seed record at its format number
instead of moving it to 28 on open, and refuses a store this build would upgrade (`format_upgrade_refused`) instead of upgrading it; only the shadow seed's resume uses it ([docs/store/format.md](docs/store/format.md)). `close` waits for calls already running, then gives up the lock.

### Methods by family

Each family of store methods is documented in its own file under [`docs/store/`](docs/store/),
one file per family, so documenting a new family adds a file and edits nothing here. The
families, their files and their key tags are listed in
[internal/docs/designs/RUST_ENGINE_INTERFACES.md](../internal/docs/designs/RUST_ENGINE_INTERFACES.md).

### Deterministic simulation

`crates/gbrain-store/tests/sim.rs` runs the store on redb over `gbrain-sim`'s fault-injecting disk. A
seed fixes three simulated clients (put, journaled write, replay, tag, soft delete, restore, delete,
chunks, version, admit, finish, link, batch link, unlink, walk, backlinks, timeline entry, timeline
batch, timeline read), the clock and ids the store sees, and where the disk crashes, tears
a write, fails an fsync or lies about one. After a reboot the recovered records must equal the
replay of a prefix of the acknowledged commits (nothing lost, the batch in flight all or nothing),
and the store's own invariants must hold: id index, chunk records (and no legacy word posting, which store format 14 dropped), index totals, journal
index and outstanding counters, each link against its three index keys and its pages, and each
timeline entry against its dedup key, its page and the page's newest-entry time. A control run (every fsync lies, the checker is told the disk was
honest) must report violations, or the harness is blind.

```sh
cd rust
cargo test -p gbrain-store --test sim -- --nocapture          # 200 seeds per kind
GBRAIN_SIM_SEEDS=10000 cargo test --release -p gbrain-store --test sim -- --nocapture crash fsync control
GBRAIN_SIM_SEED=1234 cargo test -p gbrain-store --test sim     # repeat one seed
```

### Fact fingerprints and property tests

Withdrawals and purge tombstones match claims by fingerprint, so the Rust `fact_fingerprint` and
`fact_fingerprint_v1` must equal the SQL functions byte for byte. `crates/gbrain-store/tests/fixtures/fact_fingerprints.json`
holds PGLite's answers: `lower()` and `[[:space:]]` for every code point, and both fingerprints for a
corpus of hand-written claims (every whitespace class, Turkish I, sharp s, final sigma, ligatures,
combining marks, NFC/NFD pairs, RTL, CJK, emoji, long text) plus seeded random ones. The Rust tests
check every per-character port and both fingerprints against it, plus proptest properties.
`test/fact-fingerprint-corpus.test.ts` fails when the fixture is stale and, on Postgres, prints where
the host's `lower()` or `[[:space:]]` differs from PGLite (a glibc host counts U+1680 and not U+0085).

```sh
bun rust/scripts/fact-fingerprint-fixture.ts           # check the fixture against PGLite
bun rust/scripts/fact-fingerprint-fixture.ts --write   # rewrite it after a deliberate change
```

Other proptest suites: `crates/gbrain-store/tests/store_props.rs` (put then get, delete leaves no
row, a withdrawn claim stays withdrawn after reopen) and `crates/gbrain-napi/src/boundary_props.rs`
(hostile JSON never panics a Brain method); `rust/smoke/cases.ts` fuzzes the built addon from
JavaScript. proptest is a dev-dependency with default features off, so it writes no files.

## Error codes

Errors from the addon are real `Error` objects with a `code`:

| Code | When |
| --- | --- |
| `cancelled` | A queued or running task was cancelled. Carries `completedSteps` and `started`. |
| `internal_error` | Rust code panicked. Carries a `diagnosticId`; the panic text is not sent to the caller. |
| `engine_shutdown` | A call arrived after shutdown began. |
| `store_locked` | Another handle or process has the brain open. |
| `store_missing` | `open` with `createMissing: false` found no brain in the directory (no `FORMAT`, no record file). Nothing was created. The TypeScript wrapper maps it to `brain_missing`. |
| `format_unknown` | `FORMAT` or the format record is not a version this build reads. Nothing was written. |
| `format_upgrade_refused` | An open with `keepSeedFormat` (the shadow seed resuming a partial store) found a store this build would upgrade: one an older build wrote, a partial seed or not (`gbrain engine shadow seed --restart` clears it). No record was written, so that build still opens it (a record file a crash left open gets redb's own recovery first, which rewrites pages but no record). The seed reports it as `seed_progress_mismatch` (`incompatible_build`, with `store_format` and `build_format`); the shadow child refuses the store and names no evidence epoch. |
| `store_closed` | The brain is not open on this handle. |
| `engine_swap_write_fenced` | An engine swap run fences the store until its route probe passes (`gbrain_store::swap_fence`, [docs/store/swap-fence.md](docs/store/swap-fence.md)). Nothing was written. The message names the run; the TypeScript wrapper maps it to the typed `engine_swap_write_fenced` refusal. |
| `store_io` | The file system or the storage engine failed; the write did not commit. |
| `store_corrupt` | The records fail their integrity check, or `FORMAT` names another brain. The open a seed makes to resume a store (`keepSeedFormat`) classes the store before it writes anything and refuses every store that is not empty or healthy at this build's format: a `FORMAT` that does not parse, a record file redb does not read or with other tables, a format record with no commit, a store with no format record that holds any entry or commit (a `FORMAT` file too), and a record its open-time steps cannot read. A restore rotates the brain id in the format record first and `FORMAT` after; a `FORMAT` that still names the id the record says it rotated from is stale, not another brain, and the next open rebuilds it. Restores run one at a time in a process, and a restore first brings a stale `FORMAT` up to the id the record holds before it commits another rotation, so `FORMAT` is never more than one rotation behind; if that write fails it refuses with `store_io` and changes nothing. |
| `invalid_state` | The call does not fit the handle's state (`open` on an open handle; `restoreQuarantine` inside a transaction, or with a restore id already applied), or `finishWrite` met a request that already ended; also any read, write, savepoint or commit on a transaction that is rollback-only after a panic or a failed statement it could not undo ([docs/store/transactions.md](docs/store/transactions.md)). |
| `snapshot_cancelled` | `snapshotTo` was cancelled with `snapshotCancel`. It removed what it wrote and released its read before it rejected. |
| `read_only_transaction` | A write inside a read-only transaction (Postgres SQLSTATE `25006`). Nothing was written. `restoreQuarantine` on a handle that was opened read-only raises it first, before it repairs `FORMAT` or touches anything else. |
| `managed_writer_guard` | A write to a guarded row of a managed brain that the writer's scope (`gbrain.write_sources`, `gbrain.git_protocol`, `gbrain.topology_change`) does not cover. The message is JSON `{message, table, constraint, detail}`; the TypeScript wrapper turns it into the error the `managed_writer_guard` trigger raises on Postgres. Nothing was written. |
| `lease_lost` | A write in a transaction that passed a drain lease fence, after the lock expired, was released or was taken by another holder. The message is the lock id; the wrapper turns it into `LockStolenError`. Nothing was written. |
| `shadow_reseed_required` | Every normal open of a seeded store with missing, unknown or incompatible fingerprint context, including owner and read-only opens. Also a non-owner read of a shadow copy that was seeded by code that did not copy the owner-only marks of facts, takes and timeline entries (its `owner_only_mirror` marker is absent or `1`, this build needs `2`), or a store the v0.60.766.0 addon wrote that holds a record this build cannot carry over (`seed/format_5.rs`). No protected data is returned and no logical record changes. A writable open after an unclean close can first rewrite redb housekeeping pages; unchanged bytes are not guaranteed. The message names the context or marker and points to [the refusals](docs/store/seed.md#shadow_reseed_required): ask the brain owner to confirm an authoritative primary and approve replacing the shadow copy, then follow the documented shadow reseed steps. |
| `restore_refused` | `restoreQuarantine` changed nothing: the store holds unfinished write work, a recovery record, a live OAuth client or local writer registration (nothing revokes them yet), activated shared-skill publication, a shared-skill member, delivery batch or policy, or `mcp.publish_skills` on (nothing switches them off yet), or a record of a kind this build has not classified. The message is `<reason>: <count>`, with the kinds named in parentheses for `unclassified_state` (for example `access tokens (jobs 0x2b)`, `OAuth tokens (jobs 0x2c)` or `OAuth codes (jobs 0x2d)`) the ids for `archived_authority` and the names for `shared_skill_state`; the reasons are `pending_requests`, `recovery_required`, `archived_authority`, `shared_skill_state` and `unclassified_state`. (`purge_replay` comes only from `restoreCensus`, for the purge ids the caller passes it; `restoreQuarantine` passes none.) `gbrain backup restore` is to map the census blockers and this error to `restore_step_unsupported`; that command does not call the restore step yet. |
| `unmodeled_input` | An input written in a form the store does not read the way Postgres does (a resolved date with a zone followed by an offset such as `PST+1`, or a date after 2037 in a zone with daylight saving time). Nothing was written; the engine refuses the call as `engine_capability_missing`, naming the member and the input. |
| `invalid_argument` | A malformed argument. `restoreQuarantine` also refuses, changing nothing, a plan whose sources or settings do not match the store, whose settings list leaves one out or names one twice. |
| `invalid_slug` | The slug failed `validateSlug`. |
| `source_not_found` | A page write named a source that does not exist. |
| `page_not_found` | `addTag`, `addPageTagsById`, `createVersion`, `addLink` or `addTimelineEntry` named a page that does not exist. |
| `page_ambiguous` | `readPageSnapshot` under `requireUnambiguous` found more than one readable page for the identifier. The addon rejects with this code. The TypeScript wrapper is to convert it to `PageSnapshotAmbiguousError` in `src/core/rust-engine/store-errors.ts`; that mapping does not exist there yet (`mapStoreError` returns every other code unchanged), so the code stays on the error. |
| `constraint_violation` | A write breaks a table constraint PGLite enforces: a `linkSource` outside its CHECK, or a `deletePage` whose origin clear collides with another link. |
| `revision_conflict` | `expectedRevision` does not match the page. |
| `revision_required` | The page exists and the caller sent `force: false` without `expectedRevision`. |
| `empty_overwrite` | A blank body would replace a page that has content. |
| `origin_claimed` | A page write or `restorePage` would make a second live page of a source recording one `source_path`. The message is JSON (`source_id`, `source_path`, `holders`, `slug`); the binding maps it to `page_identity_changed`. `restoreQuarantine` also raises it, changing nothing, when rebasing a managed source's page origins would put two live pages on one origin; that message is plain text naming the source. |
| `source_changed` | `sourceIncarnation` is not the source's current incarnation. |
| `idempotency_conflict` | A request id was used for different content. |
| `admission_refused` | The principal or the brain has too many unfinished writes. |
| `writer_rejected` | A local writer registration is revoked, or its lane or credential does not match. |
| `writer_not_initialized` | The brain has no persistence identity. |

A typed-array argument of the wrong type, or a view of a `SharedArrayBuffer`, throws the
standard Node-API `InvalidArg` error before any Rust code reads it. The addon decides by asking
the runtime (`napi_is_arraybuffer` on the view's buffer): anything the runtime does not call a
plain `ArrayBuffer`, or cannot answer for, is refused, so hiding `SharedArrayBuffer` or swapping a
prototype in JavaScript changes nothing. Rust reads and writes the accepted arrays through relaxed
atomic cells and never builds a slice over them, which is only sound for memory no other thread
can reach.

## Good to know

- A pending native task keeps a process alive. If a script ends without `process.exit()` while a
  pool still has work, it exits only after that work finishes (the smoke test measures this and
  prints the result). Call `pool.shutdown(waitMs)` or `process.exit()` to leave early.
- `new Pool(workers)` starts 1 to 256 threads. If the system refuses a thread, it throws
  `internal_error` and stops the threads it started.
- The callback queue (`Sink`) holds 4 values. That size is fixed at compile time by napi-rs.
- `rust/bench/` is a separate workspace and is not part of this one.
- gbrain's addon loader (`src/core/rust-engine/addon-loader.ts`) uses `GBRAIN_RUST_ENGINE_ADDON`
  first, then an addon cached under `<gbrain home>/engines/rust/` whose SHA-256 matches this
  release's cached manifest. It does not download anything: with no cached addon it refuses with
  `rust_engine_addon_missing`, reason `not_installed`. `gbrain engine install rust` downloads, checks
  and installs the addon a release publishes (ENGINES.md, "Installing the addon"); releases build it
  with `rust/scripts/release-addon.ts` in `.github/workflows/release.yml`.
- To go back to the normal gbrain path, `unset GBRAIN_RUST_ENGINE_ADDON`.
- `GBRAIN_TEST_BACKEND=rust bun test <file>` arrives with the Rust test arm in a later change. It
  does not exist yet.

## Named limits

- Semantic query cache: not stored on Rust; `cache_stats` refuses. Result caching stays disabled on every engine.
- On a Rust brain, whoami's and doctor's embeddings fix names `gbrain init --force --embedding-model`, which leaves the brain unchanged on Rust (exit 0, config unchanged) until the Rust embedding upgrade lands. The honest refusal waits on branch vorflux/rust-embedding-refusal-held.

Places where a Rust brain prints other bytes than a SQL brain with the same rows. Each is named, not fixed.

- `gbrain embed --stale --yes --json` refuses on a Rust brain (`engine_capability_missing`, `raw_sql`), even when
  all chunks have vectors. Its archived-work preflight calls `executeRaw` before the zero-stale shortcut. Projection
  recovery and the content-drift cursor also retain SQL-only callers; their native methods lack TypeScript engine
  routing. Inline-page import can write vectors but does not replace stale-drain recovery or accounting.
  The first preflights are in `src/core/embedding-readiness.ts` (`countArchivedEmbeddingWork` and
  `prepareEmbeddingProjections`). Typed-read routing is a follow-up of about 150–250 production lines.
- `gbrain doctor --only fact_take_vectors` still reports `vectors_not_verified` on Rust. The source-list read
  (`src/commands/doctor/checks/vector-coverage.ts:44`) and the fact-vector aggregate immediately after it retain
  raw SQL callers. Routing the source list alone does not reach SQL-engine output. This is a carry-owned doctor limit.
- At serve start, session-state cleanup (`src/core/context/session-state.ts`, `gcSessionContextState`) calls SQL
  that Rust refuses. The caller catches the refusal; startup continues with no visible output change.

- A Rust brain prints the fresh-brain timeline key order, so `timeline --json` can differ in key order from an upgraded
  source brain's SQL output after a swap. (A SQL brain created before v121 lists `event_page_id` where its table puts
  it; `src/core/timeline-columns.ts` holds the fresh order.)
- `listPoolUnbackedKeys` (the unbacked name keys that `gbrain query` and `gbrain recall` read) sorts its keys in byte
  order on a Rust brain. A SQL brain sorts them by the database collation, so on a Postgres brain whose collation is
  not C the order, and with the read's LIMIT which keys come back, can differ (the same class as `listPagesTitledIn`).
- `readHeldCoverageRows` (the held-file counts per source behind search's `held_files` and `gbrain doctor`) lists
  sources in byte order on a Rust brain; a SQL brain lists them by the database collation. The rows are the same.
- `readHeldPageRows` and `readHeldHitRows` (the held file behind `get_page`'s `file_held` and search's stale mark) list
  holds by source, incarnation, then path. When two held files name one page, a Rust brain picks the first by byte order;
  a Postgres brain whose collation is not C picks the first in its own order, so `notes/B.md` and `notes/a.md` show
  `notes/a.md`'s hold time there and `notes/B.md`'s on Rust. This holds until the SQL reads sort the path with COLLATE "C".
- After `gbrain access owner set` binds a caller, MCP search, query and recall for that caller refuse on a Rust brain
  (`engine_capability_missing`) where a SQL brain answers: that caller reads with lineage, and the Rust page reads
  (`resolveAliases`, `searchKeyword`, `searchTitles`) do not model lineage yet. A fresh brain has no owner, so its
  callers never read with lineage.
- `get_backlinks` with `type` refuses on a Rust brain (`engine_capability_missing`, `raw_sql`): type validation and
  source-pack alias discovery still use SQL reads. A SQL brain filters the referring pages by type.
- `get_backlinks` with `group: "page"` refuses on a Rust brain (`engine_capability_missing`, `raw_sql`): grouped
  referrer reads and their record metadata (`readRecordMetadata`) still use SQL reads. Omit `group` for link rows.
- `add_link` with `valid_from` or `valid_until` refuses on a Rust brain (`engine_capability_missing`, `raw_sql`):
  manual relationship transitions still use SQL writes. Undated manual links and temporal link reads remain available.
- An import whose embedding column names a model other than the one the store records refuses on a Rust brain
  (`engine_capability_missing`, `upsertChunks (option embeddingColumn)`) and writes nothing; a SQL brain writes that
  column and labels each chunk with that model.
- An import of a page over 1 MiB (stored as segments) stops on a Rust brain at the source incarnation read
  (`src/core/page-body/ingest.ts`, raw SQL) before any segment is staged. A SQL brain imports it with no vectors
  (an embedded import defers vectors for a large page), so the segment chunk member never receives a vector or an
  embedding column.
- A fresh `gbrain init --rust` brain is database-only, like `init --pglite --db-only`; its capabilities show no backup
  entry, sync not_applicable and no write scopes until managed content runs on Rust.
- A Rust brain runs no automatic facts drain and no job worker yet (a worker's claim reads with raw SQL). Its
  `facts_drain` readiness entry is not_applicable where PGLite reports the drain, and with waiting jobs its `worker`
  entry says they wait and offers no fix.
### Doctor diagnostic evidence on Rust

Doctor distinguishes an unavailable diagnostic from a successful empty read. When the reads below refuse with
`engine_capability_missing`, the affected check warns that its result is **unknown, not zero**. Successful file and
configuration checks retain their own results. These warnings do not implement the missing native diagnostics.

| Registry entry | Evidence that can remain unknown |
|---|---|
| `legacy_job_authority` | Legacy submission authority and queued-spend census. |
| `legacy_token_grant_shape` | Grant shape, grant drift and null scope; exact token ordering is not reconstructed from rounded timestamps. |
| `unscoped_multi_user_token` | Member, credential and source-exposure census, including late federation and local-source reads. |
| `git_convergence` | Worktree ownership, mirror and pending Git-effect evidence; tracked markers remain independently checked. |
| `foreign_writers` | Managed writer bindings and pending Git-effect paths. |
| `memory_proposals_pending` | Pending proposals and their oldest age; no native proposal domain is added. |
| `auto_chronicle` | Ledger statistics and duplicate-event census, including duplicate evidence when automatic chronicle is off. |
| `wakeshift` | Pending forgets when disabled, and subscription/cron evidence when enabled. |
| `write_gate_hold_ambiguous` | Ambiguous hold count and page bindings; native hold records do not supply these bindings. |
| `skill_conformance` | Database-backed skill preconditions; independent file-based conformance checks retain their results. |
| `memorable_relay_health` | Database-backed `memory_writeback` audience/backlog evidence; file-based relay checks remain independent. |
| `cross_modal_modality_backfill` | Chunk modality mismatch and enabled unified multimodal coverage. |
| `unattended_maintenance` | Maintenance backlog, oldest-page age and refused status configuration evidence. |
| `image_assets` | Image census; OCR settings/counters retain independent results or warn if their own read refuses. |
| `local_edit_adoptions` | Adopted-edit counts and paths; a refused read does not prove no adoptions. |

Checkout discovery and rule diagnostics use existing classified reads on Rust. Their served output matches the SQL
engine on the same state; a refused supporting read remains unknown. Every capability warning lowers the legacy
health score by **5 points**. Unknown evidence makes report completeness **false**. In the isolated fresh-brain
comparison, Rust returns **316 checks** and PGLite returns **314 checks**. This is a net difference of two:
Rust emits `minions_migration`, `sync_failures`, and `transcript_secret_exposure`; PGLite alone emits `pglite_scale`. Warnings alone do not force ordinary doctor's exit code to 1. Read check details, not only the score or
exit code. Full diagnostic parity remains a follow-up, not a claim of these routes.

The following **99 other caught-refusal registry entries remain unchanged**. They can mix valid findings, warnings
and unavailable evidence; this list does not label them healthy or complete:

`retrieval_reflex_health`, `connectors`, `stub_guard_24h`, `malformed_path_pages`, `persistence_capacity`,
`persistence_terminal_failures`, `managed_sync_not_moving`, `managed_sync_blocked`, `sync_admission_restricted`, `persistence_compaction`,
`serve_build_drift`, `schema_pack_consistency`, `links_extraction_lag`, `pgvector`, `derived_visibility`,
`git_index_lag`, `db_ahead_of_git`, `strict_facts_outside_git`, `owner_host_stale`, `access_policy_pending`,
`unlabeled_people_folders`, `open_shared_pages`, `access_raw_only_rules`, `access_labelled_only_members`, `access_pages_read_by_nobody`,
`access_shared_source_unread`, `attest_read_shared_scope`, `guest_source`, `function_search_path`, `guard_ledger_checks`,
`database_encoding`, `schema_version`, `schema_function_bodies`, `embedding_column_registry`, `embedding_identity_unqualified`,
`graph_coverage`, `orphan_ratio`, `stale_mentions`, `segmented_tiling`, `timeline_history`,
`jsonb_integrity`, `markdown_body_completeness`, `oversized_pages`, `quarantined_pages`, `facts_extraction_health`,
`effective_date_health`, `salience_health`, `queue_health`, `global_maintenance_timeouts`, `global_maintenance_stalled`,
`transcript_archive_freshness`, `embed_backfill_stalled`, `connector_account_mismatch`, `grant_new_ops_available`, `image_embedding_coverage`,
`sync_freshness`, `unlinked_facts`, `planner_stats_stale`, `retrieval_feedback_health`, `transcript_secret_exposure`,
`revision_backfill`, `trust_tiers`, `provenance_stamp_drift`, `trust_scan`, `trust_sources_unclaimed`,
`trust_release_unpreviewed_fields`, `write_gate_holds_stranded`, `core_memory`, `two_consumers_on_host`, `runtime_build_skew`,
`extract_atoms_held_failed`, `model_batches_stuck`, `extraction_input_truncated`, `derivation_unpriced_model`, `ghost_pages`,
`origin_twins`, `slug_path_mismatch`, `rename_identity_downgrades`, `legacy_slug_spellings`, `purge_parked_pages`,
`derived_origin_parked`, `purge_mirror`, `derivation_purge_sweeps`, `missing_recorded_files`, `sync_overwritten_db_edits`,
`sync_rows_behind_checkpoint`, `person_title_duplicates`, `entity_duplicates`, `dedupe_auto_links`, `outside_content_fences`,
`mcp_request_log_retention`, `storage_manifest`, `facts_undated_lines`, `secret_store`, `owner_identity`,
`fence_integrity`, `search_mode`, `orphaned_private_queue`, `graph_signals_coverage`.
