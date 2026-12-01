# Test suites

Research map for the Rust port. Reference: [garrytan/gbrain](https://github.com/garrytan/gbrain), facts refreshed to master `cc206354a3` (2026-11-29, VERSION `0.60.786.0`). All paths are relative to that repo root, and every `path:line` cite points at that commit. Counts come from scripted scans (`rg`, `find`, `wc`, `du`, `git ls-tree`, and a short Python script). The exact commands are in "How the counts were made" below. The regex counts are heuristics and are not comparable with the counts in earlier versions of this map. Statements were checked in the repo unless marked "(unverified)" or "measured". No test suite or `cargo` command was run to write this map. The "Measured" section in Part A keeps timings from an earlier session and says which commit they came from.

Related maps: [background-jobs.md](./background-jobs.md), [subsystems.md](./subsystems.md) and [storage-engine.md](./storage-engine.md).

## At a glance

| Measure | Value |
|---|---|
| Test framework | Bun-native `bun:test`, always launched through runner scripts in `scripts/` (`package.json:68`) |
| Rust tests | Cargo tests in `rust/` (2,276 `#[test]` lines across 3 workspace crates, counted not run), plus Bun-side Rust surfaces: 61 parity files in `test/engine-parity/`, 40 `test/rust-*.test.ts` files, 40 `test/shadow-*.test.ts` files and 16 `test/e2e/shadow-*.test.ts` files. See Part D |
| Unit and integration files (`test/**` minus e2e and live) | 6,281 (492 serial, 64 slow); 5,253 sit directly in `test/` |
| E2E files (`test/e2e/`) | 1,005 `*.test.ts` files, 2 of them `*.live.test.ts` (557 match `-postgres`, 37 match `-pglite`, 412 carry neither suffix, one file matches both suffix patterns); 428 mention `DATABASE_URL` |
| Live (paid provider) files | 3 (`*.live.test.ts`), opt-in only |
| Helpers / fixtures | 361 entries in `test/helpers/` (349 modules and 12 self-tests); 1,287 tracked fixture files (15.3 MiB of blobs) in `test/fixtures/`. A 52 MB `test/fixtures/pglite-snapshot.tar` is a git-ignored build product, not a tracked fixture |
| Other | `tests/heavy/` ops shell scripts, `tests/docker/` offline bootstrap e2e, `admin/` Playwright, `spec/tla/` TLA+ models, `evals/` (518 files) |
| Engine use | about 70% of unit files mention a DB engine (4,388 files; 2,916 construct `PGLiteEngine` directly); 1,060 run dual-arm via `testBackends()` (PGLite always, Postgres when `DATABASE_URL` is set); the Rust arm is a third, opt-in arm used by the 61 `test/engine-parity/` files |
| Pure-logic candidates | about 959 unit files match none of the engine, spawn, MCP, filesystem or network patterns (a loose estimate) |
| Black-box surfaces | 437 unit files and 62 e2e files reference a CLI spawn helper; 128 unit files use MCP helpers (stdio or HTTP) |
| API keys | keyless by default: `bunfig.toml` preloads strip provider keys, and `ai-tripwire` and `no-network-preload` record outbound calls; 71 e2e files mention an `_API_KEY` name |
| CI | 31 workflows. A pull request runs the cheap tier of `test.yml`, and `rust-engine.yml` when Rust paths change. The full suite (46 unit shards in 23 jobs, 4 serial shards, slow lanes, full E2E) runs on push to master, in the merge queue, nightly and on dispatch |
| Run time | Recorded: mined weights total about 24,330 s over 5,735 unit files (about 529 s per shard at 46 shards, a derived figure); serial weights total 6,540 s over 490 files. Measured (earlier commit): 10 sampled unit files 0.16-23.4 s each. The full suite was not run for this map |
| Contract inventory | `docs/contracts/public-surface.json`: 252 CLI commands, 661 CLI flags, 205 MCP tools, 960 MCP params, 543 config keys, 873 exit-code keys, 4 JSON fields |

## How the counts were made

All commands run from the repo root at `cc206354a3`. The unit set `L` is `find test -name '*.test.ts' -not -path 'test/e2e/*' -not -path 'test/live/*'`.

- File counts use `find test -name '*.test.ts' ...`. Serial uses `-name '*.serial.test.ts'` and slow uses `-name '*.slow.test.ts'`. E2E uses `find test/e2e -name '*.test.ts'`.
- Flag counts use `rg -l -e '<regex>'` over `L`. The regexes are heuristics. A file counts once however many times it matches.
  - Engine mention: `rg -li 'pglite|postgres'`.
  - CLI spawn: `runCli|runGbrain|cli-spawn|src/cli\.ts|bin/gbrain|CLI_PATH|cliPath|CLI =|spawnCli`.
  - MCP: `McpSession|mcp-stdio|tools/list|serveMcp|StdioClientTransport|StreamableHTTPClientTransport|live-mcp-servers|handleToolCall|mcp-client`.
  - Spawn any: `Bun\.spawn|spawnSync|execFile|execSync|child_process`.
  - Pure candidates are the file count minus the files that match any of the engine, spawn and MCP patterns above plus `mkdtemp|fetch\(|Bun\.serve|node:net|node:http|runCli|managedBrain|BrainEngine`.
- Per-subsystem counts come from a Python script. It reads every `import`, `from` and `require` that points into `src/`, names an area (`core/<dir>`, `commands/<name>` or the first path segment), and assigns the file to the area it imports most often (ties go to the alphabetically first area). A file with no `src/` import goes to its directory.
- Fixture counts and sizes use `git ls-tree -r -l cc206354a3 test/fixtures` (blob bytes, so a git-ignored build product does not count).
- Rust test counts use `rg -c '#\[(tokio::)?test\b'` per crate. They count test attributes in the source and do not say how many pass.
- The workflow, job, cron and secret facts come from reading each file and from `yaml.safe_load` over `.github/workflows/*.yml`.

## Recommended parity strategy (summary)

1. **Do not port the 6,281 unit and 1,005 E2E TypeScript test files one by one.** Most are tied to PGLite or Postgres internals.
2. **Use the parity harness that exists.** `test/engine-parity/harness.ts` runs one scenario on every arm and compares the observable results, and `GBRAIN_TEST_RUST_ARM=1` adds the Rust engine as an arm (`test/engine-parity/harness.ts:298-300`). The `rust-engine.yml` workflow already runs every parity file with that arm, so new Rust members are compared against PGLite per method. See Part D.
3. **Tier 1 (about 80-100 files): run unchanged as black-box tests against a Rust-backed CLI.** CLI help and goldens, MCP stdio `tools/list` and tool calls, `serve-http-*` routes and OAuth, markdown import and export round-trips. `test/rust-cli-parity.serial.test.ts` already does this in one file by running the same read commands on a PGLite brain and a brain whose config says `engine: 'rust'`. The `test/helpers/cli-spawn.ts` seam `_setSpawnTarget()` (line 73) can swap the command prefix for other files. No `GBRAIN_PARITY_BIN` variable exists in the repo.
4. **Surface-coverage gate:** one test that checks every entry in `public-surface.json` against `--help`, `tools/list`, and config keys, giving a parity percentage.
5. **Tier 2 (an estimated 150-200 files): port the logic tests to Rust unit tests.** Slugify, markdown and frontmatter parsing, fence round-trips, link extraction, chunkers, CJK word counting, RRF and cosine math, sink matching. The `rust/` crates already hold 2,276 `#[test]` lines, and `rust/crates/gbrain-store/tests/fixtures/` holds shared goldens.
6. **Tier 3: do not port.** SQL-text goldens, migration history, Postgres pooling and lock tests, PGLite WAL and repair, live-provider tests.
7. **Reuse fixtures, not test code:** `test/fixtures/goldens/`, `agent-contract/`, `cli-contract/`, `ranking-shapes/`, `bootstrap-corpus/`, `rust-cli-parity-brain/`, and the JSONL eval sets. The gbrain-evals repo (mapped separately) is the retrieval-quality oracle.

## Top parity risks (consolidated)

1. **Test isolation lives in preloads.** Scrubbed env, per-run `GBRAIN_HOME`, stripped provider keys, hermetic git, audit and sync-failure redirection, and a live-telemetry block. A Rust harness must set the same isolation or tests touch the operator's real home.
2. **Golden files pin exact text.** `goldens/doctor`, `goldens/cli`, `goldens/catalog` compare after named normalizers. Postgres-only checks in `doctor --json` will never match an embedded store byte for byte. They must be normalized out or split by backend.
3. **Search ordering.** `ts_rank` and `websearch_to_tsquery` semantics and HNSW approximation are not reproducible exactly. The parity harness already names one normalizer for this, `ranking-order-and-score`, and the register of expected divergences holds no rows yet (`test/engine-parity/rust-arm.ts:98`, `test/rust-expected-divergence/search.tsv`).
4. **Markdown bytes are the brain format.** Frontmatter key order, fence markers, line endings, and trailing newlines must match exactly. Normalizers must not hide them.
5. **Dual-arm assumption.** 1,060 files call `testBackends()` and assume two engines with identical behavior. The Rust arm is separate. It joins only when a file calls `parityArms` and the flag is set.
6. **Crash, lock, and upgrade tests depend on PGLite internals.** They use crash workers, lock-process harnesses and `pglite-upgrade-replay/brain.tar.gz`. The Rust crates carry their own crash simulation (`rust/crates/gbrain-store/tests/sim.rs`), but the TypeScript crash scenarios have no Rust counterpart yet.
7. **Capability refusal counts as a pass.** A Rust arm case that ends on the typed `engine_capability_missing` refusal passes. A high pass rate can hide a small served surface. The coverage list shows which members are served and which refuse (`test/engine-parity/coverage.tsv:1-9`).
8. **Stale reference checkout.** In an earlier session, a reference `node_modules` was out of sync with `bun.lock` (js-yaml 3.14.2 against 4.3.2; `detect-libc` missing), which broke test files that import `data-frontmatter.ts`. CI pins Bun 1.4.4 (`package.json:268` requires `>=1.4.4`).

## Open questions for the maintainer (consolidated)

1. **Parity approach:** is the engine-parity harness plus the CLI parity file the main gate for Rust, with a black-box contract suite (Tier 1, surface gate, shared goldens) added, and Tier 2 ported as Rust unit tests? Or is a broader file-by-file port wanted?
2. **Byte-identical or shape-stable:** must `doctor --json` and CLI help be byte-identical after normalization, or is shape-level parity enough for v1?
3. **Init command:** does the Rust binary keep `gbrain init --pglite` (or accept it as an alias for the embedded store)? Tier 1 tests start from it. The Rust engine today is a config value (`engine: 'rust'`), not a separate binary.
4. **MCP HTTP scope:** is `serve --http` with OAuth and member tokens in v1? About 20 Tier 1 files depend on it.
5. **Fixtures:** the Rust code lives in gbrain (plan decision D1), so the Rust tests can read the corpora (goldens, contracts, ranking shapes, eval JSONL) in `test/fixtures/` in place. Which corpora does the Rust arm read, and does it need its own copies of any?
6. **Postgres-only lanes:** PgBouncer, Supavisor, pg15, and pg_upgrade matrices exist only to test Postgres. Confirm they are out of scope for an embedded-storage port.
7. **Existing brains:** is reading an existing PGLite data directory in scope? That decides whether the upgrade-replay fixture is an input or dropped.
8. **Rust unit-arm list:** `rust-engine.yml` names `test/rust-unit-arms.txt` and `scripts/rust-unit-arms.ts` in its path lists and says in its header that they arrive later, and neither file exists. Will a Rust arm be added to the unit lane (as `test/postgres-unit-arms.txt` does for Postgres), or stay confined to `test/engine-parity/` and the named files?

---

## Part A. Test infrastructure, runners, and CI

Reference: `garrytan/gbrain` at master `cc206354a3` (VERSION `0.60.786.0`). Everything below was read from the repo unless marked "measured" (timed in a scratch copy, at an earlier commit) or "(unverified)".

### Summary

- Tests are Bun-native (`bun test`, bun:test). Lanes are selected by filename suffix: `*.test.ts` (parallel unit), `*.serial.test.ts` (one process per file), `*.slow.test.ts` (cold paths), `test/e2e/*.test.ts` (real Postgres), `*.live.test.ts` (paid providers), `tests/heavy/*.sh` (ops-shape shell scripts), `admin/e2e/*.pw.ts` (Playwright).
- The `bun test` invocation is always wrapped by a runner script. Runners unset `DATABASE_URL`, `GBRAIN_HOME`, and `SHARD` before starting, and then fan out.
- PGLite is the default test engine. Postgres is only exercised by E2E, by lanes that set `DATABASE_URL`, and by heavy scripts. The Rust engine is exercised only through the opt-in arm and the named Rust files, and needs the addon that `bun run rust:build` writes.
- 31 workflows in `.github/workflows/`. `test.yml` is the main gate, but a pull request runs only its cheap tier. The full suite runs on push to master, in the merge queue, on the nightly schedule and on dispatch. `rust-engine.yml` is a separate, path-filtered gate for the Rust engine.
- A 10-file sample of small unit files, measured at an earlier commit, passes in 0.16 to 23.4 s wall each, with Bun startup included.

### package.json test scripts

`package.json` has 161 scripts, 109 of them `check:*`.

| Script | Calls | What it does |
|---|---|---|
| `test` | `scripts/run-unit-parallel.sh` (`package.json:68`) | Parallel unit loop, then serial pass. Excludes `*.slow`, `*.serial`, `test/e2e/*` from the parallel loop. |
| `test:serial` | `scripts/run-serial-tests.sh` | `*.serial.test.ts` only, pooled. |
| `test:slow` | `scripts/run-slow-tests.sh` | `*.slow.test.ts` only, one `bun test --timeout=120000` process. |
| `test:e2e` | `scripts/run-e2e.sh` | Real-Postgres lane. Needs `DATABASE_URL`. |
| `test:heavy` | `scripts/run-heavy.sh` | Runs each `tests/heavy/*.sh` (not `_`-prefixed) sequentially. |
| `test:admin` | `playwright test --config admin/playwright.config.ts` | Browser suite. |
| `test:full` | `verify`, then the unit runner, then `test:slow`, then E2E only if `DATABASE_URL` is set (`package.json:71`) | Prints a skip notice otherwise. |
| `verify` | `scripts/run-verify-parallel.sh` | Guard battery. |
| `rust:build` | `bun rust/scripts/build.ts` (`package.json:52`) | Builds the Rust napi addon. Needs a Rust toolchain. Not part of `build`. |
| `build`, `build:all` | `bun build --compile ... src/cli.ts src/core/skills/resolver/hook-worker.ts` | Compiles the CLI and the resolver hook worker. They need no Rust. |
| `ci:local` / `ci:local:diff` | `scripts/ci-local.sh` (`--diff` = doc-only fast path) | Full gate in Docker via `docker-compose.ci.yml`. |
| `ci:ubicloud` / `:diff` | `scripts/ci-ubicloud.ts` | Same lanes on ephemeral Ubicloud VMs. |
| `ci:select-e2e` | `bun run scripts/select-e2e.ts` (`package.json:115`) | Chooses the E2E files a diff needs. |
| `test:compile-smoke` | `bun test test/binary-self-update-compiled.serial.test.ts` | Needs a real compiled binary. |
| `test:convergence` | `GBRAIN_TEST_CONVERGENCE=1 bun --no-env-file test --timeout=3600000 test/sync-convergence.serial.test.ts` | 1 h per-test timeout. |
| `test:busy-agent` | `GBRAIN_TEST_BUSY_AGENT=1 bun --no-env-file test --timeout=3600000 test/busy-agent-soak.serial.test.ts` | 1 h timeout. |
| `test:stress` | `bun run scripts/stress/run.ts` (`package.json:103`) | Stress harness. |
| `test:scale` | `bun scripts/scale/run.ts` (`package.json:104`) | Scale tier (`scale-tier.yml`). |
| `test:tla` | `scripts/spec/tlc.sh`, then `scripts/spec/mutants.ts` (drain-lease, refresh-barrier) (`package.json:110`) | TLA+ model checks. |
| `test:agent-voice` | `scripts/test-agent-voice.sh` | Installs pinned vitest and ws into a temp prefix, then runs the recipe's unit suite. |
| `test:profile` | `scripts/profile-tests.sh` | Reads a captured `bun test` log on stdin and prints the slowest tests. |
| `typecheck` | `tsc --noEmit --incremental` with 8 GB heap | Separate from tests. |
| `bench:efficiency`, `bench:parity` | `scripts/bench/...` | Benchmarks, not tests. |

`stress`, `scale`, `tla`, `convergence`, `busy-agent`, `compile-smoke`, and `agent-voice` are not in the default PR path. The `verify` battery runs the subset listed in the `CHECKS` array of `scripts/run-verify-parallel.sh`, which is not the full list of `check:*` scripts.

### Runners and sharding

**`scripts/run-unit-parallel.sh`** (988 lines)

- Sources `scripts/lib/test-env.sh`, then runs `ensure_pglite_snapshot` before fan-out (line 82), so shards inherit a built schema snapshot.
- Shard count defaults to `detect_cpus`, is clamped to 4 unless `--shards` or `SHARDS` is set, and is capped at 8 overall (lines 101-111).
- Memory-adaptive: budget is available memory minus 4 GB, divided by `GBRAIN_TEST_MEM_PER_FILE_MB` (default 1536, line 149). Concurrency is reduced to fit. `GBRAIN_TEST_NO_MEM_ADAPT=1` disables this.
- Each shard runs `scripts/run-unit-shard.sh` under `timeout` with `GBRAIN_TEST_SHARD_TIMEOUT` (default 3000 s) and a `GBRAIN_TEST_SHARD_KILL_AFTER` grace (default 30 s, lines 132-133).
- After the parallel pass, the serial pass runs (`scripts/run-serial-tests.sh`).
- Rescue lane: failures that carry a PGLite WASM OOM signature, or shards killed externally, are re-run serially. Plain assertion failures are never rescued. `GBRAIN_TEST_NO_OOM_FALLBACK=1` disables this (lines 682, 695).
- `extract_failure_blocks` (line 384) prints the failure context above each `(fail)` line in the summary.
- Output: `.context/test-failures.log`, `.context/test-summary.txt`, `.context/test-shards/`, `.context/test-receipts/`.

**`scripts/run-unit-shard.sh`** (184 lines) is the local shard runner.

- Discovers `find test -name '*.test.ts'` minus `test/e2e/*`, `*.slow.test.ts`, and `*.serial.test.ts` (line 63).
- Partitions by `SHARD=N/M` through `scripts/sharding.ts` (line 76). Partitioning is longest-processing-time-first bin-packing over measured per-file weights in `scripts/test-weights.json`. Unweighted files fall back to the corpus p75.
- Runs one `bun test` per file (`GROUP_SIZE=1`, line 118), with `--timeout=60000` times `GBRAIN_TEST_TIMEOUT_MULTIPLIER` (default 1).
- Parses bun's summary and fails the group if the file census does not match.

**`scripts/test-shard.sh`** (188 lines) is the CI shard runner, and it differs from the local runner.

- It discovers `find test evals -name '*.test.ts'` and drops `*.serial.test.ts`, `test/e2e/*`, and six named slow files: `entity-resolve-perf`, `entity-card-perf`, `eval-brainbench-e2e`, `export-scale`, `enrich-owner-contact-perf` and `reconcile-crash-*` (lines 89-96). Other `*.slow.test.ts` files and the `evals/` test file stay in the unit shards. By `find`, that set is 5,782 files.
- It partitions with `scripts/sharding.ts ... --spread-memory-heavy` (line 107), which spreads the twelve `MEMORY_HEAVY_UNIT_FILES` over the runners first (`scripts/sharding.ts:92`).
- It runs one `bun test --timeout=60000 --max-concurrency=${GBRAIN_TEST_MAX_CONCURRENCY:-4}` over all the shard's files (line 176), not one process per file.

**`scripts/test-shard-pack.sh <total> <shard...>`** (77 lines) runs several shard indices concurrently on one runner. It needs `GBRAIN_SHARD_PACK_DIR` (line 28) and calls `scripts/test-shard.sh` per shard (line 49).

**Sharding constants** (`scripts/sharding.ts`):

- `UNIT_SHARDS = 46` (line 61) and `UNIT_SHARDS_PER_JOB = 2` (line 63).
- `UNIT_JOB_TIMEOUT_MS` is 22 minutes (line 65), `UNIT_SETUP_ALLOWANCE_MS` is 60 s (line 67), and `UNIT_SHARD_BUDGET_MS = (UNIT_JOB_TIMEOUT_MS - UNIT_SETUP_ALLOWANCE_MS - 60_000) / 2` (line 74), which is 600 s.
- `test/scripts/unit-shard-budget.test.ts` pins `test.yml` and the `e2e.yml` coverage matrix to these values (comment at lines 56-60).

**`scripts/run-serial-tests.sh`** (507 lines)

- Runs all `*.serial.test.ts` files. `scripts/serial-files.tsv` has 493 non-comment rows, one of which is the `path` header row. The other 492 rows (class and reason per file) match the 492 non-E2E `*.serial.test.ts` files. The 27 serial E2E files are not in it.
- Four files are "exclusive". They run alone, one after another once the pool is done, and only when the shard number is 1 (`run-serial-tests.sh:95-120`, `:146`, `:164`, `:363`): `test/autopilot-launchd-lifecycle.serial.test.ts`, `test/brain-durability-hook.serial.test.ts`, `test/brain-repo-durability.serial.test.ts` and `test/bootstrap-hook-under-serve.serial.test.ts`.
- Each file runs in its own `bun test --max-concurrency=1 --timeout=120000` process (line 335). The pool is `GBRAIN_SERIAL_POOL` when set, and otherwise `min(detect_cpus, 4)`, lowered to fit memory (`GBRAIN_TEST_MEM_PER_FILE_MB`, default 1536, with a 4 GB reserve) unless `GBRAIN_TEST_NO_MEM_ADAPT=1`. The memory clamp is skipped when `GBRAIN_SERIAL_POOL` is set (lines 185-199). Files are ordered heaviest first from `scripts/serial-weights.json`.

**`scripts/run-slow-tests.sh`** (81 lines): one `bun test --timeout=120000` over the 64 `*.slow.test.ts` files (line 79). `test/entity-card-perf.slow.test.ts` is the one exclusive file (line 35).

**`scripts/run-e2e.sh`** (639 lines)

- Forces `GBRAIN_TEST_ALLOW_DATABASE_URL=1` and `GBRAIN_TEST_KEEP_PROVIDER_KEYS=1` (lines 65, 70), then scrubs every `CONDUCTOR_`, `MCP_`, `OPENCLAW_`, `HERMES_`, `GROK_`, `OPENCODE_`, and `GBRAIN_` variable except an allow-list (around line 154).
- Gives each file its own `HOME` and `GBRAIN_HOME` under `mktemp -d`, removed by an EXIT trap.
- Skips the entries of `scripts/e2e-live-key-only.txt` from the default glob (line 188). The file lists four files, which are the two OpenRouter replay files and the two Voyage files `voyage-multimodal` and `voyage-rerank-live`.
- With `SHARD=N/M`, uses `scripts/e2e-weights.json` (line 205). That file has 992 entries.
- The backend matrix reads `scripts/e2e-backend-matrix.txt` (77 lines, line 271) and runs each listed file a second time through PgBouncer or Supavisor (`GBRAIN_PGBOUNCER_URL`, `GBRAIN_PGBOUNCER_E2E_URL`, `GBRAIN_SUPAVISOR_URL`).

**`scripts/run-heavy.sh`** (86 lines): discovers `tests/heavy/*.sh` at the top level only, skips `_`-prefixed helpers (line 35), runs each in lexical order, and fails on the first non-zero exit. It sources `tests/heavy/_db_floor.sh` (line 24).

**`scripts/ci-local.sh`** (333 lines): host gitleaks, frozen install, guards and typecheck, serial and slow lanes, then four unit and E2E shards in Docker via `docker-compose.ci.yml`.

**Executed-test receipts.** With `GBRAIN_TEST_RECEIPT_DIR` set, every Bun invocation a runner makes writes a receipt that names the lane, the shard, the arm and the files it was assigned (`docs/TESTING.md:125-170`). `scripts/run-with-receipt.sh <lane> <tag> -- bun test ...` (64 lines) wraps bare `bun test` CI steps. `scripts/require-executed-tests.ts <dir> <lane>` (49 lines) fails a lane that ran no test. The Rust workflow uses both for every lane whose addon-dependent tests could skip.

### bunfig.toml and preloads

`bunfig.toml`:

- `[test] timeout = 60_000` (line 10). The file comments say Bun 1.4.2 ignores this value, so every runner passes `--timeout` itself. A plain `bun test` run still uses the 5 s default (the comment), so direct invocations need `--timeout=60000`.
- The `preload` array (line 67) has ten entries, in this order:

| Preload (`test/helpers/...`) | Purpose |
|---|---|
| `database-url-guard-preload.ts` | Refuses to start if `DATABASE_URL` is ambient without `GBRAIN_TEST_ALLOW_DATABASE_URL=1` (#3485). |
| `operator-env-preload.ts` | Drops ambient `CONDUCTOR_`, `MCP_`, `OPENCLAW_`, and `GBRAIN_` config overrides. Keeps `GBRAIN_TEST_*`, `GBRAIN_CI_*`, `GBRAIN_E2E_*`, `GBRAIN_REAL_*`, `GBRAIN_HOME` and `GBRAIN_DATABASE_URL`. It strips `GBRAIN_RUST_ENGINE_ADDON`, so the Rust arm reads `GBRAIN_TEST_RUST_ENGINE_ADDON` instead (`test/engine-parity/rust-arm.ts:44-49`). |
| `provider-keys-preload.ts` | Strips `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` so model routing matches keyless CI. |
| `real-home-guard-preload.ts` | Guards against writes to the real home directory. |
| `legacy-embedding-preload.ts` | Pins gateway defaults to legacy OpenAI/1536 for hardcoded fixtures. |
| `audit-dir-preload.ts` | Redirects `GBRAIN_AUDIT_DIR` to scratch. |
| `sync-failures-preload.ts` | Redirects the sync failure ledger to scratch. |
| `gbrain-home-preload.ts` | Points `GBRAIN_HOME` at per-run scratch. |
| `git-hermetic-preload.ts` | Sets `commit.gpgsign=false` and `tag.gpgsign=false` via `GIT_CONFIG_COUNT` and drops the repository-locating variables. |
| `telemetry-block-preload.ts` | Sets `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY=1`, so no test can send live telemetry. |

Other preload files in `test/helpers/` are not global: `fixed-clock-preload.ts`, `graduation-hooks-preload.ts`, `hermetic-preload.ts`, `no-network-preload.ts`, `pglite-sql-fault-preload.ts` and `sync-watchdog-order-preload.ts`. Test files or runners name them where they need them.

### Serial vs parallel separation

- The filename suffix decides the lane. `run-unit-parallel.sh` excludes `*.serial` and `*.slow` from its parallel loop. `run-serial-tests.sh` runs only `*.serial`. Counts (my `find`): 6,281 unit `*.test.ts`, 492 serial, 64 slow, 1,005 E2E (2 live), 3 live in all. The top-level `test/` holds 5,253 of the unit files.
- The docs say serial exists because `--max-concurrency=1` in a shared process leaks `mock.module` through the module registry (`docs/TESTING.md`, "File taxonomy", line 1216).
- `scripts/serial-files.tsv` gives each serial file a class (R1 for process-level state such as HOME or PATH mutation, R2 for `mock.module` replacement) and a reason.

### test/helpers conventions

- 361 entries in `test/helpers/`: 349 modules and 12 `*.test.ts` self-tests. They include the preloads above, `wait-for.ts`, `db-guard.ts`, `cli-spawn.ts`, `fake-postgres-sql.ts`, and many `*-fixture.ts`, `*-scenarios.ts`, and `*-cases.ts` modules (50 files match `cases` or `scenarios`).
- `docs/TESTING.md` "E2E test DB lifecycle" (line 1536): `setupDB()` clears rows but keeps the physical schema. Fixed legacy-width vectors use `setupLegacyEmbeddingDB()`.
- Tests that need a real CLI spawn it through helpers (`cli-spawn.ts`).
- Lint rules (`scripts/check-test-*.sh`): test names must be real, fragment reads are restricted, env opt-ins are checked, isolation is enforced (`check-test-isolation.allowlist`), and placeholder assertions are banned. New test files pass the "authoring gate" described at `docs/TESTING.md:311`.

### Env flags

| Flag | Effect |
|---|---|
| `DATABASE_URL`, `GBRAIN_DATABASE_URL` | Postgres target. Unit and serial runners unset them. E2E keeps them. |
| `GBRAIN_TEST_ALLOW_DATABASE_URL=1` | Lets the DB guard pass. Set by `run-e2e.sh` and by the Rust shadow-follow job. |
| `GBRAIN_TEST_KEEP_PROVIDER_KEYS=1` | Keeps provider keys. Set by `run-e2e.sh`. |
| `GBRAIN_TEST_DB` | Explicit schema-reset opt-in for service hosts. |
| `GBRAIN_TEST_MAX_CONCURRENCY`, `GBRAIN_TEST_MEM_PER_FILE_MB`, `GBRAIN_TEST_NO_MEM_ADAPT` | Unit-runner concurrency and memory. |
| `GBRAIN_TEST_SHARD_TIMEOUT`, `GBRAIN_TEST_SHARD_KILL_AFTER`, `GBRAIN_TEST_NO_OOM_FALLBACK` | Unit shard timeout and rescue. |
| `GBRAIN_TEST_TIMEOUT_MULTIPLIER`, `GBRAIN_TEST_WAIT_MULTIPLIER`, `GBRAIN_TEST_PERF_BUDGET_MULTIPLIER` | Scale timeouts and perf budgets. |
| `GBRAIN_TEST_RECEIPT_DIR`, `GBRAIN_TEST_RECEIPT_LANE` | Executed-test receipts (`scripts/lib/test-env.sh`, `docs/TESTING.md:125-170`). |
| `GBRAIN_NO_SNAPSHOT`, `GBRAIN_PGLITE_SNAPSHOT`, `GBRAIN_TEST_DEFAULT_SNAPSHOT` | PGLite schema snapshot control. |
| `GBRAIN_CI_DISABLE_TEST_ENV_FILE` | Blocks `.env.testing`; set in `docker-compose.ci.yml`. |
| `GBRAIN_TEST_UPDATE_GOLDENS` | Rewrites golden files (`test/helpers/golden.ts:11`). |
| `GBRAIN_TEST_CONVERGENCE`, `GBRAIN_TEST_BUSY_AGENT`, `GBRAIN_TEST_REQUIRE_COMPILE` | Opt-ins for the long lanes. |
| `GBRAIN_TEST_RUST_ARM=1` | Adds the Rust engine as an arm to every `test/engine-parity/` file (`test/engine-parity/rust-arm.ts:25`). With the flag set and no addon the run fails. |
| `GBRAIN_TEST_RUST_ENGINE_ADDON` | Path of the addon file for the Rust arm. Default is `rust/target/addon/gbrain_engine.<target>.node` (`rust-arm.ts:48-51`). |
| `GBRAIN_TEST_RUST_ADDON_REQUIRED=1`, `GBRAIN_TEST_REQUIRE_RUST_ADDON=1` | Two names for "a missing addon is an error, not a skip". Different test files read different names, and CI sets the one each file reads (`.github/workflows/rust-engine.yml:315` sets the first, `:336` the second). |

### Postgres service images and compose files

- `docker-compose.test.yml`: one `pgvector/pgvector:pg16` service on `127.0.0.1:5434` (lines 3-9), database `gbrain_test`, user and password `postgres`.
- `docker-compose.ci.yml` (local CI):
  - four `pgvector/pgvector:pg16` services with `shm_size: 1g`, on host ports 5434 to 5437 (`GBRAIN_CI_PG_PORT*`, lines 29-87);
  - `edoburu/pgbouncer:latest` in transaction pooling, fronting `postgres-1` on port 6543 (lines 105-125);
  - a `runner` service on `oven/bun:${GBRAIN_CI_BUN_TAG:-1.4.4}` (line 132), bind-mounting the repo, with `stop_grace_period: 600s`.
- Comment in the file: 4 DBs remove the TRUNCATE race between E2E files. The compose file estimates about 6 min sequential against 1.5 to 2 min sharded on a 16-core host (unverified).
- `tests/docker/Dockerfile` builds from a `BUN_IMAGE` build argument plus git and ca-certificates. `bootstrap-e2e.sh` runs the container with `--network none --read-only --cap-drop ALL --tmpfs /tmp`. `bootstrap-e2e-inner.sh` runs a scripted interview, confirm, render, a fake-gh repo phase, an ABORT_AFTER kill with status resume, and a keyless verify on a temp PGLite brain. `heavy-tests.yml` runs it (line 112). Docker is not started here.
- The Rust Postgres arm uses a `pgvector/pgvector:pg16` service in the `shadow-follow` job only (`rust-engine.yml:436-530`).

### tests/heavy and test/postgres-unit-arms.txt

- `tests/heavy/README.md`: ops-shape scripts costing more than about 30 s, needing real Postgres, spawning multiple processes, or measuring RSS, latency, or lock contention. Not in default `bun test`. Scripts must source `tests/heavy/_db_floor.sh`, which refuses a DB name without a "test" segment unless `GBRAIN_E2E_ALLOW_DB` names it exactly.
- Top-level scripts: `pg_upgrade_matrix.sh`, `measure_rss.sh` (budget in `rss-baseline.json`), `read_latency_under_sync.sh`, `sync_lock_regression.sh`, `sync_timeout_rescue.sh`, `graduation_10k.sh`, `frontmatter_scan_wallclock.sh`. Helpers with `_` prefix: `_build_legacy_fixtures.sh`, `_db_floor.sh`, `_measure_rss_workload.ts`, `_read_latency_workload.ts`, `_sync_timeout_rescue_workload.ts`. `tests/` holds 20 files in all.
- Fixtures: `tests/heavy/fixtures/down-mutate-pre-v0.13.sql` and `down-mutate-pre-v0.18.sql`.
- `test/postgres-unit-arms.txt`: 994 lines, 981 non-comment rows. One repo-relative test path per line. Each row is a unit-lane suite whose Postgres arm runs only when `DATABASE_URL` is set. Consumers: `scripts/postgres-unit-arms.ts` (one Bun process per file), `persistence-validation.yml` (`unit-postgres-arms`, 32 shards, `persistence-validation.yml:265-273`), and `test.yml` `race-hunt`. `scripts/check-postgres-lane-coverage.ts` verifies each row is gated.
- No Rust counterpart exists. `rust-engine.yml` names `test/rust-unit-arms.txt` and `scripts/rust-unit-arms.ts` in its `pull_request` and `push` path lists (`rust-engine.yml:69-70`, `:100-101`), and its header comment (lines 28-30) says they arrive in a later change. Neither file exists at this commit.

### Workflows (31 files in `.github/workflows/`)

Triggers are abbreviated. Runner labels are Ubicloud unless noted. Timeouts are the job-level `timeout-minutes` where read. "PR" means `pull_request`.

| Workflow | Trigger | What it runs | Services and images | Secrets | OS / runner | Timeout |
|---|---|---|---|---|---|---|
| `test.yml` (Test) | push master, PR, merge_group, cron `23 7 * * *` (line 13), dispatch (`native_only`, `race_hunt`, `stress_files`, `stress_base`, `stress_head`) | 27 jobs. Planning: `dynamic-ci`, `changes`. Checks: gitleaks, security-regressions, dependency-audit, verify, typecheck, `enumeration-census-tests` (PR only). Full lanes: `serial-tests` (4 shards), `slow-brainbench-e2e`, `brainbench`, `slow-entity-resolve-perf`, `test` (23 jobs, 46 shards), `coverage-report`, `admin-browser`, `shared-skills-compatibility`. Called: `native-locks`, `persistence-validation`, `stress-changed-tests`, `race-hunt`. Status: `executed-receipts`, `test-status`, `full-suite`, `unit-suite-gate`, `cheap-tier`, `reused-full-suite`, `native-only-status` | `pgvector/pgvector:pg16` on serial and unit jobs | `TRUNK_API_TOKEN` (dynamic-ci) | 2 to 8 vCPU Ubicloud; security-regressions matrix ubuntu, macos-26, windows-latest | Unit 22 min, serial 25, verify 12, typecheck 21, census 15, gitleaks 10 |
| `e2e.yml` (E2E Tests) | push master, merge_group, cron `0 6 * * *` (line 14), dispatch (`full_corpus`, `order_hunt`, `order_seed`). No PR trigger | `jsonb-parity`, `prepare-e2e` and `selected-e2e` (diff-selected), `tier1`, `tier1-graduation`, `tier1-backend-matrix`, `postgres15-compat`, `tier2` (keyed), `openclaw-skill-resolver`, `coverage-full-*` (unit, serial, slow, e2e, report), `order-hunt`, status jobs | `pgvector/pgvector:pg16`, `pgvector/pgvector:pg15` (line 706), `edoburu/pgbouncer` | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Ubicloud 2 to 16 vCPU | selected 60, tier1 70, tier1-graduation 45, backend matrix 30, order-hunt 75 |
| `rust-engine.yml` (Rust engine) | PR (path filter), push master (shorter path filter), dispatch, cron `17 7 * * *` (checks only) | `scope`, `checks`, `addon`, `shadow-follow`, `keyword-goldens`, `without-rust`. See Part D | `pgvector/pgvector:pg16` in `shadow-follow` only | none | Ubicloud 2 and 4 vCPU; macos-26 for the macOS addon cell | checks 25, addon 30, shadow-follow 40, keyword-goldens 15, without-rust 20 |
| `heavy-tests.yml` (Heavy Tests) | cron `17 8 * * *`, PR labeled `heavy-tests`, dispatch (`run_grok_door`, `run_opencode_paid`) | `heavy` (`run-heavy.sh`, `bootstrap-e2e.sh`), `real-agent-e2e`, `hermes-door`, `grok-door`, `plugin-doors`, `opencode-door`, `opencode-door-canary` | `pgvector/pgvector:pg16` | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY` | ubicloud-standard-30 (heavy), 16 (real-agent) | heavy 75, real-agent 30, hermes-door 40, grok-door 20, plugin-doors 30 |
| `convergence-nightly.yml` | cron `17 9 * * *`, dispatch seed | Sync convergence (long soak) | `pgvector/pgvector:pg16` and PgBouncer, matrix over bun | none | ubicloud-standard-4 | 330 and 150 min |
| `persistence-validation.yml` | workflow_call, dispatch | `read-performance`, `deployment-matrix` (PgBouncer and RLS), `unit-postgres-arms` (32 shards), `invariants`, `crash-robot`, `reconciliation`, `convergence` | `pgvector/pgvector:pg16`, `edoburu/pgbouncer` | `TRUNK_API_TOKEN` | ubicloud 2, 4 and 8 | 5 to 110 min per job |
| `scale-tier.yml` | PR (opened, synchronize, reopened, labeled), cron `41 8 * * *`, dispatch (`pages`) | `bun run test:scale`, dynamic-ci | `pgvector` pg16 for postgres engine only | `TRUNK_API_TOKEN` | ubicloud 2 and 8 | 5 to 10 min on the planning jobs, 50 min per scale cell (130 at 20,000 pages or more) |
| `stress.yml` | workflow_call (mode `gate` or other) | `plan`, `shards`, `result` | `pgvector/pgvector:pg16` | none | ubicloud 2, 4 | shards 35 (gate) or 65 |
| `native-locks.yml` | workflow_call (scope full, primary or smoke) | `openclaw`, `native`, `heartbeat-finalize`, `windows-backup-console`, `windows-backup-dotnet`, `musl` | `pgvector` pg16 | none | Linux x64 and arm64, macos-26, windows | 5 to 25 min per job (15 on `native` and `musl`) |
| `macos-validation.yml` | cron `41 9 * * *`, PR labeled, dispatch | macOS 26 typecheck and tests | none | none | macos-26, macos-26-intel | 90 and 40 min |
| `apple-helper.yml` | PR (path-gated), push, dispatch | Builds and tests the Swift macOS helper under `apple/helper/`. Not a required check | none | none | macos-26 | 30 min (one job) |
| `upgrade-matrix.yml` | cron `41 6 * * *`, PR, dispatch | Upgrade matrix cells (N-1, N-10, N-50, 30-day) | `pgvector` pg16 for postgres cells | none | ubicloud 2, 4 | cell 40 min |
| `tla-spec.yml` | PR (spec paths), push, cron `40 9 * * *` | TLA+ specs | `pgvector` pg16 | `TRUNK_API_TOKEN` | ubicloud 4 | 60 min |
| `production-soak.yml` | cron `17 6 * * 1`, dispatch | 2-hour soak per cell | none | none | ubicloud 16 | 600 min for the soak cell |
| `sync-freshness-gate.yml` | cron `29 9 * * *`, dispatch | Sync freshness gate | none | none | ubicloud 4 | 60 min (240 when `runs` is set) |
| `stable-daily.yml` | cron `17 5 * * *` and `17 13 * * *`, dispatch dry_run | Stable daily check | none | none | ubuntu-latest | 20 min |
| `promote-stable.yml` | dispatch | Promote version to stable | none | none | ubuntu-latest | 10 min |
| `release.yml` | push master (VERSION path), dispatch (`addon_dry_run`) | `version`, `ci-gate`, `build`, `rust-addon`, `rust-addon-package`, `rust-addon-dry-run-check`, `skill-resolver-bundle`, `release`, `rust-addon-smoke`, `soak`, `publish-template`, `publish-codex-plugin`. See Part D | none in build | `TEMPLATE_REPO_PAT` | ubuntu-latest, macos-26 | ci-gate 120, build 30, rust-addon 45 |
| `eval-gates-pin.yml` | cron `17 */3 * * *`, dispatch | Attaches `gbrain-eval-gates.pin.json` to a release. Only its `publish` job has `contents: write` | none | none | ubuntu-latest | 10 min |
| `full-ci.yml` | PR (labeled, synchronize, reopened) | Dispatches Test and E2E on the head when a maintainer adds the `full-ci` label, then removes the label | none | none | ubicloud 2 | 5 min |
| `harness-check.yml` | PR | `gbrain-check.ts` against a harness image | none | `HARNESS_EVALS_READ_TOKEN` | ubicloud 4 | 45 min |
| `skill-resolver-bench.yml` | PR (resolver paths), dispatch | `bench-skill-resolver.ts` | none | none | ubicloud 2 | 20 min |
| `openclaw-skill-resolver-bench.yml` | dispatch only | A resolver benchmark against OpenClaw. Gates nothing | none | none | ubicloud 4 | 60 min |
| `semgrep.yml` | PR, cron `30 7 * * 1`, dispatch | Semgrep rulesets | `semgrep/semgrep:1.170.0@sha256:...` image | none | ubicloud 4 | 20 min |
| `osv-scanner.yml` | PR (lockfile paths), cron `30 6 * * 1`, dispatch | OSV scanner (upstream reusable) | none | none | upstream | - |
| `actionlint.yml` | push and PR on workflows, dispatch | actionlint | none | none | ubicloud 2 | 5 min |
| `ci-health.yml` | cron `0 10 * * 1`, dispatch | `ci-cost-ledger.ts` report, weekly | none | none | ubicloud 2 | 15 min |
| `nightly-watch.yml` | workflow_run (completed, master) for 16 named workflows including Test, E2E Tests and Rust engine, dispatch (`run_id`) | Evaluates run results and reports | none | none | ubicloud 2 | 5 and 15 min |
| `fix-wave-gate.yml` | pull_request_target (labels) | Fix-wave gate | none | none | ubicloud 2 | 5 min |
| `fix-wave-closeout.yml` | pull_request_target closed | Fix-wave closeout | none | none | ubicloud 2 | 10 min |
| `vorflux-notify.yml` | cron `5,35 * * * *`, PR and review events, workflow_run, dispatch | Sends a notification to an agent hook for pull-request events. It checks out no code | none | `VORFLUX_HOOK_URL` | ubicloud 2 | 5 and 10 min |

Notes:

- Secrets referenced as `secrets.<NAME>` across the workflows: `ANTHROPIC_API_KEY` (14 refs), `OPENAI_API_KEY` (7), `XAI_API_KEY` (4), `TRUNK_API_TOKEN` (5, in `test.yml`, `scale-tier.yml`, `persistence-validation.yml` and `tla-spec.yml`), `HARNESS_EVALS_READ_TOKEN` (2), `VORFLUX_HOOK_URL` (2), `TEMPLATE_REPO_PAT` (1). Only `heavy-tests.yml` and `e2e.yml` use LLM keys. The Rust workflow uses no secret.
- Postgres images: `pgvector/pgvector:pg16` (25 refs in the workflows) and `pgvector/pgvector:pg15` (`e2e.yml:706`, for `scripts/e2e-postgres15.txt`, 29 lines). PgBouncer: `edoburu/pgbouncer:latest` (9 refs across the workflows and the CI compose file). Semgrep is pinned by version and digest (`semgrep.yml:35`).
- Bun versions: 1.4.4 in 92 workflow refs, plus one job on 1.4.3 (`harness-check.yml:98`). Matrices include `bun: ['1.4.4']` (14 refs).
- OS matrix: only `security-regressions` (ubuntu-latest, macos-26, windows-latest), `release.yml` build, `macos-validation.yml`, `apple-helper.yml` and the `addon` macOS cell of `rust-engine.yml` use GitHub-hosted macOS or Windows runners. Everything else is Ubicloud Ubuntu 24.04 (2, 4, 8, 16, or 30 vCPU, plus an arm64 4 vCPU). `docs/TESTING.md:43-82` has the sizing table.
- Crons (all UTC): test 07:23 daily, e2e 06:00 daily, rust-engine 07:17 daily, heavy 08:17, macOS 09:41, convergence 09:17, TLA 09:40, scale 08:41, upgrade 06:41, sync-freshness 09:29, stable-daily 05:17 and 13:17, eval-gates-pin every third hour at minute 17, production-soak Monday 06:17, ci-health Monday 10:00, semgrep Monday 07:30, osv Monday 06:30, vorflux-notify at minutes 5 and 35 of every hour.
- The `test` matrix in `test.yml` (line 1117) is `shards: [[1, 2], [3, 4], ... [45, 46]]`, 23 jobs. Each job runs `test-shard-pack.sh 46 <a> <b>`.
- Weights: `scripts/test-weights.json` has 5,735 entries. Its metadata file records 5,548 measured files in run 45568356657, with later coverage-only additions. `scripts/serial-weights.json` has 490 entries (490 of 490 measured). `scripts/e2e-weights.json` has 992 entries (992 of 992 measured, run 46115553346).

#### Which tier runs on which event

The facts below come from `docs/ci-event-parity.md` ("Classification", "Full CI on pull requests", lines 16-96) and `docs/TESTING.md:83-91`, and from the `if:` lines in `test.yml`.

- **Pull request.** Test runs the cheap tier: `dynamic-ci`, `changes`, `gitleaks`, `security-regressions`, `dependency-audit`, `verify`, `typecheck`, `stress-changed-tests`, `enumeration-census-tests` (2 shards, PR only, `test.yml:674-684`), and the `native-locks` and `persistence-validation` lanes that the diff selects. `serial-tests`, the unit `test` matrix, the slow jobs, `brainbench`, `coverage-report`, `admin-browser` and `shared-skills-compatibility` all carry `github.event_name != 'pull_request'` and are skipped (for example `test.yml:720`, `:824`, `:1071`). The `cheap-tier (full suite not run)` job aggregates the cheap tier (`test.yml:1712`, `scripts/ci-cheap-tier.sh`). E2E does not run on pull requests, because `e2e.yml` has no `pull_request` trigger. `rust-engine.yml` runs when the changed files match its path list.
- **Full suite on a pull request.** A maintainer adds the `full-ci` label. `full-ci.yml` dispatches Test and E2E on the head branch and removes the label. A merge needs both the `full-suite` and `e2e-full-suite` checks, from a full run on the exact head (`docs/ci-event-parity.md:63-96`). On a pull request the `full-suite` job is renamed `full-suite-not-run` (`test.yml:1609-1611`).
- **Push to master, merge queue, nightly schedule, dispatch.** The full profile runs: every unit shard, serial, slow, both Postgres arms and the whole E2E corpus. A push to master can reuse a passed full run of the same tree (`reused-full-suite`, `scripts/ci-reuse.ts`, `docs/ci-event-parity.md:191`).
- **Unit suite gate.** `unit-suite-gate` is one fixed-name check that passes when the unit shards passed, or were rightly skipped (a reused run, or a changelog-only pull request). Its logic is in `scripts/ci-unit-suite-gate.ts` (98 lines) and `docs/ci-event-parity.md:126-150`.

### Timing data

| Source | Recorded figure |
|---|---|
| `docs/TESTING.md:43-82` "CI runner capacity" | A unit shard is one Bun process averaging 1.1-1.5 busy cores, so two shards share each 4-vCPU runner. On 2 vCPUs one shard's mean rose from 542 s to 608 s. Serial shard 2 took 222 s on 8 vCPU and 277 s on 4. |
| `scripts/sharding.ts:65-74` | Unit job timeout 22 min and shard budget 600 s. The comment says master shards ran 0.8-1.4 times their mined prediction. |
| `scripts/test-weights.json` | 5,735 weights totaling about 24,330 s. Divided by 46 shards, that is about 529 s per shard (my calculation, not a measured run). |
| `scripts/serial-weights.json` | 490 files totaling 6,540 s. |
| `scripts/sharding.ts:85-91` | Twelve unit files peak at 2.5 GB resident or more, and a runner holds two shards in 16 GB. Packing by time alone put ten of them in shards 11 and 12, and that runner was killed twice. |
| `test.yml` comments | `entity-resolve-perf.slow` about 159 s on its own runner. `export-scale.slow` 571 s at its 100,001-page scale. `reconcile-crash-*.slow` 244 s (`scripts/test-shard.sh:69-80`). |
| `scripts/run-unit-parallel.sh:122-125` comments | Say the suite holds 13k+ tests and replays 120 migrations per PGLite init. These are comment figures and may be stale. |
| `profile-tests.sh` | Helper to rank slow tests from a log. No stored data. |
| `rust/README.md:83-95` | Recorded on an 8-core machine: first release build of the addon 8.7 s, first `cargo test` 7.3 s, edit then `cargo test` 0.4 s. These are README figures and were not re-measured. |

Timeouts in the repo (for planning): `bunfig` 60 s per test; runners 60 s (unit shards), 120 s (serial, slow), 1 h (convergence and busy-agent), 3000 s per unit shard (wall, local runner), 22 min unit job, 25 min serial job, 60 min selected E2E, 70 min Tier 1 E2E, 25 min Rust `checks`, 30 min Rust `addon`, 40 min `shadow-follow`.

### Measured

These timings are from an earlier session at commit `8bbfd0b5e8` (VERSION `0.60.733.0`). They were not repeated at `cc206354a3`, and the unit-test cost per file may have moved.

Environment: 8 vCPU, 30 GB RAM Linux host, Bun 1.3.14 (`~/.bun/bin/bun`). The repo's `package.json` engines say bun >=1.4.4 and CI pins 1.4.4, and the measurement used 1.3.14 because that was installed. Each `bun test` run used `--timeout=60000`, with the unit-lane env scrubbing (DATABASE_URL and GBRAIN_HOME unset, git gpgsign off).

Measurement location: a scratch copy, created with `git archive HEAD`, with a fresh `bun install --frozen-lockfile --ignore-scripts`. The reference repo was not modified.

Ten small unit files, one run each, wall time includes bun startup and preloads:

| File | Tests | Result | Wall |
|---|---|---|---|
| `test/fuzz/filesystem-validators.test.ts` | 5 | pass | 0.55 s |
| `test/minions/agent-audit.test.ts` | 7 | pass | 0.59 s |
| `test/core/background-work.test.ts` | 10 | pass | 0.18 s |
| `test/commands/schema-packpath.test.ts` | 3 | pass | 0.20 s |
| `test/context/entity-salience.test.ts` | 28 | pass | 0.16 s |
| `test/chunkers/cap-oversized-cjk.test.ts` | 6 | pass | 1.56 s |
| `test/ai/anthropic-claude5-wire.test.ts` | 7 | pass | 3.17 s |
| `test/facts/backstop-page-date.test.ts` | 4 | pass | 3.07 s |
| `test/cycle/concept-publication-file-recheck.test.ts` | 6 | pass | 3.61 s |
| `test/search/adjacency-generic-plan.test.ts` | 1 | pass | 23.42 s |

One PGLite-backed serial test, measured in the same way: `test/search-telemetry-cache-wiring.serial.test.ts`, 4 pass, 3.20 s wall.

Not measured: the full parallel unit suite, the Rust workspace tests, the engine-parity Rust arm, and any Postgres lane.

### Infrastructure issue (stale checkout)

A reference checkout's `node_modules` can fall out of sync with `bun.lock`. In an earlier session at `8bbfd0b5e8` (not re-checked at `cc206354a3`) it held js-yaml 3.14.2 while `bun.lock` pinned js-yaml 4.3.2. `src/core/data-frontmatter.ts` calls `DEFAULT_SCHEMA.extend`, which only exists in js-yaml 4, so every test that imports that module failed at load with "Unhandled error between tests". A clean `bun install --frozen-lockfile` fixes it. Anyone timing this repo in place needs that reinstall first. CI avoids the problem with `bun scripts/ci-bun-install.ts --frozen-lockfile --ignore-scripts` (`rust-engine.yml:307`).

### Parity risks

- Runner behavior is part of the test contract. The rescue lane (OOM and external-kill re-runs), the 3000 s shard cap and memory-adaptive concurrency all change pass/fail outcomes locally. CI runs a different runner (`test-shard.sh`, one `bun test` per shard). A Rust port needs its own harness, not these scripts.
- Preload-driven environment (scrubbed env, per-run `GBRAIN_HOME`, git hermetic, stripped provider keys, audit and sync-failure redirection, live-telemetry block) is what makes tests deterministic. A black-box parity harness must set the same isolation or results will drift.
- PGLite snapshot (`test/fixtures/pglite-snapshot.tar`, git-ignored, 52 MB in a built tree) is built from the current schema and migration set by `ensure_pglite_snapshot`. A Rust engine needs an equivalent fast-start fixture or cold-start times multiply by roughly 300 files. The Rust store keeps its records in a directory (`FORMAT` and `records.redb`) and does not read a PGLite snapshot (`rust/README.md:107`, "The brain store").
- `setupDB()` relies on TRUNCATE CASCADE semantics and per-file DB isolation in E2E (`docker-compose.ci.yml` comment). Embedded storage has no shared database, so this isolation must be reproduced per process. The Rust arm opens a new brain directory per case (`test/engine-parity/harness.ts:91` `openRustArm`, `:110` `resetRustArm`).
- Timing gates (300 s per-file kill in CI, bun per-test 60 s) are calibrated to Postgres and PGLite WASM speed. Rust could pass them easily, but fixtures that check timing budgets (`GBRAIN_TEST_PERF_BUDGET_MULTIPLIER`) will not transfer.
- The `*.live.test.ts` and key-gated E2E files are not in default CI. Their outputs cannot be compared without keys.
- Two env-var names ask for a required addon (`GBRAIN_TEST_RUST_ADDON_REQUIRED` and `GBRAIN_TEST_REQUIRE_RUST_ADDON`). A new Rust test file that reads the wrong name skips silently instead of failing, unless a receipt lane also uses `require-executed-tests.ts`.
- A Rust file that is not on a `rust-engine.yml` path list is not run on a pull request. The pull-request path list is long, but a new test file outside it is covered only on pushes to master that match the push list.

### Open questions for the maintainer

- Should the Rust port keep the TypeScript test lanes (unit, serial, E2E) as-is for behavioral parity, or rebuild a smaller black-box suite that drives only the CLI and MCP surfaces?
- Which Postgres lanes (PgBouncer, Supavisor, pg15) are in scope for an embedded-storage replacement? Many workflows and E2E files exist only to test Postgres pooling.
- Does the Rust port need the `tests/heavy` ops scripts (RSS budget, sync-lock regression, pg_upgrade matrix), or only the functional lanes?
- Target Bun version for measurement and for any retained TypeScript harness: CI pins 1.4.4.
- Should the two "addon required" env names be merged into one?

---

## Part B. Unit and integration test suites by subsystem

Scope: every `*.test.ts` file under `test/` except `test/e2e/` and `test/live/` in `garrytan/gbrain` at `cc206354a3`. That is 6,281 files (492 `*.serial.test.ts`, 64 `*.slow.test.ts`), plus 361 entries under `test/helpers/` and 1,287 tracked fixture files under `test/fixtures/` (15.3 MiB of blobs). 5,253 test files sit directly in `test/`. The other 1,028 sit in 35 subdirectories (`large-pages` 184, `scripts` 168, `search` 133, `pathological` 129, `ai` 86, `engine-parity` 61, `cycle` 39, `skillopt` 37, `decide` 37, `chunkers` 17, and smaller groups).

Method: see "How the counts were made" at the top. Flags come from regex scans of each file and are heuristics. "Pure" means no engine, spawn, MCP, filesystem or network pattern matched.

### Overall counts

| Measure | Count | Notes |
|---|---|---|
| Test files (non-E2E, non-live) | 6,281 | `test/**/*.test.ts` minus e2e and live |
| Serial files (`*.serial.test.ts`) | 492 | `scripts/serial-files.tsv` has 493 non-comment rows, including the `path` header row, so 492 file rows. Each file runs in its own process |
| Slow files (`*.slow.test.ts`) | 64 | Run by `scripts/run-slow-tests.sh`. CI runs most of them inside the unit shards (see Part A) |
| Mention PGLite or Postgres | 4,388 (70%) | 2,916 files construct `new PGLiteEngine` directly |
| Pure-function candidates | 959 (15%) | A loose lower bound. Many still use helpers that open a brain |
| Use `testBackends()` (PGLite always, Postgres when `DATABASE_URL` is set) | 1,060 | `test/helpers/test-backends.ts:15` |
| Gated on `DATABASE_URL` with `skipIf` | 20 | Explicit skip conditions |
| Spawn the CLI | 437 | `runCli`, `runGbrain`, `cli-spawn` and similar. `runCli` is in `test/helpers/cli-spawn.ts` |
| Spawn any child process (`Bun.spawn`, `spawnSync`, `execFile`, `execSync`, `child_process`) | 1,253 | Includes CLI spawns and helper children |
| Use MCP helpers | 128 | `McpSession`, `mcp-stdio`, `tools/list`, `serveMcp` and similar |
| Use `mock.module(` | 94 | 93 of the 94 are serial files (see Mocks below) |
| Reference provider key names | 745 | Mostly to strip or set keys. See API keys below |
| Reference external hosts (`https://...`, `git clone`) | 432 | Upper bound, not checked file by file |
| Use git fixtures (`git-fixture`, `makeGitFixture`, `gitExec`, `git init`, or a quoted `"git"` or `'git'`) | 835 | `test/helpers/git-fixture.ts` and related. The quoted-name forms catch many spawn calls, so it is an upper bound. Without them (`makeGitFixture`, `gitExec`, `git init`) 123 files match |
| Use `managedBrain(` | 368 files, 1,274 calls | `test/helpers/managed-brain.ts` |
| Use the Rust arm flag or Rust helpers | about 20 | A new lane. The pattern was not recorded. `GBRAIN_TEST_RUST_ARM` or `rust-arm` matches 21 files (unverified for the exact 20). See Part D |

### Subsystem table

Method: for each file, take the `src/` area it imports most often and report flag counts per area. There are 552 areas. The 25 largest hold 4,163 of the 6,281 files, and the other 527 areas hold 2,118. An area key is `core/<dir or file stem>` or `commands/<dir>`. A file with no `src/` import goes to its own directory, shown as "(no src import)". Columns after Files count the files in the area that match the flag.

| Area | Files | Serial | Engine | testBackends | CLI | MCP | Mock |
|---|---|---|---|---|---|---|---|
| `core/persistence` | 980 | 35 | 854 | 426 | 34 | 5 | 2 |
| `core/ai` | 433 | 60 | 253 | 39 | 7 | 3 | 8 |
| (no src import) `test/` | 315 | 19 | 165 | 7 | 102 | 9 | 0 |
| `commands/doctor` | 307 | 19 | 268 | 54 | 15 | 3 | 2 |
| `core/engine` | 255 | 8 | 215 | 129 | 7 | 2 | 4 |
| `core/cycle` | 200 | 18 | 153 | 22 | 1 | 0 | 11 |
| `core/pglite-engine` | 188 | 15 | 188 | 1 | 16 | 3 | 3 |
| `core/minions` | 173 | 12 | 137 | 10 | 13 | 1 | 5 |
| (no src import) `test/scripts` | 148 | 0 | 45 | 3 | 8 | 0 | 0 |
| `core/operations` | 146 | 10 | 123 | 8 | 5 | 4 | 9 |
| `core/search` | 144 | 13 | 78 | 13 | 0 | 6 | 7 |
| `core/access` | 107 | 0 | 105 | 62 | 4 | 3 | 0 |
| `core/facts` | 99 | 4 | 77 | 26 | 0 | 3 | 0 |
| `cli` | 92 | 7 | 45 | 8 | 21 | 4 | 3 |
| `commands/sync` | 84 | 10 | 71 | 12 | 4 | 0 | 0 |
| `core/context` | 71 | 14 | 54 | 10 | 2 | 1 | 1 |
| `mcp` | 52 | 4 | 42 | 9 | 7 | 21 | 2 |
| `core/schema-pack` | 51 | 2 | 23 | 2 | 2 | 0 | 0 |
| `core/transcripts` | 50 | 2 | 26 | 3 | 1 | 0 | 1 |
| `core/config` | 48 | 3 | 42 | 9 | 2 | 7 | 1 |
| `core/bootstrap` | 47 | 16 | 23 | 0 | 20 | 3 | 0 |
| `core/import-file` | 45 | 2 | 44 | 2 | 1 | 1 | 1 |
| `core/google` | 45 | 2 | 19 | 4 | 1 | 2 | 1 |
| `core/chunkers` | 42 | 0 | 18 | 4 | 0 | 1 | 0 |
| `commands/extract` | 41 | 4 | 35 | 2 | 4 | 0 | 0 |

Smaller areas of interest to the port are `core/rust-engine` (35 files, 26 mentioning an engine, 5 spawning the CLI), `shadow` (34 files, 28 mentioning an engine), and `core/postgres-engine` (31 files, all mentioning an engine, 7 using `testBackends`).

Reading the table:

- `core/persistence` is a layer that many tests import indirectly, so its 980 files include tests whose subject is something else. It is the largest single group and it is mostly engine-bound (854 of 980).
- Only 7 files in the 315 with no `src/` import use `testBackends`, but 102 of them spawn the CLI. They are black-box tests, which suits Tier 1.
- `core/access` (107 files, 62 with `testBackends`) and `core/engine` (255 files, 129 with `testBackends`) are the two groups most tied to the dual-arm assumption.
- `core/search` (144 files, 78 mentioning an engine) holds most of the ranking logic.
- The `core/ai` group has the most serial files (60) and 8 `mock.module` files, because it replaces provider SDK modules.

Name-based counts are not reproduced here. An earlier version of this map grouped files by hand into 30 named subsystems. That grouping cannot be rebuilt from a script, so it was dropped. The numbers above are not comparable with it.

### Mocks and process isolation

- 94 files use `mock.module(`, and 93 of them are `*.serial.test.ts`. Serial manifest reasons in `scripts/serial-files.tsv` are R1 (process-level state), R2 (`mock.module`), global state or exclusive.
- `bunfig.toml` sets `timeout = 60_000` and ten global preloads (see Part A). Per-file preloads also exist (`graduation-hooks-preload.ts`, `sync-watchdog-order-preload.ts`, `pglite-sql-fault-preload.ts`).
- The local runner shards the non-serial, non-slow files across parallel `bun test` processes and then runs the serial files one process per file, with an OOM rescue pass for PGLite WASM out-of-memory failures (Part A).

### API keys and network

- The unit lane is keyless by design. `test/helpers/provider-keys-preload.ts` strips ambient `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. `provider-env.ts` builds explicit provider state.
- `test/helpers/ai-tripwire.ts` (`installTripwire`, used by 8 files) records every model call and every outbound `fetch` a test makes. `no-network-preload.ts` refuses `fetch` in child processes. `telemetry-block-preload.ts` blocks live telemetry for every test.
- Fake providers stand in for real ones: `longmemeval-stub.ts`, `openclaw-gateway-stub.ts`, `fake-wakeshift.ts`, `held-embedding-fixture.ts`, `npm-stub-registry.ts`, `mock-ubicloud-api.ts`, `slack-fixture.ts` and `connector-holds-fixture.ts`.
- Real-key tests live in `test/live/` and `test/e2e/`. Three files carry the `.live.test.ts` suffix.

### Helpers (`test/helpers/`, 361 entries: 349 modules and 12 self-tests)

Every helper file named in this table exists at `cc206354a3`. Usage counts are files in the unit set, except where marked as call sites.

| Category | Modules | What they provide | Usage |
|---|---|---|---|
| PGLite lifecycle | `reset-pglite.ts`, `with-snapshot.ts`, `two-engine.ts` | `resetPgliteState` (wipe data, keep schema), `withColdPglite`, snapshot scoping, two-brain isolation | `resetPgliteState` 1,502 call sites. `withColdPglite` 8 files. `two-engine.ts` 2 files |
| Brain builders | `managed-brain.ts`, `brain-template.ts`, `dense-hub.ts`, `inline-page-corpus.ts`, `conversation-page.ts`, `long-page-fixture.ts` | `managedBrain()` (an activated brain, PGLite unless given a DB URL), template brain, seeded pages | `managedBrain(` 1,274 call sites in 368 files |
| Dual backend gate | `test-backends.ts`, `db-guard.ts`, `schema-diff.ts`, `schema-catalog.ts`, `schema-history.ts`, `fake-postgres-sql.ts` | `testBackends()`, `requirePostgresTestDatabase`, `assertSafeE2eDatabaseUrl`, schema diffs across PGLite and Postgres, a fake SQL recorder | 1,060 files use `testBackends()` |
| Shared scenario suites | the `*-cases.ts`, `*-scenarios.ts` and `*-contract.ts` modules (50 files match `cases` or `scenarios`) | Parameterized test bodies that run once per engine or per phase | The closest thing to a behavior contract spec |
| CLI subprocess | `cli-spawn.ts`, `cli-help-gate.ts`, `cli-command-surface.ts`, `cli-golden-normalize.ts`, `doctor-json-golden.ts`, `tty-harness.ts`, `stream-text.ts`, `wait-for.ts` | `runCli`, `runCliBatch`, `runCliMemo` against `src/cli.ts`, help-text gates, normalized CLI output, a PTY driver | 437 files in the CLI-spawn set |
| Serve and MCP | `serve-http.ts`, `live-mcp-servers.ts`, `agent-harness.ts`, `agent-envelope.ts` | `startServeHttp`, local MCP servers, agent envelope checks | `startServeHttp` 16 files, `live-mcp-servers` 12, `agent-harness` 4 |
| Git | `git-fixture.ts`, `git-publication.ts`, `git-exec.ts`, `git-coalescing-fixture.ts`, `large-worktree.ts`, `worktree-refresh-fixture.ts`, `fresh-brain-snapshot.ts` | Build-once git repos with `reset()`, publication fixtures, large worktrees | 835 files in the git-fixture set |
| Connector and external fakes | `connector-fixture.ts`, `connector-holds-fixture.ts`, `slack-fixture.ts`, `held-embedding-fixture.ts`, `fake-wakeshift.ts`, `npm-stub-registry.ts`, `mock-ubicloud-api.ts`, `openclaw-gateway-stub.ts`, `longmemeval-stub.ts`, `oauth.ts` | In-process or local-port fakes for external services | Used across connectors, shared-skills, graduation and embedding tests |
| Golden and normalizers | `golden.ts`, `doctor-json-golden.ts`, `cli-golden-normalize.ts`, `instructions-parity.ts`, `entity-names-parity.ts`, `orphan-policy-parity.ts`, `single-write-parity.ts` | `expectGolden` with named normalizers, parity dumps between engines | `expectGolden` 26 files. Goldens live under `test/fixtures/goldens/` |
| Timing and linearity | `work-counts.ts`, `cpu-time.ts`, `interleaved-timing.ts`, `hypervisor-steal.ts`, `seeded-random.ts` | Operation-count linearity checks, CPU time, a deterministic PRNG | Perf-style tests that are flaky when run in parallel |
| Env and preloads | `with-env.ts`, `provider-env.ts`, `provider-keys.ts`, `no-anthropic-key.ts`, `operator-env-policy.ts`, `hermetic-preload.ts` and the ten global preloads | Scoped env overrides and the global preloads from `bunfig.toml` | `withEnv` is widely used |
| Rust and shadow | `shadow-*` (19 files, including `follow-producer.ts` and `follow-rig.ts`), `rust-backup-fixture.ts`, `rust-owner-child.ts`, `rust-reopen.ts`, `rust-restore-interrupt-child.ts`, `rust-snapshot-client.ts`, `rust-stand-in.ts` | Rust engine opening, fake store stand-ins, shadow seed and follow scenarios | Used by the Rust and shadow files in Part D |

Child-process scripts such as `persistence-stdio-owner.ts`, `local-ipc-process.ts`, `reconcile-crash-worker.ts`, `pglite-lock-process.ts` and `mcp-stdio-round-trip-driver.ts` live in `test/fixtures/`, not in `test/helpers/`.

### Fixtures (`test/fixtures/`, 1,287 tracked files, 15.3 MiB)

Size method: `git ls-tree -r -l cc206354a3 test/fixtures` sums tracked blob bytes. A working tree also holds `test/fixtures/pglite-snapshot.tar` (52,379,648 bytes). It is git-ignored (`.gitignore:52`) and built by the runners, so it is not a tracked fixture. It makes a plain `du` of a built tree look much larger than the tracked set.

| Corpus | Files | KiB | What it is | Rust parity use |
|---|---|---|---|---|
| `goldens/` | 80 | 12,172 | Pinned outputs in 20 subdirectories and 2 loose files. Largest groups are `doctor/` (17), `sql-text/` (14), `catalog/` (10) and `cli/` (8). `pglite-upgrade-replay/` holds 5 files (`MANIFEST.json`, `brain.tar.gz`, and three catalog JSON files) | High. CLI and doctor goldens are the best black-box contract. The upgrade tarball is a real PGLite brain |
| `schema-history/` | 33 | 1,247 | Per-version SQL for PGLite and Postgres | High for migration parity |
| `ranking-shapes/` | 211 | 579 | Markdown brain fixtures under `source-a/` and `source-b/` | High. Real-format pages for indexing and ranking parity |
| Top-level files | 67 | 527 | 44 `.ts` and 1 `.mjs` child scripts, 4 `.ps1`, 1 `.c`, 8 `.jsonl` eval sets, 7 `.json`, 1 `.crt`, 1 `.key`. The two large JSON files are `keyword-arm-ranking.json` (149,412 bytes) and `fold-hook-noop-6712.json` (137,684 bytes) | JSONL sets and the ranking JSON are high value. The child scripts define the crash and lock scenarios |
| `guards/` | 520 | 212 | Good and bad example trees for structural guard scripts | Low. Guards are TypeScript-specific |
| `nightly-watch/` | 39 | 172 | Nightly watch scenarios | Medium |
| `skill-evals/`, `skill-resolver/`, `skill-catalog*`, `brain-first-skills/` | 94 | 236 | Skill trees and resolver inputs | Medium. Skill files are format-level inputs |
| `transcripts/`, `conversation-formats/`, `claude-code-paste/` | 29 | 158 | Agent session JSONL and chat export formats | High for transcript-parser parity |
| `agent-contract/` | 19 | 41 | Agent-facing JSON contract fixtures | High |
| `calibration/` | 22 | 37 | Takes extraction calibration sets | Medium |
| `retrieval-quality/`, `cli-contract/`, `memory-verbs/`, `memvelope/`, `q2-dev-phrasings/`, `short-code-alias/` | 25 | 62 | CLI and retrieval contracts, phrasing sets | High for retrieval and CLI parity |
| `bootstrap-corpus/` | 15 | 11 | 12 markdown pages, beliefs and queries | High for bootstrap and retrieval parity |
| `rust-cli-parity-brain/` | 20 | 6 | 20 markdown pages under `companies`, `concepts`, `meetings`, `people` and `projects`, with a README | High. This is the brain the CLI parity test imports (Part D) |
| `silent-read-catches/`, `graduation/`, `fix-wave-gate/`, `crash-robot/`, `preload-guard/`, `source-read-smell/` | 34 | 105 | Fixtures for guard, graduation and crash tests | Low |
| `openclaw-*`, `claw-test-scenarios/`, `generic-agents-workspace/` | 61 | 36 | OpenClaw and generic agent workspace fixtures | Low |
| Others (`images/`, `connectors/`, `slack/`, `export-consumer/`, `backlinks-parity/`, `decide/`, `synthetic-household/` and similar) | 18 | 75 | Scenario workspaces, payloads, media | Medium to low |

The rows add up to 1,287 files and 15,676 KiB. Small corpora are grouped by theme, and the grouping is mine.

`docs/contracts/public-surface.json` and `test/fixtures/cli-contract/public-surface.json` both exist. Key counts in the first are in the At a glance table.

### Parity risks

- The dual-arm pattern (1,060 files via `testBackends()`) assumes two engines with the same behavior. The Rust arm is a third backend with its own flag, and a `testBackends()` file never gets it. Only `parityArms` files do.
- Golden files (`goldens/doctor`, `goldens/cli`, `goldens/catalog`, `goldens/sql-text`) pin exact text output after named normalizers. Small wording or whitespace drift in Rust fails them. The `sql-text` goldens are not portable at all.
- Crash-recovery and lock tests (`*-crash-worker.ts`, `*-lock-process.ts`, `serve-sync-claim-barrier.ts`, `pglite-disconnect-watchdog-harness.ts`) kill processes at exact points and then check repair. They test PGLite and Postgres behavior. The Rust crates have their own simulated-crash test (Part D), and the two do not share scenarios.
- Upgrade replay (`goldens/pglite-upgrade-replay/brain.tar.gz`) and the `pglite-resetwal` and `pglite-repair` tests depend on the PGLite on-disk format. Rust either reads that format or drops these tests.
- Timing and linearity tests (`work-counts.ts`, `hypervisor-steal.ts`, `worker-rss.test.ts`, `zombie-reap`) assert CPU and memory ratios. They are flaky on shared runners and will vary across the Rust runtime.
- The keyless unit lane depends on the bunfig preloads. A Rust test harness must reproduce that isolation or tests will touch the operator's real home.

### Open questions

- Should the Rust parity harness run the TypeScript suite's JSON and CLI contract fixtures against the Rust brain (black-box), rather than porting the 6,281 TypeScript tests file by file? The black-box route reuses `goldens/`, `agent-contract/` and `cli-contract/` with the least rework, and `test/rust-cli-parity.serial.test.ts` already does it for read commands.
- Is reading an existing PGLite data directory (the `pglite-upgrade-replay` tarball) in scope for the Rust port? That decides whether migration tests and the upgrade fixture are inputs or dropped.
- Which fixture corpora does the Rust arm read? The likely set is `ranking-shapes`, `bootstrap-corpus`, `goldens`, `schema-history`, `rust-cli-parity-brain` and the JSONL eval sets.
- Is the next Rust test milestone more CLI and MCP contracts, or more of the 1,000-plus engine and persistence tests as parity files? That sets how many of the engine-bound unit files move to `parityTest`.

---

## Part C. E2E suites and parity-test candidates

Reference: `garrytan/gbrain` at `cc206354a3`. Counts below come from the scripted scans listed at the top, unless marked "(estimate)" or "(unverified)". The E2E patterns are listed under "Counts, E2E set" after the next table.

### Scope and counts

| Area | Files | Notes |
|---|---|---|
| `test/e2e/` (all files) | 1,029 | 1,005 `*.test.ts` (27 of them `.serial.test.ts`), plus helpers and fixtures. All test files sit at the top level of the directory. The helpers are `helpers.ts`, `fixtures/` and `bench-vs-openclaw/` |
| `test/e2e/*.test.ts` by suffix | see below | `-postgres` 557, `-pglite` 37, neither suffix and not live 410. One file matches both suffix patterns |
| `test/live/` | 1 | `test/live/decide-typesafe.live.test.ts` |
| `*.live.test.ts` under `test/e2e/` | 2 | `openrouter-anthropic-subagent-replay`, `openrouter-deepseek-subagent-replay` |
| Top-level `test/*.test.ts` (unit lane) | 5,253 | Many Postgres arms of shared suites live here |
| `tests/` | 20 | `tests/heavy/` (7 top-level scripts, a README, `rss-baseline.json`, 5 `_`-prefixed helpers and 2 SQL fixtures) and `tests/docker/` (a Dockerfile, its dockerignore and two bootstrap scripts) |
| `evals/` | 518 | Eval harnesses. 34 files are `.ts` and 1 is a `*.test.ts` |
| `docs/contracts/public-surface.json` | 1 | Machine-readable surface (see the count table below) |
| `docs/contracts/qm-memory-provider/` | 6 | `v1.json` to `v5.json` and a README |
| `test/fixtures/` | 1,287 tracked | Includes `goldens/` (20 subdirectories), `cli-contract/help-baseline.json`, `agent-contract/` |
| `spec/tla/` | TLA+ specs | Drain-lease and refresh-barrier models. Not runtime tests |

Counts, E2E set: `find test/e2e -name '*.test.ts'` is 1,005.

The set is `find test/e2e -name '*.test.ts'`. Suffix counts use `-postgres`, `-pglite` and `.serial` in the file name. Content counts use `rg -l` with these patterns, and each is a heuristic. Direct engine use is `PGLiteEngine|PostgresEngine`. CLI spawn is the unit-lane pattern without `CLI =` (`runCli|runGbrain|cli-spawn|src/cli\.ts|bin/gbrain|CLI_PATH|cliPath|spawnCli`), which gives 62. The full unit-lane pattern gives 76. MCP stdio is `StdioClientTransport|mcp-stdio|McpSession`, which is a narrower form of the unit-lane pattern (unverified). HTTP is `serve-http|StreamableHTTPClientTransport|startServeHttp|fetch\(`. Golden use is `expectGolden|GOLDENS_DIR`.

| Measure | Files |
|---|---|
| Import `PGLiteEngine` or `PostgresEngine` directly | 332 |
| Call `registerPostgresTests` | 391 |
| Mention `DATABASE_URL` | 428 |
| Use `setupDB` | 187 |
| Use `hasDatabase` | 312 |
| Use `setupDB` or `registerPostgresTests` | 578 |
| Mention `_API_KEY` | 71 |
| Spawn the CLI | 62 |
| Use MCP over stdio | 6 |
| Use HTTP (`serve-http`, `StreamableHTTPClientTransport`, `startServeHttp`, `fetch(`) | 43 |
| Use `expectGolden` or `GOLDENS_DIR` | 3 |
| Have `parity` in the name | 36 |
| Named `shadow-*` | 16 |
| Mention `rust` | 71 |

Surface contract counts in `docs/contracts/public-surface.json`:

| Key | Count |
|---|---|
| `cli-command` | 252 |
| `cli-flag` | 661 |
| `mcp-tool` | 205 |
| `mcp-param` | 960 |
| `config-key` | 543 |
| `exit-code` (an object with this many keys) | 873 |
| `json-field` | 4 |

The 252 commands and 205 tools match the counts in the sibling maps.

### How a test selects its backend

Three mechanisms, all in `test/helpers/` and `test/e2e/helpers.ts`:

1. Shared-suite arms. Scenario files register backends through `testBackends()` and `registerPostgresTests()`. The default is PGLite. A safe `DATABASE_URL` enables the Postgres arm. 391 of the E2E files call `registerPostgresTests`, and most of the `-postgres` files are thin wrappers of that kind. `docs/TESTING.md` "Postgres-arm lanes" (line 276) explains that the unit, serial and slow lanes unset `DATABASE_URL`, so the Postgres arm only runs in a lane that names the file.
2. Direct engine tests. 332 E2E files import `PGLiteEngine` or `PostgresEngine` directly. These drive the engine class and not a public surface.
3. Subprocess or network tests. 62 files spawn the CLI, 6 use MCP stdio, and 43 use HTTP.

Gating conventions: `hasDatabase()` is at `test/e2e/helpers.ts:89` and `setupDB()` at line 105. `scripts/run-e2e.sh` also runs each file in `scripts/e2e-backend-matrix.txt` (77 lines) a second time through PgBouncer. `scripts/e2e-live-key-only.txt` lists the four keyed live files that the default run skips (the two OpenRouter replay tests, `voyage-multimodal` and `voyage-rerank-live`).

### Setup and teardown

- `test/e2e/helpers.ts` (413 lines) is the common Postgres helper. `setupDB()` (line 105) connects and clears fixture data. `importFixtures()` (line 274) and `importFixture()` (line 292) load markdown from `test/e2e/fixtures/`. `removeMembers()` is at line 239, `teardownDB()` at line 246 and `dumpDBState()` at line 320. `docs/TESTING.md` "E2E test DB lifecycle" (line 1536) describes the lifecycle.
- `test/helpers/cli-spawn.ts` (252 lines) spawns `[process.execPath, '--no-env-file', CLI_PATH]` (line 116, `CLI_PATH` at line 63). It deletes `DATABASE_URL`, `GBRAIN_DATABASE_URL` and `GBRAIN_REMOTE_CLIENT_SECRET` and sets `GBRAIN_SKIP_STARTUP_HOOKS=1` (lines 82-85). It has a test seam `_setSpawnTarget()` (line 73) that replaces the command prefix. This is the natural place for a binary override.
- `test/helpers/golden.ts` (160 lines) writes and compares `{ normalizer, golden }` JSON with sorted keys (`stableStringify` at line 37). Normalizers include `scrubTimestamps` (line 76), `scrubDurations` (81), `scrubPaths` (86), `mapStrings` (97) and `scrubKeys` (109). `GBRAIN_TEST_UPDATE_GOLDENS=1` regenerates goldens (line 11).
- `test/fixtures/mcp-stdio-round-trip-driver.ts` is a stdio MCP server on an in-memory PGLite brain with statement recording.
- PGLite is embedded WASM. Each test creates an in-memory or temporary-directory brain. Postgres tests create a scratch database per capture.
- The Rust arm creates a brain directory per case (Part D).

### Backend classification (by file)

| Backend or dependency | Files | Typical pattern |
|---|---|---|
| Needs Postgres (`DATABASE_URL`) | 428 mention `DATABASE_URL`. 578 use `setupDB` or `registerPostgresTests` | `-postgres` suffix, `setupDB()`, `registerPostgresTests` |
| Names PGLite | 37 carry the `-pglite` suffix. Many others construct `PGLiteEngine` | `-pglite` suffix, `PGLiteEngine`, `testBackends()` |
| Needs provider keys (network) | 71 mention `_API_KEY` | `skipIf` on key, `*.live.test.ts`, `e2e-live-key-only.txt` |
| Spawns the CLI as a subprocess | 62 | `runCli`, `cli-spawn.ts`, `Bun.spawn` |
| MCP over stdio or HTTP | 6 stdio, 43 HTTP | `StdioClientTransport`, `StreamableHTTPClientTransport`, `serve-http-*` |
| Golden or snapshot | 3 by `expectGolden` or `GOLDENS_DIR` | `expectGolden`, `*-golden.test.ts` |
| Rust or shadow | 71 mention `rust`, 16 are `shadow-*` | `shadow-seed`, `shadow-follow`, `shadow-write-compare`, `engine-parity` |
| Docker or shell, ops-shaped | `tests/heavy/`, `tests/docker/` | Shell plus `_*_workload.ts` helpers |

Filename suffixes: `-postgres` (Postgres arm or Postgres-only), `-pglite` (PGLite-only), `-parity` (compares two engines or two code paths; 36 files in `test/e2e/` have `parity` in the name), `.serial` (one process per file, listed in `scripts/serial-files.tsv`), `.slow` (lane-excluded, top level only), `.live` (paid providers). `-golden` marks golden output comparisons. `-contract` and `-conformance` mark shared case lists.

### Grouping by subsystem (top-level `test/e2e/`, filename prefix counts)

Method: the first hyphen-separated token of each file name. A theme can span several tokens, so the counts overlap.

| Token | Files |
|---|---|
| `persistence` | 44 |
| `sync` | 40 |
| `conversation` | 29 |
| `managed` | 27 |
| `repair` | 24 |
| `extract` | 20 |
| `serve` | 19 |
| `postgres` | 19 |
| `graduation` | 18 |
| `facts` | 18 |
| `migration` | 17 |
| `shadow` | 16 |
| `doctor` | 15 |
| `engine` | 14 |
| `dream` | 13 |
| `search` | 12 |
| `chronicle` | 12 |
| `vector` | 10 |
| `trust` | 10 |
| `connector` | 10 |

The three `test/e2e/engine-parity*.test.ts` files are `engine-parity`, `engine-parity-cjk` and `engine-parity-salience`. `test/e2e/engine-parity.test.ts` seeds the same corpus into PGLite and Postgres and compares the top-5 slug order (file header). It skips the Postgres half without `DATABASE_URL`. The CI `tier1` job runs it in its own process (`.github/workflows/e2e.yml:423`). These files do not use the Rust arm.

### Tier 1: run unchanged as black-box, or with a thin adapter

Criteria: drives `gbrain` through the CLI, MCP or HTTP and checks stdout, JSON or response shape, with no direct use of engine classes or SQL. This is a name-based starting set. Fourteen of the files below do construct `new PGLiteEngine`, call `PostgresEngine(` or use `managedBrain`, so read each file before treating it as a black-box test. They are `test/e2e/cjk-roundtrip`, `test/e2e/ingestion-roundtrip`, `test/e2e/mcp-search-transport-matrix`, `test/e2e/serve-http-ingest-webhook`, `test/evidence-delivery-golden`, `test/export-import-slug-roundtrip`, `test/export-snapshot`, `test/hybrid-golden`, `test/large-page-roundtrip`, `test/mcp-surface`, `test/memory-verbs-conformance`, `test/schema-cli-contract`, `test/serve-http-route-runtime-golden` and `test/serve-request-round-trips`. The list mentions 62 distinct `.test.ts` paths, and every `test/` path in it exists at `cc206354a3`.

CLI surface and help goldens:
1. `test/cli-goldens.test.ts` (uses `test/helpers/cli-spawn.ts`; goldens in `test/fixtures/goldens/cli/`: `help-and-errors.json`, `tools-json.json`, `thin-client-cases.json`, `dispatch-phase.json`)
2. `test/cli-contract.test.ts` (imports `src/cli/command-table.ts`; adapter needed, or compare to `test/fixtures/cli-contract/help-baseline.json`)
3. `test/cli-help-grammar.test.ts`
4. `test/cli-help-discoverability.test.ts`
5. `test/cli-help-without-brain.test.ts`
6. `test/export-help.test.ts`
7. `test/jobs-subcommand-help.test.ts`
8. `test/dream-help-json-8510.test.ts`
9. `test/schema-cli-contract.test.ts`
10. `test/error-registry-6317-contract.test.ts` (error codes and exit codes)
11. `test/e2e/cli-read-startup-round-trips.test.ts`
12. `test/e2e/worker-readiness-cli.test.ts`
13. `test/e2e/graduation-cli.test.ts`
14. `test/e2e/non-tty-output.serial.test.ts`

MCP and HTTP surface:
15. `test/mcp-tool-list-snapshot.test.ts` (spawns a driver script with `Bun.spawn`)
16. `test/mcp-surface.test.ts`
17. `test/mcp-advertised-surface.test.ts` (imports `src/mcp/surface.ts`; adapter or golden)
18. `test/serve-stdio-roundtrip.test.ts` (MCP SDK spawns `gbrain serve`; best single stdio check)
19. `test/serve-request-round-trips.test.ts`
20. `test/serve-http-route-golden.test.ts` and `test/serve-http-route-runtime-golden.test.ts` (goldens in `test/fixtures/goldens/serve-http/routes.json` and `routes-runtime.json`)
21. `test/e2e/http-transport.test.ts`
22. `test/e2e/mcp-search-transport-matrix.test.ts` (PGLite-based, uses both stdio and HTTP)
23. `test/e2e/serve-http-meta.test.ts`
24. `test/e2e/serve-http-consent.test.ts`
25. `test/e2e/serve-http-oauth.test.ts` (OAuth transport contracts)
26. `test/e2e/serve-http-api-keys.test.ts`
27. `test/e2e/serve-http-member-tokens.test.ts`
28. `test/e2e/serve-http-ingest-webhook.test.ts`
29. `test/e2e/serve-http-multi-agent.test.ts`
30. `test/e2e/sources-remote-mcp.test.ts`
31. `test/e2e/mcp-legacy-token-dcr-surface-9266.test.ts`
32. `test/e2e/thin-client.test.ts`
33. `test/e2e/trust-route-matrix.test.ts`

Golden and contract checks on CLI or MCP output:
34. `test/doctor-json-golden.test.ts` (and `test/e2e/doctor-json-golden.test.ts`, Postgres; PGLite twin is root-level)
35. `test/doctor-registry-golden.test.ts`
36. `test/e2e/doctor-hot-checks-golden.test.ts` (Postgres-specific checks; needs a filter)
37. `test/export-surface-golden.test.ts`
38. `test/agent-contract-goldens.test.ts` and `test/agent-contract-a0.test.ts` (fixture `test/fixtures/agent-contract/v0.60.37-json-documents.json`)
39. `test/harness-format-contract.test.ts`
40. `test/memory-verbs-conformance.test.ts`
41. `test/skills-conformance.test.ts`
42. `test/hybrid-golden.test.ts` (golden `test/fixtures/goldens/hybrid/`)
43. `test/evidence-delivery-golden.test.ts` (golden `test/fixtures/goldens/evidence-delivery/`)

Markdown round trip (import, export, sync through public surfaces):
44. `test/export-import-slug-roundtrip.test.ts` (imports `runExport` and `importFromFile` directly; convert to CLI calls)
45. `test/e2e/ingestion-roundtrip.test.ts`
46. `test/e2e/cjk-roundtrip.test.ts` (PGLite, public import and search)
47. `test/large-page-roundtrip.test.ts`
48. `test/frontmatter-writers-roundtrip.test.ts`
49. `test/write-roundtrips-gbra156.test.ts`
50. `test/backup-archive-roundtrip-5312.test.ts`
51. `test/export-snapshot.test.ts`
52. `tests/heavy/` shell scripts (`tests/heavy/sync_timeout_rescue.sh`, `tests/heavy/read_latency_under_sync.sh`, `tests/heavy/measure_rss.sh`) are ops-shaped and Postgres-leaning; optional, not parity.
53. `tests/docker/bootstrap-e2e.sh` (offline bootstrap: scripted interview, render, resume; keyless PGLite brain; the binary invocation inside `bootstrap-e2e-inner.sh` is unverified)
54. `test/e2e/upgrade.test.ts`, `test/e2e/migration-flow.test.ts` (verify each uses only the CLI)
55. `test/e2e/skills.test.ts`, `test/e2e/facts-forget.test.ts`, `test/e2e/job-isolation.test.ts`, `test/e2e/zombie-reaping.test.ts`, `test/e2e/mechanical.test.ts`, `test/e2e/supervisor-stop-drain-5062.test.ts` (keyless CLI or process tests; check each for engine imports before porting)

Tier 1 is the highest-value parity suite because it tests what agents see. Two things changed since the first version of this map. A working example of the idea now exists in `test/rust-cli-parity.serial.test.ts` (Part D). The remaining work for the rest of the list is to make the engine selectable through the brain config, or the spawn target through `_setSpawnTarget()`.

### Tier 2: port the logic (pure functions, clear inputs and outputs)

Criteria: pure or near-pure functions with fixture inputs. The pure-candidate scan found 959 unit files with no engine, spawn, MCP, filesystem or network pattern. That is a loose estimate. Many of those files still use helper modules that open a brain, and the estimate of 150 to 200 files that are truly pure is unchanged and unverified. The list below is a name-based starting set of 58 distinct paths. 15 of them mention `pglite`, `postgres`, `managedBrain` or `BrainEngine` in a loose scan, and 8 use `Bun.spawn`, `spawnSync` or `mkdtemp`, so read each file before porting. The 15 are `client-slug-fence`, `colon-slug-windows-5032`, `cosine-rescore-column`, `e2e/slug-stamp-double-hyphen`, `embed-chunk-statistics`, `fence-extraction`, `frontmatter-security`, `legacy-slug-delete`, `link-extraction`, `link-source-namespaced-regex`, `markdown-fence-parse-budget`, `rank-entities`, `ranking-inversion-895`, `search-frontmatter-where` and `slug-validation`.

Slugs and paths:
1. `test/slug-validation.test.ts` (`slugifySegment`, `slugifyPath`, `SLUG_SEGMENT_PATTERN` from `src/core/sync.ts`)
2. `test/slug-unicode-scripts.test.ts`
3. `test/colon-slug-windows-5032.test.ts`
4. `test/e2e/slug-stamp-double-hyphen.test.ts`
5. `test/client-slug-fence.test.ts`
6. `test/frontmatter-validate-slug-565.test.ts`

Markdown, normalization and hashing:
7. `test/markdown.test.ts` (784 lines; `parseMarkdown`, `serializeMarkdown`, `splitBody`, `sourceGitScope`)
8. `test/markdown-serializer.test.ts`
9. `test/markdown-code-equivalence.test.ts`
10. `test/markdown-validation.test.ts`
11. `test/markdown-leading-blank-frontmatter.test.ts`
12. `test/markdown-own-timeline-section-7738.test.ts`
13. `test/markdown-fence-parse-budget.test.ts`
14. `test/normalized-file-hash.test.ts` (`normalizeForHash`, `computeContentHash`)
15. `test/fence-format-reference.test.ts`
16. `test/fence-extraction.test.ts`
17. `test/fence-marker-code-context.test.ts`
18. `test/fence-locators-code-quoted-8020.test.ts`

YAML and frontmatter:
19. `test/yaml-lite.test.ts`
20. `test/yaml-1-2-frontmatter.test.ts`
21. `test/yaml-load-bounded-only.test.ts`
22. `test/frontmatter-alias-bomb.test.ts`
23. `test/frontmatter-security.test.ts`
24. `test/frontmatter-inference.test.ts`
25. `test/frontmatter-non-string-fields.test.ts`
26. `test/frontmatter-validate-many-paths.test.ts`
27. `test/lint-frontmatter.test.ts`
28. `test/data-frontmatter.test.ts`

Link extraction and link typing:
29. `test/link-extraction.test.ts` (2,389 lines; mixes parsing with `BrainEngine` cases. Split before porting.)
30. `test/link-extraction-line-grammar.test.ts`
31. `test/link-extraction-relative-path.test.ts`
32. `test/link-extraction-code-refs.test.ts`
33. `test/link-extraction-dir-whitelist-2576.test.ts`
34. `test/link-source-namespaced-regex.test.ts`
35. `test/link-typing-units.test.ts`
36. `test/link-validity.test.ts`

Chunking and text:
37. `test/chunker-timeout.test.ts` (code chunker from `src/core/chunkers/code.ts`)
38. `test/chunker-version-gate.test.ts`
39. `test/chunk-moves.test.ts`
40. `test/e2e/chunker-takes-strip.test.ts`
41. `test/cjk.test.ts`
42. `test/cjk-word-stats.test.ts`
43. `test/fixtures/goldens/chunker/word-count-fuzz.json` (golden fixture for word counting; drive `src/core/cjk.ts` or chunker helpers)

Search ranking math:
44. `test/rrf-source-key.test.ts` (`rrfFusion`, `rrfFusionWeighted` in `src/core/search/hybrid.ts`)
45. `test/cosine-rescore-column.test.ts`
46. `test/ranking-inversion-895.test.ts`
47. `test/rank-entities.test.ts`
48. `test/dedup.test.ts`
49. `test/search-frontmatter-where.test.ts` (verify no engine import)
50. `test/fixtures/keyword-arm-ranking.json` (fixture for keyword ranking; check its consumer)

Other pure helpers:
51. `test/doctor-cause-rank.test.ts`
52. `test/doctor-frontmatter-partial.test.ts`
53. `test/advisor-ranking-eval.test.ts`
54. `test/embed-chunk-statistics.test.ts`
55. `test/conversation-parser-normalize-block.test.ts`
56. `test/conversation-parser-transcript-signals.test.ts`
57. `test/eval-longmemeval-parse-args.test.ts`
58. `test/legacy-slug-delete.test.ts`
59. `test/hardened-git-held-chunk-gbra133.test.ts`
60. `test/cycle-synthesize-chunker.test.ts`

Several Tier 2 items call `chunker-*` internals that depend on `src/core/chunkers/*.ts` helpers (4,362 lines in total). `test/markdown.test.ts` has 784 lines and `test/link-extraction.test.ts` has 2,389. Port the golden inputs first (for example the word-count fuzz set), then the unit assertions. Every `test/` path in the list exists at `cc206354a3`.

### Tier 3: do not port (internal tests)

Keep these in the TypeScript reference or rewrite them as Rust-internal tests with new expectations:

- SQL shape and catalog: `test/engine-sql-*.test.ts` (13 files), `test/e2e/schema-catalog-golden.test.ts`, `test/engine-sql-sql-text.test.ts` with `test/fixtures/goldens/sql-text/` (14 files), `test/postgres-rls-scope-inventory.test.ts` with `test/fixtures/goldens/rls-scope-inventory.json`, `test/e2e/cosine-rescore-sql-postgres.test.ts`, `test/e2e/vector-candidate-safety-postgres.test.ts` and `test/e2e/vector-plan-real-column-postgres.test.ts`.
- Migration and schema history: `test/e2e/apply-migrations-*.test.ts` (2 files), `test/e2e/migrate-engine-pglite-to-postgres.test.ts`, `test/e2e/fixture-reset-postgres.test.ts`, `test/migrations-golden.test.ts`, `test/fixtures/goldens/pglite-upgrade-replay/` (5 files) and `tests/heavy/pg_upgrade_matrix.sh` with `tests/heavy/fixtures/down-mutate-pre-v*.sql`.
- Postgres locking, pooling and concurrency: `test/e2e/sync-lock-*-postgres.test.ts`, `test/e2e/pgbouncer-teardown.test.ts`, `test/e2e/audit-pooler-misroute-postgres.test.ts`, `test/e2e/persistence-writer-admin-lock.test.ts`, `tests/heavy/sync_lock_regression.sh` and `test/e2e/analyze-yields-to-autovacuum-postgres.test.ts`.
- Engine internals: `test/e2e/pglite-cli-exit.serial.test.ts`, `test/postgres-engine-gauge-golden.test.ts` with `test/fixtures/goldens/postgres-engine-gauge/`, `test/e2e/jsonb-roundtrip.test.ts` and `test/e2e/code-edges-jsonb-postgres.test.ts`.
- Snapshot internals: `test/pglite-snapshot-timezone.serial.test.ts` and `test/fixtures/goldens/catalog/*` (10 files). These check PGLite and Postgres catalog snapshots, which an embedded Rust store will not have.
- LLM and provider behavior: `test/e2e/*-live.test.ts`, `test/live/decide-typesafe.live.test.ts` and `test/e2e/voyage-*.test.ts` (2 files). Keep them as optional opt-in checks, not parity.
- Heavy and performance: `tests/heavy/*.sh` (7 top-level scripts), `test/e2e/bench-vs-openclaw/` and `test/e2e/bench-sync-pass-memory.test.ts`. Useful later as performance baselines.

Rough tier totals (estimates derived from the scans above):

| Tier | Files (approx.) | Basis |
|---|---|---|
| Tier 1 black-box | 80 to 100 | 62 distinct `.test.ts` paths in the list, minus the 14 that build an engine directly, plus the other CLI, MCP, HTTP or golden files not named here (estimate), plus 2 shell scripts |
| Tier 2 pure logic | 150 to 200 | 959 pattern-clean unit files minus helper-coupled ones. 58 named starting paths (estimate) |
| Tier 3 do not port | the rest | About 4,388 unit files that mention an engine, plus most of the 1,003 non-live E2E files. Engine, SQL, Postgres arm, migration and live provider tests |

Test-case counts are not measured. A listing pass such as `bun test --dry-run` would give them (unverified, not run).

### Parity harness design

Goal: run the same CLI, MCP and HTTP test bodies against the TypeScript engine or the Rust engine, and compare outputs under a normalizer. Three pieces already exist, and the rest is design.

Exists:

- The engine-level harness `test/engine-parity/harness.ts`, which runs one scenario on each arm and compares results (Part D).
- The CLI-level comparison `test/rust-cli-parity.serial.test.ts`, which runs read commands with `--json` on a PGLite brain and a Rust brain built from one fixture (Part D).
- The spawn seam `_setSpawnTarget()` in `test/helpers/cli-spawn.ts:73`.

Design for the rest:

1. Engine selection through the brain config, not through a second binary. A brain whose config says `engine: 'rust'` with an absolute `database_path` opens through `src/core/engine-construct.ts` (`rust/README.md`). The parity run points the same CLI at that brain. `GBRAIN_PARITY_BIN` appears nowhere outside `docs/research`, so it is only an idea. For MCP stdio tests, `StdioClientTransport` takes a `command`, so the test can pass the CLI and a brain home that holds the Rust config.
2. Hermetic environment. Keep the existing rules: strip `DATABASE_URL`, `GBRAIN_DATABASE_URL` and `GBRAIN_REMOTE_CLIENT_SECRET`, set `HOME` and `GBRAIN_HOME` to a temp directory, and set `GBRAIN_SKIP_STARTUP_HOOKS=1` (`test/helpers/cli-spawn.ts:82-85`).
3. Init path. The Tier 1 tests start from `gbrain init --pglite` (the serve-stdio test does this, `test/serve-stdio-roundtrip.test.ts:2`). The Rust CLI test builds its brain with `import --no-embed` and `extract all --source db` instead. Decide which path later Tier 1 files use (see open questions).
4. Golden files. Reuse `test/fixtures/goldens/` as is. The format is `{ normalizer, golden }` with sorted keys. Port the normalizers (`scrubTimestamps`, `scrubDurations`, `scrubPaths`, `scrubKeys`, `stableStringify`) to a shared module if the Rust side reads the same files. A normalizer mismatch is a test bug and not a parity failure.
5. Surface checklist. Add one test that loads `docs/contracts/public-surface.json` and checks each `cli-command`, `cli-flag`, `mcp-tool`, `mcp-param` and `config-key` against the binary (`--help` output, `tools/list` response, config keys). The counts are 252, 661, 205, 960 and 543.
6. Adapter for TypeScript-internal imports. Tests that import `src/cli/command-table.ts`, `src/core/verbs.ts` or `src/mcp/surface.ts` need a generated JSON export. Generate it once from the TypeScript reference and commit it under `docs/contracts/`.

Byte-stable outputs (must match after the normalizer):

- `gbrain --help` text and `help-baseline.json`, the `tools/list` JSON (`test/fixtures/goldens/cli/tools-json.json`), and exit codes and error envelopes (`help-and-errors.json`).
- `public-surface.json` entries (names, flags, parameter names, exit codes).
- Serialized markdown files from export and round-trip (frontmatter key order, body bytes, trailing newline). These are the brain format and must match exactly.
- Golden JSON for `doctor --json` after normalization, and the serve-http route list (`goldens/serve-http/routes.json`).

Shape-stable outputs (keys, types and ordering must match, values may differ):

- MCP and HTTP response envelopes (JSON-RPC `result`, `error.code`, `content` arrays). Ids, timestamps, UUIDs and durations are masked.
- Search results. Slugs and their order are required. Keyword ranking is a possible divergence, with the named normalizer `ranking-order-and-score` ready for it (`test/engine-parity/rust-arm.ts:98`). Whether it diverges at this commit is not shown (unverified). Tie ordering must be defined by slug.
- Stats and counts (page counts, chunk counts) must match exactly.
- Paths are normalized to placeholders with `scrubPaths`.

### Parity risks

- Embedded store against the Postgres catalog. `doctor --json` and `schema` goldens include Postgres-only checks (`pg_stat`, catalog grants, RLS flags). A Rust brain will never match them byte for byte. Normalize them out or split by backend.
- Float ordering in search. RRF fusion (`src/core/search/hybrid.ts`) and cosine rescoring can reorder ties. Compare slugs in order and scores with a tolerance.
- Timestamps and durations in every JSON surface. The normalizer must mask them consistently.
- Snapshot and clock behavior. `GBRAIN_PGLITE_SNAPSHOT` and `pglite-snapshot-timezone` mean the TypeScript side has a prebuilt snapshot. A Rust brain without that behavior may differ on first-run output.
- Markdown serialization. Frontmatter key order, line endings and trailing newlines are part of the brain format. A normalizer that hides them weakens the check.
- Error text. Many error tests match human message text. Compare error codes and exit codes exactly, and message text only as a substring.
- Refusals. The Rust arm refuses `raw_sql` and returns the typed `engine_capability_missing` error from members that the store does not serve yet. A scenario that only checks the refusal passes, so read the per-arm columns in `test/engine-parity/coverage.tsv` before reading a pass count as served surface.

### Open questions

- Should later Tier 1 tests keep `gbrain init --pglite` as their start, or switch to a Rust-brain setup like the CLI parity test (`import --no-embed`, then `extract all --source db`)? This decides whether Tier 1 tests run unchanged.
- Is byte-identical JSON required for `doctor --json` and CLI help, or is shape-level parity enough for v1? The golden format supports both.
- Is the MCP HTTP transport (`serve --http`, OAuth, member tokens) in scope for the first Rust release? About 20 Tier 1 files depend on it.
- Should the Tier 2 unit logic be ported into the Rust crates, or should only the E2E and golden fixtures be shared?
- Should the `public-surface.json` checklist be the release gate for parity?

---

## Part D. Rust test surfaces

This part maps the tests that exercise the Rust engine at `cc206354a3`. It covers the Cargo tests in `rust/`, the Bun tests that load the Rust addon, and the CI workflow that runs them. The engine source (`src/core/rust-engine.ts`, `src/core/rust-engine/`, `src/shadow/`) belongs to other maps. This part names those paths only to say which tests cover them.

### The `rust/` workspace

- `rust/Cargo.toml` has members `crates/*`, which are `gbrain-napi`, `gbrain-sim` and `gbrain-store`. The edition is 2024 and `rust-version` is 1.100. The toolchain file `rust/rust-toolchain.toml` pins channel `1.100.0`. `rust/target/` is git-ignored.
- `rust/bench` and `rust/concurrency-bench` are standalone workspaces outside the member list. A `cargo test` in `rust/` does not build them.
- `gbrain-store` has `gbrain-sim` as a dev-dependency (`rust/crates/gbrain-store/Cargo.toml:28`) and an optional `fjall` feature.
- `rust/` holds 760 `.rs` files and about 296,650 lines. The number of `#[test]` and `#[tokio::test]` lines was counted with `rg -c '#\[(tokio::)?test\b'`. The tests were not run.

| Crate | `#[test]` lines in `src/` | `#[test]` lines in `tests/` | Notes |
|---|---|---|---|
| `gbrain-store` | 951 in 175 of 369 `src` files | 1,285 | 184 top-level `tests/*.rs` files, each its own test binary, plus `tests/common/mod.rs`, `tests/fixtures/` and `tests/memory_env` |
| `gbrain-napi` | 14 in 3 files | 0 | 168 `src` `.rs` files |
| `gbrain-sim` | 19 in 5 files | 3 (`tests/toy_wal.rs`) | 8 `src` `.rs` files |
| `rust/bench` (outside the workspace) | 38 | not counted | 23 `.rs` files, including `tests/sim_kill.rs` |
| `rust/concurrency-bench` (outside the workspace) | 0 | not counted | 2 `.rs` files |

The three workspace crates have 2,276 test lines in all (2,272 in `src/` and `tests/`, plus 4 in `crates/gbrain-store/examples/keyword_scale.rs`, which `Cargo.toml:31-33` builds with `test = true`). All of `rust/` outside `target/` has 2,314, which adds the 38 in `rust/bench`. The most common name prefixes in `gbrain-store/tests/` are `facts_` (27 files), `cli_` (21), `jobs_` (9), `withdrawal_` (5), and `takes_`, `repair_`, `page_`, `oauth_`, `link_` and `access_` (4 each).

`rust/crates/gbrain-store/tests/fixtures/` holds `english_stem.tsv`, `fact_fingerprints.json`, `graph-parity.json`, `regen-search-goldens.ts`, `shadow_seed_v0_60_766/` (`README.md`, `generate.rs`, `rows.json`, `store.json`), `ts_parse.json` and `tsearch.json`.

### Deterministic simulation

`rust/crates/gbrain-store/tests/sim.rs` runs the store on redb over the fault-injecting disk from `gbrain-sim` (`rust/README.md`, "Deterministic simulation", line 156). A seed fixes the simulated clients, the clock and ids, and where the disk crashes, tears a write, fails an fsync or lies about one. After a reboot, the recovered records must equal a prefix of the acknowledged commits, and the store invariants must hold. The default is 200 seeds per kind. `GBRAIN_SIM_SEEDS` and `GBRAIN_SIM_SEED` override the count and replay one seed. A control run in which every fsync lies must report violations, or the harness is blind.

This is the Rust counterpart of the TypeScript crash and lock tests in Part B. The two do not share scenarios.

### Smoke checks and build timing

- `bun rust/smoke/run.ts` is a plain script and not a `bun test` run, because the repository's test preloads can strip `GBRAIN_*` variables (`rust/README.md:44-70`). The files in `rust/smoke/` are `run.ts`, `cases.ts`, `addon.ts`, `exit-child.ts`, `selfcheck.ts` and `smoke.test.ts`.
- The smoke cases cover addon metadata, a timer firing during native work, typed arrays, a panic turning into `internal_error`, cancel, shutdown, pool bounds, the callback queue, `process.exit(0)` during native work, and a `bun build --compile` executable.
- `rust/scripts/` holds `build.ts`, `export-corpus.ts`, `fact-fingerprint-fixture.ts`, `gen-parser-actions.ts`, `gen-parser-charclass.ts`, `graph-parity-golden.ts`, `release-addon.ts` and `lib/`. `scripts/rust/large-store-fixture.ts` and `scripts/dev/rust-engine-bootstrap.sh` sit outside `rust/`.
- Recorded build times (8-core, 30 GB host, from `rust/README.md:83-95`, not re-measured): first `cargo test` from an empty `target/` 7.3 s, first release build 8.7 s, first clippy 3.6 s.
- Rust is not needed to build, test or run the TypeScript side. A brain config with `engine: 'rust'` and an absolute `database_path` opens through `src/core/engine-construct.ts`, and the addon loader is `src/core/rust-engine/addon-loader.ts`. `engineBuild` is a SHA-256 of the Rust sources.

### Bun tests that load the addon

`bun run rust:build` (`package.json:52`) writes the addon to `rust/target/addon/gbrain_engine.<target>.node`. Most of the tests below skip without it. A flag in the next section makes a missing addon an error.

| File | What it covers |
|---|---|
| `test/rust-engine-store.test.ts` | The engine on the real store through the napi addon, mapping error codes to the typed errors PGLite callers catch |
| `test/rust-engine-shell.test.ts` | `openRustEngine` over a fake store. The shell reports only the capabilities whose every member the store serves, and refuses the rest with `engine_capability_missing` |
| `test/rust-engine-differential.test.ts` | Raw values from the same calls on PGLite and Rust. Each scenario is `equal` or `refused` |
| `test/rust-engine-store-snapshot.test.ts` | Store snapshots |
| `test/rust-engine-transaction-gate.test.ts` | The writer gate on forced shutdown and cancelled waits |
| `test/rust-engine-private-reads.test.ts` | `excludePrivate` reads (swap criterion 6) |
| `test/rust-engine-withdrawn-lead.test.ts` | A withdrawn world claim stays out of a large page's lead on a Rust brain |
| `test/rust-cli-parity.serial.test.ts` | The CLI parity run described below |
| `test/rust-cli-source-target.test.ts` | A selected source never falls back to the cross-source view on a Rust brain |
| `test/rust-engine-addon-install.test.ts` | Addon install. It is also the release dry-run check (`release.yml`, job `rust-addon-dry-run-check`) |
| `test/shadow-seed.test.ts` | The shadow seed from a real PGLite primary. The Postgres twin is `test/e2e/shadow-seed.test.ts` |
| `test/shadow-follow.test.ts` | Shadow follow with the real addon. Scenarios are in `test/helpers/shadow-follow-scenarios.ts` |
| `test/shadow-write-compare.test.ts` | Write comparisons for swap criterion 5 (Postgres twin `test/e2e/shadow-write-compare.test.ts`) |

File counts by name pattern, found with `ls`:

| Pattern | Files |
|---|---|
| `test/rust-*.test.ts` | 40, of which 22 are `rust-engine-*` and 11 match `rust-owner-ipc*` |
| `test/shadow-*.test.ts` | 40 |
| `test/e2e/shadow-*.test.ts` | 16 |
| `test/engine-parity/*.test.ts` | 61 |
| `test/e2e/engine-parity*.test.ts` | 3 (no Rust arm) |
| `backup-rust-*` | 4 |
| `resident-owner-rust-delegates`, `shared-skills-rust-publication` | 1 each |

Every row except `test/e2e/engine-parity*.test.ts` adds up to 163 files (40 + 40 + 16 + 61 + 4 + 2). The 3 E2E parity files are not in that total.

### Environment variables

| Variable | Effect |
|---|---|
| `GBRAIN_TEST_RUST_ARM=1` | Adds the Rust engine as an arm to every `test/engine-parity/` file (`test/engine-parity/rust-arm.ts:25`) |
| `GBRAIN_TEST_RUST_ENGINE_ADDON` | The addon path for the Rust arm. The default is `rust/target/addon/gbrain_engine.<target>.node` (`rust-arm.ts:48-51`). The preload strips `GBRAIN_RUST_ENGINE_ADDON`, so tests read this name |
| `GBRAIN_TEST_RUST_ADDON_REQUIRED=1` | A missing addon fails the run instead of skipping. Used by the store, shell, differential and snapshot lanes (`rust-engine.yml:315-316`) |
| `GBRAIN_TEST_REQUIRE_RUST_ADDON=1` | The same rule under a second name. Used by the receipt lanes and `rust-cli` (`rust-engine.yml:336`, `:414`). `shadow-follow` sets both names (`:512-513`) |

Both spellings exist in different files, so a new Rust test must use the one its sibling files read.

### The parity suite and its Rust arm

`test/engine-parity/` holds 67 files. 61 are `*.test.ts`. The others are `harness.ts` (492 lines), `rust-arm.ts` (130), `arm-capabilities.ts` (77), `coverage.ts` (340), `coverage.tsv` (656 lines) and `chunk-fixtures.ts`. There are 557 lines that match `parityTest(` across 60 `*.test.ts` files. Three more matches are comment lines in `harness.ts` (1) and `coverage.ts` (2), and `coverage.test.ts` has none.

- `parityArms(backends)` (`harness.ts:298`) selects `[...backends, ...(rustArmRequested() ? ['rust'] : [])]` (line 300). In the normal unit lane the flag is off, so parity files run PGLite only, and Postgres when `DATABASE_URL` is set.
- The Rust arm opens a new brain directory per case (`openRustArm` at line 91, `resetRustArm` at line 110). `resetArm` (line 165), `createSource` (186), `archiveSource` (204), `enableBeliefCoverage` (222) and `restrictFolder` (239) are harness-only helpers that branch on the backend. The Postgres reset deletes rows under the replica role and keeps `schema_version`, `page_generation_clock` and `persistence_brain`.
- `checkRustArm` (line 413) compares the Rust outcome with the reference outcome, `results[0]` (the first arm, which is PGLite when it is listed first), using `toEqual` (line 452) for every declared member (line 448). Lines 368 and 373 are the PGLite and Postgres comparison inside `parityArms`.
- A case that reaches a member that refuses must end on the typed `engine_capability_missing` refusal. A refusal caught on the way to another outcome does not count.
- `loadRustArmAddon` (`rust-arm.ts:55`) fails the run when the addon is missing, because an arm that was asked for never skips.
- Expected divergences live in `test/rust-expected-divergence/<family>.tsv`, with columns for file, case name, normalizer and reason, separated by tabs (`readDivergences`, `rust-arm.ts:121`). `DIVERGENCE_NORMALIZERS` (line 98) has one entry, `ranking-order-and-score`. Its code comment says keyword ranking is BM25 (design D5). The store also holds a `ts_rank` and `ts_rank_cd` port (`rust/crates/gbrain-store/src/keyword.rs:15`, `:24-25`) next to a BM25 doc comment (`src/search.rs:3`), so whether keyword ranking diverges at this commit is not shown (unverified). `test/rust-expected-divergence/search.tsv` has no data rows. A divergence row never excuses a thrown error, and when a case matches again the run fails until the row is removed.
- `arm-capabilities.ts` sets `PARITY_ARMS = ['pglite', 'postgres', 'rust']` (line 25) and `EngineCapability = 'raw_sql' | 'schema_migration_lock'` (line 29). `armCapabilities` (line 46) gives the Rust arm an empty set (line 50). `raw_sql` refuses on Rust, and `schema_migration_lock` is `n/a:postgres-only`.
- `coverage.ts` reads `src/core/engine.ts` and `src/core/engine-members/*.ts` with the TypeScript compiler API (`interfaceMethods()`, lines 178-206). `methods` must be an array literal of string literals. `coverage.test.ts` fails when `coverage.tsv` is stale, and `bun test/engine-parity/coverage.ts --write` refreshes it. The file says `covered: 332/579` (line 9). The per-arm columns use `yes`, `serves`, `refuses:<capability>`, `n/a:<why>` and `-`.
- `test/rust-arm-harness.test.ts` tests `checkRustArm` with fabricated outcomes, so the harness itself is covered without the addon.

The coverage file counts 579 members, and the sibling maps count 581 BrainEngine members. The gap is two properties. `interfaceMethods()` walks `BrainEngine` and its `extends` chain and keeps only method signatures and function-typed properties, so it skips `kind` and `capabilities`. The sibling maps count 423 members declared in `engine.ts` plus 158 in `engine-members`, 581 in all, with those two properties included. `coverage.tsv` has 579 data rows (332 `yes` and 247 `no` in the covered column).

### CLI parity through the engine config

`test/rust-cli-parity.serial.test.ts` runs the same CLI read commands with `--json` on a PGLite brain and a Rust brain. Both brains come from `test/fixtures/rust-cli-parity-brain` (20 pages) through `import --no-embed` and then `extract all --source db`. Each command ends as one of three results.

- `equal`. The two outputs match.
- `refused`. The Rust brain returned the typed `engine_capability_missing` refusal.
- `diverged`. The outputs differ, and the test fails.

When a setup write was refused on Rust, a `mirror` PGLite brain is the reference. A CLI that cannot select the Rust engine marks every command `no-engine`. The test skips without the addon unless `GBRAIN_TEST_REQUIRE_RUST_ADDON=1`. It is the closest existing match to the black-box idea in Part C, and it needs no second binary because the engine comes from the brain config.

### The `rust-engine.yml` workflow

`.github/workflows/rust-engine.yml` has 631 lines and six jobs. It uses no secret.

| Job | Line | Timeout (min) | What it runs |
|---|---|---|---|
| `scope` | 124 | 5 | Decides, from the changed files of a pull request, whether `rust/` changed and whether the macOS addon cell runs (`rust-engine.yml:148-157`) |
| `checks` | 162 | 25 | `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`, `cargo test --locked`, then cargo-deny for licenses, bans and sources, and for advisories only when `scope.rust == 'true'` (lines 211-237) |
| `addon` | 241 | 30 | Builds the addon with `bun run rust:build` (line 297) on a matrix of runners, runs `bun rust/smoke/run.ts` (line 304), then the Bun tests below |
| `shadow-follow` | 436 | 40 | The shadow follow tests against a `pgvector/pgvector:pg16` service, lane `shadow-follow-pg` (line 520) |
| `keyword-goldens` | 532 | 15 | Named "Keyword search goldens match PostgreSQL 18.6". Runs `gen-parser-actions.ts`, `gen-parser-charclass.ts` and `regen-search-goldens.ts` (lines 560, 565, 570) |
| `without-rust` | 572 | 20 | Removes `cargo`, `rustc` and `rustup` from `PATH`, runs `bun run build` and `./bin/gbrain --version`, then fails if `rust:build` succeeds (line 628) and expects "cargo was not found" in its log (line 631) |

In the `addon` job:

- With `GBRAIN_TEST_RUST_ADDON_REQUIRED=1` and `GBRAIN_TEST_RUST_ARM=1` (lines 315-316) it runs `rust-engine-store`, `rust-engine-shell`, `rust-engine-differential` and `rust-engine-store-snapshot`, then every `test/engine-parity/*.test.ts` file in its own Bun process.
- It runs `test/rust-engine-addon-install.test.ts` (lines 323-328).
- With `GBRAIN_TEST_REQUIRE_RUST_ADDON=1` (lines 336-385) it runs more lanes through receipts, then `require-executed-tests.ts` for the `rust-store` lane (line 390).
- It runs the `rust-private-reads` lane (line 400) and the `rust-cli` lane for `rust-cli-parity.serial` and `rust-cli-source-target` (line 418).
- It uploads the `.node` file as an artifact (line 423) with `retention-days: 90` (line 429).

Triggers and event parity (header comment, `rust-engine.yml:34-48`):

- The triggers are `pull_request` (line 51, path-filtered), `push` to master (line 81), `workflow_dispatch` (line 105) and a nightly cron `17 7 * * *` (line 107).
- The macOS addon cell runs on pushes to master, dispatch, and pull requests that change `rust/**` or the loader files.
- cargo-deny advisories and `keyword-goldens` run on a pull request only when `rust/**` changes. `shadow-follow` runs on every event except the schedule.
- The path lists include `test/rust-cli-parity.serial.test.ts` and `test/fixtures/rust-cli-parity-brain/**` (lines 71-72, and 102-103 for push).
- The path lists name `**/test/rust-unit-arms.txt` and `**/scripts/rust-unit-arms.ts`, and the header comment says they arrive in a later change. Neither file exists at this commit.

`release.yml` also builds the addon for `linux-x64-glibc` (on Ubuntu 22.04, so glibc 2.35 and newer) and `darwin-arm64`, packages it, checks it with `test/rust-engine-addon-install.test.ts`, and smoke-tests it (`rust-addon-smoke`). The `addon_dry_run` input builds, packages and checks the addon and publishes nothing.

### Parity risks

- 332 of 579 callable engine members have a harness case in the coverage list, and a `serves` or `refuses` entry is not the same as a full pass. Read `coverage.tsv` for the column of each member before counting a member as ported.
- Most of the 6,281 unit files never run against Rust, because only `parityTest` files join the arm and only with the flag set. A Rust regression that touches a member covered by a `testBackends()` file alone is not caught in CI.
- Keyword ranking may differ from the Postgres implementation (the code comment says it does, but the store also ports `ts_rank`; unverified), and the register of accepted divergences is empty. Any accepted difference needs a new row, and the run fails if the row becomes stale.
- Two spellings of the required-addon flag mean a new file can skip silently in CI. `require-executed-tests.ts` catches a lane that ran no test, but it does not catch one file that skipped inside a lane that ran others.
- The Cargo tests and the Bun parity tests live in different lanes. A change to `rust/` runs both through `rust-engine.yml`, but a change to a TypeScript test file under `test/` that only the Rust job runs is not part of the cheap tier on a pull request unless it matches the path list.
- The unit-lane `test/postgres-unit-arms.txt` mechanism has no Rust twin, so a new unit suite does not get a Rust arm without being rewritten as a `parityTest`.

### Open questions

- Should the Rust arm join the unit lane through a list like `test/postgres-unit-arms.txt`, or stay limited to `test/engine-parity/`?
- Should the two required-addon flag names become one?
- Should the register of expected divergences gain rows for keyword ranking, or should ranking parity be measured against a separate quality oracle?
- Should the TypeScript crash scenarios be ported to the `gbrain-sim` simulation, or kept as PGLite and Postgres tests only?

### Owned by other maps

- `src/core/rust-engine.ts`, `src/core/rust-engine/` and `src/shadow/` internals.
- The store format, the key-value layout and the redb choice (see [storage-engine.md](./storage-engine.md)).
- The BrainEngine member list that `coverage.tsv` is checked against, and the operation, CLI and MCP surface counts in the sibling maps.
