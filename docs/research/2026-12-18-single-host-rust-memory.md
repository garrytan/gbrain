# Can a single Rust process keep memory searchable while it changes?

> **Status:** Active architectural hypothesis, not a shipped feature · **Date:** 2026-12-18

- **Current hypothesis:** A single SSD-backed Rust process (`rust-next/`) may be able to sustain one million pages and 100 concurrent agents while keeping memory searchable during writes and merges, without requiring a database server, JavaScript runtime, cache service, or vector sidecar — **not yet proved against a matched PostgreSQL 16 + `pgvector` comparator.**
- **Production defaults stay unchanged:** PostgreSQL and PGLite remain GBrain's supported production engines today. This note extends the [Rust engine roadmap](../architecture/rust-roadmap.md) without reopening the [shelved PostgreSQL Rust accelerator](2026-12-15-agent-native-rust-design.md).
- **Evidence boundaries:** Public code inspection and a built-in small-fixture ledger are reproducible directly from [#12087](https://github.com/garrytan/gbrain/pull/12087) at [`501927be95`](https://github.com/garrytan/gbrain/commit/501927be9581c31da7146457cb4c4a14206adfd6); the larger synthetic scaling, write-batching, and 100-client numbers below come from an **unpublished exploratory offline probe harness** and must not be read as matched production benchmarks.

## Question

Can the same embedded library, local CLI and server on one SSD-backed host handle a million pages and 100 active agents without a required database service, JavaScript runtime, cache service or vector sidecar? A correction should cost roughly what changed, and the next authorized reader should see it even while indexes merge.

## Prior belief and confidence

Keep PostgreSQL and PGLite supported. Strong confidence in keeping the production defaults today; low confidence that the prototype's current limits are fundamental. The goal is equivalent outcomes for supported workflows, not a line-by-line port. Distributed replication and multi-region availability are out of scope.

## What would disprove it

Reject any design that buys throughput by hiding rejected work, acknowledging before durability, weakening visibility, or leaving an ever-growing backlog. Prefer the simpler existing engine if it wins on quality, operational cost and sustained response times.

## Tested revision, method, and strongest baseline

- **Anchored revision:** Design hypothesis and observations anchored to [#12087](https://github.com/garrytan/gbrain/pull/12087) at [`501927be9581c31da7146457cb4c4a14206adfd6`](https://github.com/garrytan/gbrain/commit/501927be9581c31da7146457cb4c4a14206adfd6).
- **Strongest baseline:** Tuned single-host PostgreSQL 16 with `pgvector` (`halfvec` HNSW with iterative scan tuning and `chunk_fts` lexical projection, so Rust competes against tuned PostgreSQL 16 rather than a known planner defect) and released PGLite on small local tiers where supported.
- **Evidence currently in hand (two distinct tiers):**
  1. **Publicly reproducible from `#12087` at `501927be9581c31da7146457cb4c4a14206adfd6`:** Direct source inspection of socket admission and compaction locking, plus the built-in small-fixture offline 5-axis ledger (`gbrain-next bench ledger --tier 10k --json`).
  2. **Unpublished exploratory offline probe harness (not yet in the public repo):** Synthetic lexical + 1-hop link + `redb` probes compiled `--release` from unmodified `#12087` crates on one Linux `x86_64` host (4 vCPU, 16 GiB RAM, 0 swap, ext4, Rust `1.99.0`), zero dense vectors, zero HTTP transport, and no matched PostgreSQL 16 run yet.

### Independent PostgreSQL 16 + `pgvector` matched comparator plan (planned — not yet run)

This research note publishes before the full matched comparator finishes so the hypotheses, caveats, and measurement contract stay visible without blocking on future runs. Before any engine decision, an independent comparator run must measure both arms under identical controls:

- **Matched arms:** Standalone `rust-next/` (local embedded/socket and single-host server modes) vs isolated single-host Docker PostgreSQL 16 + `pgvector` (tuned with iterative HNSW scan and `chunk_fts`) and released PGLite where supported (1k–10k local tiers).
- **Matched synthetic corpus:** Fixed-seed streaming synthetic histories sweeping 10k, 100k, and 1M pages (plus high-chunk-density 1M-page / 4M-chunk stress) with skewed multi-hundred-type distributions, long governing documents (`>=20k` chars), high-degree link hubs, post-seed page and link deletion churn, multilingual/Unicode aliases, and multi-principal ACLs. For offline `$0` codepath parity, both engines ingest identical deterministic 1,024-dim unit-normalized synthetic vectors plus a small (~2%–3%) keyword-only `NULL`-vector slice; natural-language semantic parity with real text embeddings stays strictly separate.
- **Hardware, durability, and cache hygiene:** Identical single-host CPU, RAM, and SSD limits; run candidate and baseline **sequentially** on the same host with explicit OS page-cache eviction (`drop_caches` or `POSIX_FADV_DONTNEED`) between cold trials; match full-sync durability (`synchronous_commit = on` and `fsync = on` on PostgreSQL vs `FullSync` on Rust).
- **Query/write mix, variability, and failure cells:** Report stratified isolated queries (exact ID/Unicode, multi-term lexical, vector-only against exact brute-force cosine oracle, filtered hybrid RRF, 1–2 hop graph/hubs, buried long-doc sections) strictly separately from sustained mixed traffic (1 to 100 concurrent clients, 85/15 read/write and burst-write mixes, hot-slug skew) across forced compaction cycles. Vary one mechanism at a time, run multiple repeats, record commit SHAs, fixture seeds, cache state, variability, anon vs file-backed RSS/PSS, physical vs logical write bytes by subsystem, full request-outcome accounting, and every failed or unsupported cell.

## Observed result

**No matched PostgreSQL 16 performance verdict yet.** Current findings separate directly reproducible `#12087` observations from exploratory runs of an unpublished synthetic harness:

### Directly reproducible from public `#12087` (`501927be9581c31da7146457cb4c4a14206adfd6`)

- **32-slot persistent-connection socket pool (`mcp.rs`):** The [socket implementation](https://github.com/garrytan/gbrain/blob/501927be9581c31da7146457cb4c4a14206adfd6/rust-next/crates/gbrain-next-standalone/src/mcp.rs#L839-L865) assigns one of 32 worker slots (`MAX_UDS_WORKERS = 32` at [line 30](https://github.com/garrytan/gbrain/blob/501927be9581c31da7146457cb4c4a14206adfd6/rust-next/crates/gbrain-next-standalone/src/mcp.rs#L30)) per persistent connection with zero server-side admission queue, rejecting connection 33+ immediately with `owner_unavailable`. Saturation here does not establish storage throughput.
- **Compaction lock boundary (`engine.rs`):** In the [index](https://github.com/garrytan/gbrain/blob/501927be9581c31da7146457cb4c4a14206adfd6/rust-next/crates/gbrain-next-index/src/engine.rs#L966-L1044), the full segment build (`stream_build_segment`) runs on a read snapshot *before* `write_gate`; publication reloads permissions and recent deltas *under* `write_gate` and `publish_lock`. Inline mode can delay the initiating caller for the full build, while background mode does not hold `write_gate` during segment construction. A slow initiating caller alone cannot prove all writers stalled.
- **Built-in small-fixture ledger (`9,346x` separate fixture):** Running `gbrain-next bench ledger --tier 10k --json` on `#12087`'s built-in 10,000-page synthetic fixture (mostly ~40-byte single-chunk notes) recorded **`9,345.57x` (~`9,346x`)** net on-disk file growth on a single small incremental write (`4,579,328` B disk delta for `490` B raw logical input; `1,128.49x` at the 1,000-page tier: `552,960 / 490` B). Keep this strictly separate from the larger scaling probes below: it reflects `redb` copy-on-write slab/file growth on one tiny 490-byte write in a small synthetic fixture, **not** the 1M-page / 100-agent combined workload, steady-state OS physical write amplification, or a matched PostgreSQL 16 comparison.

### Exploratory observations from an unpublished offline synthetic probe harness

*Reproducibility caveat:* The numbers below were collected with an experimental offline Rust harness (not yet checked into this repository) linked against unmodified `--release` crates from `#12087` at `501927be9581c31da7146457cb4c4a14206adfd6` on a 4-vCPU / 16 GiB RAM / ext4 Linux `x86_64` host. All probes exercised keyless BM25 lexical search, 1-hop links, and `redb` only (no dense vectors, no HTTP server, no matched PostgreSQL 16 arm).

- **`10.19 s` OS-cold open at 1M synthetic pages:** Read-only `Brain::open` after `posix_fadvise(POSIX_FADV_DONTNEED)` page-cache eviction took **`10,188.38 ms` (`10.19 s`)** on a 1,000,000-page synthetic corpus (~2.4M chunks, ~8.9M links, skewed page types), `7,999.06 ms` (`8.00 s`) on a 1,000,000-page / 4,000,000-chunk / 0-link corpus, `671.30 ms` at 100k pages, and `66.46 ms` at 10k pages. Resident memory scaled linearly (~358 B/page, ~358 MiB after open at 1M pages) because open eagerly scans and JSON-decodes every `PAGE_META` row into memory; exact timing depends on OS page-cache state and fixture metadata shape.
- **`2.86–4.03 min` observed compaction duration (not a proven system-wide writer freeze):** Full-corpus `compact()` wall time measured **`171.53 s` (`2.86 min`)** on a ~780k-page (~1.85M-chunk) synthetic corpus, **`241.75 s` (`4.03 min`)** on a 1M-page (~2.4M-chunk) synthetic corpus, and `126.21 s` (`2.10 min`) on a 1M-page / 4M-chunk / 0-link corpus, writing `1.10–2.06 GiB` of OS I/O and roughly doubling resident PSS during and after swap (from `358.44 MiB` before compaction to a `955.19 MiB` peak and `710.69 MiB` post-compact at 1M pages). **Ambiguity caveat:** Because `stream_build_segment` precedes `write_gate` in `engine.rs#L966-L1044`, this measured **compaction duration** (and potential inline-caller delay), **not** a proven multi-minute freeze blocking independent concurrent writers.
- **`74.2x` write-batching exploratory observation (mechanism signal, not independent-commit parity):** On a 100k-page synthetic corpus measuring `/proc/self/io` `write_bytes` across 0-link puts, 50 individual single-page transactions wrote `249.28 KiB/put` (`255,263` B/put, `2,698.34x` over ~95 B logical payload), whereas committing 50 pages inside **one** `WriteBatch` transaction wrote `3.36 KiB/page` (`3,441` B/page, `15.64x` over ~220 B/page logical payload) — a **`74.2x`** per-page physical-write reduction. Treat this strictly as exploratory evidence that per-transaction `redb` copy-on-write page churn is a promising target for bounded write coalescing, **not** a demonstrated `74.2x` gain for independently durable production writes: one transaction containing 50 pages is not 50 independent commits with separate durability acknowledgments, conflict boundaries, or failure isolation.
- **`68/100` client refusals (`32/100` admitted) on Unix socket transport:** Over 15 s on a 10k-page synthetic corpus with 100 simultaneous persistent Unix-domain-socket clients (85% read / 15% write mix, 30% traffic on 20 hot slugs), exactly **`32/100`** clients were admitted (`32,079` completed) and **`68/100`** were refused on request #1 (`16,116` rejected with `owner_unavailable: "owner worker pool saturated"`, `queued = 0`, `timed_out = 0`). In connect-per-request mode over 60 s, `223,360 / 289,180` requests (`77.24%`) hit the same rejection. This directly reflects the 32-slot socket pool (`mcp.rs#L839-L865`), not proven storage throughput saturation.
- **`1,457 ms` write p99 in an in-process 10k-page mixed probe:** Bypassing the Unix socket pool via in-process `Arc<Brain>` with 100 concurrent threads on the same **10k-page** synthetic corpus (85% read / 15% write, 30% hot-slug skew, 60 s run, `102,150` completed requests = `86,857` reads + `15,293` writes, `0` errors), write latency rose from `1.77 / 3.83 / 4.69 ms` (isolated single-writer p50/p95/p99) to `300.60 / 934.06 /` **`1,457.20 ms`** (`3,347.62 ms` max), while Linux PSS grew `19.77x` (from `21.84 MiB` to `431.81 MiB`). **Caveats:** This ran in-process on a small 10k-page corpus without socket transport (not the 1M-page combined workload), and `auto_compactions_fired = 0` across all `15,293` writes, leaving a single write mutex serializing commits while repeatedly cloning an uncompacted overlay.

## Proposed features and tests

1. **Amortize durable writes.** Compare individual commits and fixed 50-page batches with bounded time/byte coalescing on [redb](https://docs.rs/redb/latest/redb/struct.Database.html). Borrow the shared flush idea from [Postgres WAL](https://www.postgresql.org/docs/current/wal-intro.html). One transaction containing 50 pages is not 50 independent commits. Test conflicts, failed neighbors, retries and crash-before-ack. Measure physical bytes per logical byte and queue delay.
2. **Merge less.** Compare the full BM25 rebuild with [Tantivy-style selective immutable segment merges](https://docs.rs/tantivy/latest/tantivy/indexer/struct.IndexWriter.html). Seal small deltas, merge similarly sized segments off the write path, publish a durable versioned manifest and reclaim only after readers release old snapshots. Bound read fanout, compaction debt and temporary disk use. Replace repeated copying of the growing recent-change overlay with shared immutable blocks.
3. **Schedule requests rather than connections.** Compare the current socket model with Tokio-style multiplexing, fair bounded queues and a fixed execution pool. Test idle connections alongside bursts and sustained mixed traffic. Account separately for every offered, admitted, completed, rejected, cancelled and timed-out request.
4. **Open lazily.** Compare eager `PAGE_META` JSON decoding with compact indexed metadata and demand-paged reads. Measure cold open through the first useful query, including first permission check. Test high-degree graph nodes with indexed edges rather than large serialized lists. Measure retained memory after idle.
5. **Store each mutation once.** Track identity, source, owner, time, supersession and access rules in authoritative transactional state. Derive rebuildable keyword, vector and graph indexes with per-index watermarks. Merge recent committed changes at read time, suppress stale versions and deletions, enforce current permissions before returning evidence. Exercise correction, forgetting, attribution, revocation and derived summaries across users. Rank by meaning, words, relationships, time and salience. Test long and multilingual documents, common terms and paraphrases with judged answers.

## Limitations

- **A million chunks is not a million pages, and a small 100-client run is not the combined workload.** The `1,457 ms` p99 and `68/100` refusal observations ran at 10k pages; the `9,346x` ledger ratio came from a separate 10k-page micro-fixture; none of them tested 100 active agents against a 1M-page corpus simultaneously.
- **Lexical-only exploratory coverage:** Every exploratory probe above exercised keyless BM25, 1-hop links, and `redb` only — zero dense vector storage/ANN search, zero HTTP transport, and no matched PostgreSQL 16 comparator run yet.
- **Unpublished harness:** The scaling, batching, and 100-client probes ran on an unpublished offline harness rather than a committed public benchmark binary, so external readers cannot yet replay those cells directly from `#12087` alone.
- **Retrieval quality and disaster recovery need separate evidence:** Keyword hits on unique tokens cannot establish semantic retrieval quality, and process crash recovery and recovery after total disk loss need separate evidence.

## Resulting product decision

Research only. No default change. Preserve CLI and MCP behavior; try side-by-side migration on disposable brains first. Validate encrypted backups on a clean host, point-in-time restore, explicit loss window and rollback including writes made after migration. No silent loss of history or permissions.

## Evidence that would reverse that decision

These are proposed targets, not measured results. Reversing the decision requires under 250 ms cold open at one million pages, under 100 ms compaction-induced write stall, 100/100 agents admitted with successful work, sustained write p99 under 50 ms, retrieval quality at least equal to PostgreSQL, and zero unauthorized disclosures or acknowledged writes lost after process crashes. Require repeatable end-to-end results before considering a switch.

## Reproducer

- **Reproducible today from public [#12087](https://github.com/garrytan/gbrain/pull/12087) at [`501927be95`](https://github.com/garrytan/gbrain/commit/501927be9581c31da7146457cb4c4a14206adfd6) (requires Rust `1.99+`):**
  ```bash
  cargo test --manifest-path rust-next/Cargo.toml --workspace --locked
  cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked
  ./rust-next/target/release/gbrain-next bench ledger --tier 10k --json
  ```
  For a local Docker PostgreSQL 16 search-outcome baseline already in this repository, see [`scripts/bench/search-outcome-baseline.ts`](../../scripts/bench/search-outcome-baseline.ts).
- **Planned matched single-host & PostgreSQL 16 comparator contract (not yet committed):** Sweep 10k to 1M pages and 1 to 100 agents against tuned Docker PostgreSQL 16 + `pgvector` (and PGLite where supported). Force several merge cycles under steady offered load. Timestamp arrival, durable commit, publication, acknowledgment and first correct read. Report p50/p95/p99 and worst pause, throughput, bytes, RSS/PSS, backlog slope and drain time. Interrupt at publication boundaries, reopen and compare with the acknowledged history. Repeat on held-out workloads and report failed cells.

## Supersedes and next test

Extends the [Rust engine roadmap](../architecture/rust-roadmap.md) without reopening the [shelved PostgreSQL accelerator](2026-12-15-agent-native-rust-design.md). First, run an independent reader and writer across the same compaction threshold in inline and background modes. Separate the triggering call from lock time and other writers' progress. If both modes stall, profile publication, overlay copying and disk contention before replacing storage.
