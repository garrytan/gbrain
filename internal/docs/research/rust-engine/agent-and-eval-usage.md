# Usage: how gbrain-evals and gbrain's agent docs use the gbrain CLI and MCP

Facts refreshed to gbrain master `cc206354a3` (2026-11-29, VERSION `0.60.786.0`) and gbrain-evals `1e9bd7e6f` (2026-11-28, read only). Every gbrain fact below cites `cc206354a3` unless a line says it is about the commit the eval pins. The eval pins its own gbrain commit, `3a360389f152e62ccb627ab96eccfad8a9204e75` (VERSION `0.60.776.0`), which is not master (`gbrain-evals/package.json:69`). Inventories are in `docs/research/rust-engine/data/`. Counts come from rg and small Python scans over the working trees. The scan scripts are scratch files in `/var/tmp/p2eu/`, outside any repo. Section 4 lists each method. Nothing in the eval repository was modified.

## 0. Summary

- **gbrain-evals is a library consumer first.** 139 `.ts` files import a `gbrain/…`, `gbrain-cues/…` or `gbrain-reader/…` subpath. 88 are under `eval/` (85 of them under `eval/runner/`), 48 under `test/` and 3 under `docs/`. Distinct specifiers are 17 `gbrain/*`, 9 `gbrain-cues/*` and 5 `gbrain-reader/*` (section 1a).
- **Library imports go past the exports map.** Runners also load gbrain source files by path. 162 distinct `src/…` paths appear as string arguments in 119 non-test eval files. 18 of the 162 match a `package.json` `exports` target and 144 are path-only (for example `src/cli.ts`, `src/mcp/dispatch.ts`, `src/commands/*.ts`). A Rust binary cannot satisfy these contracts directly.
- **The eval pins gbrain by commit, not by branch.** `package.json:69-71` pins `gbrain` to `3a360389f152…`, `gbrain-cues` to `939232f17463…` and `gbrain-reader` to `e78f1c38b947…`. The `gbrain` pin is ten VERSION steps behind this map's pin. The `package.json` `exports` map is the same at both commits (31 entries).
- **CLI and MCP use is real but narrow.** 45 distinct CLI verbs appear in eval argv (sites in 1b). 46 distinct operation names are called at 191 call sites in 42 files (1c). Most CLI use is harness setup (`init`, `config set`, `sources add`, `auth register-client`), quiescence checks (`doctor --json`, `jobs list --json`) and the generic `gbrain call <op> <json>` bridge.
- **The only language-neutral seam is HTTP protocol v1.** `eval/systems/PROTOCOL.md` defines an HTTP shim (`/health`, `/capabilities`, `/reset`, `/ingest`, `/finish`, `/retrieve`, `/delete_source`, optional `/answer` and `/entities`). A system is selected with `--system <http URL>`. A Rust service that implements the protocol can run without touching TypeScript. The Python `gbrain-defaults` shim and the `harness-provider` gbrain provider show a second seam. Both drive the binary through CLI calls and MCP stdio.
- **Classification (252 CLI commands).** Agent-core 16, agent-occasional 107, admin/maintenance 93, setup/install 18, dev/eval-only 10, hidden/internal 8. **MCP (224 operations).** Agent-core 16, agent-occasional 76, admin/maintenance 113, hidden/internal 19. The 19 hidden operations are the `cliOnly` ones, which are not in the public contract. Rules and judgment calls are in section 3.

## 1. gbrain-evals: every way it touches gbrain

### 1a. Library imports

The package dependency is `"gbrain": "github:garrytan/gbrain#3a360389f152e62ccb627ab96eccfad8a9204e75"` (`gbrain-evals/package.json:69`). `gbrain-cues` and `gbrain-reader` are separate pins of the same repository (lines 70-71).

gbrain's `package.json` has 31 `exports` entries (`exports` at line 16), `main` is `src/core/index.ts` (line 12), and `bin.gbrain` is `src/cli.ts` (line 14). The `exports` map is identical at `3a360389f152` and at `cc206354a3`. It makes `gbrain/<subpath>` resolve for a package consumer. Every `gbrain/*` specifier the eval uses is in that map.

Counts are distinct files per specifier (static `from`, dynamic `import()` and `require`), from `scan_imports.py`. The last column counts dynamic `import()` sites.

| specifier | in exports map | files, all dirs | files under eval/ | dynamic sites |
|---|---|---:|---:|---:|
| `gbrain/ai/gateway` | yes | 58 | 38 | 17 |
| `gbrain/pglite-engine` | yes (`./pglite-engine`) | 51 | 37 | 9 |
| `gbrain/types` | yes (`./types`) | 27 | 22 | 0 |
| `gbrain/operations` | yes | 26 | 24 | 10 |
| `gbrain/engine` | yes | 23 | 20 | 0 |
| `gbrain/config` | yes | 20 | 13 | 8 |
| `gbrain/import-file` | yes | 20 | 18 | 7 |
| `gbrain/search/hybrid` | yes | 18 | 16 | 4 |
| `gbrain/core/skillopt` | yes | 16 | 9 | 0 |
| `gbrain/extract` | yes (`./extract`) | 7 | 6 | 1 |
| `gbrain/embedding` | yes | 5 | 5 | 1 |
| `gbrain/link-extraction` | yes | 5 | 4 | 0 |
| `gbrain/think` | yes | 3 | 3 | 0 |
| `gbrain/ai/invocation-guard` | yes | 2 | 1 | 0 |
| `gbrain/core/model-pricing` | yes | 1 | 1 | 0 |
| `gbrain/search/expansion` | yes | 1 | 1 | 0 |
| `gbrain/transcription` | yes | 1 | 1 | 1 |

Other packages. `gbrain-cues` has 9 specifiers and 25 file-hits summed over specifiers (`ai/gateway` 6, `pglite-engine` 4, `config` 3, `operations` 3, `import-file` 2, `memory-cues` 2, `search/hybrid` 2, `types` 2, `engine` 1). `gbrain-reader` has 5 specifiers and 11 file-hits (`eval/longmemeval/reader` 5, `ai/gateway` 2, `ai/invocation-guard` 2, `core/model-pricing` 1, `types` 1). The `gbrain-reader` pin `e78f1c38b947` is VERSION `0.59.0.0` and its `exports` map has 27 entries. All 5 specifiers are in it. The `gbrain-cues` commit `939232f17463…` is not in the local gbrain repo, so its `exports` map was not checked (unverified).

Totals. 139 distinct `.ts` files import one of the three packages. 88 are under `eval/` (85 under `eval/runner/`), 48 under `test/` and 3 under `docs/`. 28 files use a dynamic `import('gbrain/…')` or the same form for the other two packages. The most common dynamic specifiers are `gbrain/ai/gateway` (17 sites), `gbrain/operations` (10), `gbrain/pglite-engine` (9), `gbrain/config` (8) and `gbrain/import-file` (7).

Path-based imports (the bigger contract). `eval/runner/gbrain-under-test.ts` documents that runners import gbrain modules "by absolute path under the chosen root" so that a copied checkout (`--gbrain <checkout>@<ref>`) is measured (`gbrain-under-test.ts:15`). `importGbrain` does the load with `import(join(gut.root, subpath))` (`gbrain-under-test.ts:117`). It appears in 88 `.ts` files, 76 of them under `eval/`. `eval/runner/adapters/gbrain-inline.ts` does the same for an optional `productRoot` (`:68`, `loadProduct` at `:95` and `:188`, root resolved at `:201`). `scan_src2.py` counts `src/…` string literals that are passed as call or array arguments in non-test `eval/` files.

- 162 distinct `src/…` paths, in 119 non-test eval files.
- 18 of the 162 are exports targets. They are `src/commands/extract.ts`, `src/core/ai/gateway.ts`, `src/core/ai/invocation-guard.ts`, `src/core/config.ts`, `src/core/embedding.ts`, `src/core/engine-factory.ts`, `src/core/import-file.ts`, `src/core/link-extraction.ts`, `src/core/markdown.ts`, `src/core/model-pricing.ts`, `src/core/operations.ts`, `src/core/pglite-engine.ts`, `src/core/search/evidence-delivery.ts`, `src/core/search/hybrid.ts`, `src/core/skillopt/index.ts`, `src/core/think/index.ts`, `src/eval/longmemeval/reader.ts` and `src/version.ts`.
- 144 are path-only, so a package import cannot reach them. Examples are `src/cli.ts` (24 files), `src/mcp/dispatch.ts` (10), `src/core/postgres-engine.ts` (8), `src/core/search/mode.ts` (8), `src/mcp/server.ts` (6), `src/mcp/tool-defs.ts` (4), `src/core/eval-contradictions/runner.ts` (4) and `src/core/chunkers/token-estimate.ts` (4).
- 156 of the 162 paths exist at the eval's gbrain pin `3a360389f152`. The other 6 are `src/core/memory-cues/{settings,types,providers,evidence,index,windows}.ts`, which belong to the `gbrain-cues` pin.
- The most used paths are `src/core/ai/gateway.ts` (49 files), `src/core/pglite-engine.ts` (47), `src/core/import-file.ts` (33) and `src/core/operations.ts` (31). All four are also exports targets, so the path is valid whether or not the package is used.

Typed contract. The `GbrainModules` interface the in-process TypeScript system takes (`eval/runner/systems/gbrain.ts:37-41`) requires three symbols, `PGLiteEngine`, `importFromContent` and `hybridSearch`. `eval/runner/systems/gbrain-agent.ts:121-131` loads eight modules by path. They include `src/mcp/dispatch.ts`, `src/mcp/tool-defs.ts`, `src/core/operation-manifest.generated.ts` and `src/mcp/server.ts`. It calls `dispatchToolCall` in process (`gbrain-agent.ts:228`).

Impact for Rust. Each of these is a TypeScript-level contract. They are functions and classes with TypeScript signatures, engine handles and `BrainEngine` objects. A Rust binary cannot satisfy any of them. Runners in these 88 + 48 files would need a protocol or process boundary. The exports-map list is the minimum and the path-only list is larger.

### 1b. CLI invocations (spawn/exec of `gbrain …`)

Method. Each site below was read at file and line. A path that starts with `eval/` is relative to the eval root. Any other path is under `eval/runner/`, except `shim.py`, `gbrain_provider.py` and `bridge.py`, which section 1c and 1d name in full. The `scripts/` path is also relative to the eval root. "Argv only" means the argument array is built but the call does not run in that file. The last column lists what the code reads from stdout. "Not read" means the code checks only the exit code or ignores the output. "Not checked" means I did not read what the caller does with the output (unverified).

| invocation (argv, in order) | where | what the eval reads |
|---|---|---|
| `init --pglite --path <dir> --embedding-model <m> --non-interactive` | `cat40/gbrain-arm.ts:396`, `p5-brain.ts:160` (with `--embedding-dimensions 64` and no `--non-interactive`), `memory-trust/flag-rate.ts:149`, `facts-absorb-gate.ts:190` | not read |
| `init` with other flags | `--no-embedding` at `p5-agent.ts:72` and `system-one-jev.ts:310`; `--migrate-only` at `eval-engine.ts:303`; `--mcp-only --issuer-url …` at `person-isolation-fuzz.ts:564`; `--pglite --json` at `eval/systems/gbrain-defaults/shim.py:678`; `--pglite --db-only --non-interactive --json` at `eval/harness-provider/mpw/gbrain_provider.py:355` | the shim requires `status == "success"` (`shim.py:679`) |
| `config set <key> <value> [--force]`, `config get <key>`, `config unset <key>` | `p5-brain.ts:164-165`, `p5-agent.ts:73`, `facts-absorb-gate.ts:191`, `p4-stream/run.ts:207`, `chronicle-lift.ts:224`, `cat41/scenarios.ts:431`, `system-one-jev.ts:313`, `shim.py:735` and `:1168`, `gbrain_provider.py:364`, `:445` and `:448` | `config get` stdout text (`p5-brain.ts:165`) |
| `sources add <name> --path <dir> [--force]`, `sources default <name>` | `p5-brain.ts:161-162`, `lifecycle-experiment.ts:212-213`, `cat40/gbrain-arm.ts:416-417` | not read |
| `sources writer status --json` | `cat40/gbrain-arm.ts:511` | `local_process_ingress`, and whether it has a `draining` key (`:514-515`) |
| `auth register-client <id> --grant-types client_credentials --scopes … --source <s>` | `p5-brain.ts:168`, `lifecycle-experiment.ts:217`, `lifecycle/slice.ts:265`, `n6-postgres-http.ts:363`, `person-isolation-fuzz.ts:384` | not checked |
| `access member add\|link\|source add\|disable`, `access rule add` | `person-isolation-fuzz.ts:377-380`, `:1012` | not checked |
| `serve --surface <starter\|full\|verbs>` (stdio MCP) | spawn in `cat40/gbrain-arm.ts:93` through `McpClient` (`:60`); callers at `cat40/gbrain-arm.ts:482,571,579`, `memory-trust/flag-rate.ts:156` (`full`), `p5-agent.ts:107` (`full`), `p8-write-cost.ts:105` (`full`), `facts-absorb-gate.ts:196` (`full`), `p4-stream/run.ts:212` (`starter`), `t0/parity.ts:125` (`starter`), `cat41-agent-operator.ts:255` (loops over `verbs`, `starter`, `full`); `shim.py:794` | MCP JSON-RPC responses |
| `serve` with no surface flag | `gbrain_provider.py:425`, `cat41/scenarios.ts:447` | MCP JSON-RPC responses |
| `serve --http [--bind 127.0.0.1] --port <p>` | `n6-postgres-http.ts:371`, `person-isolation-fuzz.ts:452`, `cat41/scenarios.ts:394`, `nightly/smokes/harness.ts:174` | HTTP MCP |
| `hook session-start\|user-prompt\|compact` | `p4-stream/hooks.ts:16`, `t0/delivery.ts:76`; the hook command string is written into Claude Code settings at `t0/parity.ts:48` | stdout (`additionalContext` for `user-prompt`, per `p4-stream/hooks.ts`) |
| `sweep --once [--source <s>] [--budget-ms N] --json` | `p5-brain.ts:194`, `engine-bench/surface-parity.ts:666` | `report.skipped[].reason`. `p5-brain.ts:196` fails on any reason that ends in `_error` |
| `jobs list --json [--limit N] [--status S]` | `shim.py:601` and `:612` (quiesce gate) | JSON array. Each job's `status` is checked against `PENDING_JOB_STATES` (`shim.py:122`). The shim retries per state with `--limit 1000000` when a page hits `JOBS_LIST_LIMIT` (`shim.py:123`, 1000) |
| `jobs stats --json`, `jobs work --concurrency N`, `jobs get`, `jobs list` | `p8-write-cost.ts:132,138`, `memory-trust/flag-rate.ts:182`, `facts-absorb-gate.ts:211`, `nightly/smokes/ingest-retry-across-upgrade.ts:87,89,102` | not checked |
| `doctor --json` | `shim.py:690` (install), `shim.py:1019` (quiesce rounds); the verdict is `doctor_gate` (`shim.py:391-417`) | `checks[]` by `name`. `connection` (`details.reason == "live_serve"`, message `Connected, N pages`), `embeddings` (message `X% coverage, N missing`), `stale_embedding_effects.status`, `facts_drain.details.backlog`, `auto_chronicle.details.pending`, `queue_health.details.depth`. A check with `status == "fail"` makes the brain not clean. A `warn` check is only listed |
| `search modes --json` | `shim.py:751`, `cat40/rerank-pool-replay.ts:688` | `active_mode` and each `resolved` entry's `value` (`shim.py:757-758`) |
| `models --json` | `shim.py:752`, `gbrain_provider.py:374` | each `tiers` entry's `resolved` and each `per_task[]` entry's `key` and `resolved` (`shim.py:759-760`). The shim reads the `models.think` task from that copy (`shim.py:913`) |
| `apply-migrations --yes --non-interactive --no-autopilot-install` | `shim.py:681`, `gbrain_provider.py:358`, `nightly/smokes/harness.ts:309` | exit code |
| `post-upgrade --no-autopilot-install` | `nightly/smokes/upgrade-from-old.ts:62` | not checked |
| `embed --stale [--catch-up] [--dry-run]` | `cat40/gbrain-arm.ts:439,451` | not checked |
| `extract --stale [--catch-up]` | `cat40/gbrain-arm.ts:433`, `lifecycle-experiment.ts:160`, `p5-agent.ts:81,115` | not read |
| `extract-conversation-facts --source-id default --max-cost-usd <n> --json --yes` | `shim.py:1088`, `eval/workload-suites/bench.ts:258` | stdout after the first `{` (`bench.ts`) |
| `repair safe-chunks --source default [--apply] --json` | `shim.py:1104,1106` | `results[]` entries with `kind == "safe-chunks"` and their `affected` count |
| `maintain --unattended --json`, `maintain --status --json` | `TRIGGERS` at `shim.py:133`, status read at `shim.py:1400` | not checked |
| `import <dir> [--no-embed] [--json]` | `p5-agent.ts:80`, `chronicle-lift.ts:227`, `cat41/scenarios.ts:158,168`, `cat41-agent-operator.ts:253`, `cat41/brief-scenarios.ts:89`, `engine-bench/surface-parity.ts:696,714`, `entity-h2h/run.ts:229` | not checked |
| `put <slug>` (stdin markdown), `sync [--source <s>] [--no-pull] [--full]`, `delete <slug>` | `predictive/cli-arm.ts:147,151`, `person-isolation-fuzz.ts:382,1092`, `lifecycle-experiment.ts:156`, `nightly/smokes/managed-sync.ts:76` | exit code |
| `remember <text> --entity <slug> --provenance …` | `cat41/scenarios.ts:159,169`, `cat41/brief-scenarios.ts:98,108`, `person-isolation-fuzz.ts:383` | not read |
| `recall [--since D] [--limit N] --json` | `predictive/cli-arm.ts:193`, `person-isolation-fuzz.ts:533`, `nightly/smokes/query-contract.ts:13` | not checked |
| `call <op> <json>` (generic bridge) | `facts-absorb-gate.ts:171` (`recall`), `lifecycle/drivers.ts:93`, `p4-stream/run.ts:209` (`put_page`), `predictive/cli-arm.ts:272`, `cat41/scenarios.ts:176`, `cat41/brief-scenarios.ts:96` (`add_timeline_entry`), `engine-bench/surface-parity.ts:702` | `facts[].id` for the `recall` call (`facts-absorb-gate.ts:173`). The others return the op result |
| `get`, `list`, `search`, `query`, `backlinks`, `tags`, `timeline`, `stats` | `engine-bench/surface-parity.ts:148-154` (parity probes), `nightly/smokes/*` (`query-contract.ts:18`, `managed-sync.ts:74`, `upgrade-from-previous.ts:59,87`), `cat41/scenarios.ts:186` (`stats`) | not checked |
| `dream [--phase chronicle] --json`, `export --dir <d>` | `chronicle-lift.ts:237`, `person-isolation-fuzz.ts:1057`, `predictive/cli-arm.ts:183`, `engine-bench/surface-parity.ts:687` | not checked |
| `core add <slug> --priority N` | `p4-stream/run.ts:210` | not read |
| `schema active\|fork\|validate\|use`, `dedupe --preview --json` | `entity-h2h/run.ts:188-199`, `entity-h2h/run.ts:233` | `schema active` stdout line `Active pack: <name>` (`:188`). `dedupe` stdout is parsed as JSON (`:233`) and its fields were not checked |
| `beliefs enable --source <s>`, `decide status --json` | `lifecycle/slice.ts:248,252` | `decide status` stdout is parsed for `slots[].slot` and `slots[].effective` (`:254-255`) |
| `decide dataset\|enable\|judge-agreement` | `system-one-jev.ts:326,330,336` (`dataset`), `:468` (`enable triage --yes`), `:271` (`judge-agreement`). `decide calibrate` is only printed at `:290` | not checked |
| `memory-proposals show <id>`, `trust review --json` | `person-isolation-fuzz.ts:1008`, `memory-trust/flag-rate.ts:185` | not checked |
| `setup <harness> --gbrain-bin … --no-capture …` | `cat41/brief-scenarios.ts:113` | not checked |
| `eval longmemeval …`, `eval brainbench …` | `system-one-jev.ts:264,269` and `cat34-brainbench-memory.ts:268` build argv; `scripts/run-shootout-phase1.sh:188` is a shell call | not checked |
| `--version` | `lifecycle/builds.ts:141`, `shim.py:694` | last stdout line (`shim.py:694`) |
| `remember …`, `get <slug> --lines …`, `sources list`, `git commit-push …` (argv only) | `eval/generators/write-contract-gen.ts:82,123,152,145,166` | not run in that file |

The distinct verb count is 45. It is a lower bound. The scan finds only argv arrays that start with a verb or follow a known `src/cli.ts` spawn shape. Some verbs (`maintain`, `repair`, `post-upgrade`, `trust`) appear in one file each.

Write-path classification. `eval/runner/cat41/classify.ts:54-55` defines `WRITE_PATH_COMMANDS = {put, timeline-add, remember, import, sync, capture, report, tag, link, edit}` and `WRITE_PATH_OPS = {put_page, edit_page, add_timeline_entry, remember, capture, add_tag, add_link}`. The comment above them (`classify.ts:50-52`) says `embed`, `doctor`, remediation, extraction and enrichment are not write paths. A request made inside a long-lived `serve` still counts as a write path. This is the eval's own command classification. It agrees with section 3 on `doctor` and `embed`.

Not CLI calls. `person-isolation-fuzz.ts:43` defines `MANDATORY_CLI = ['query', 'search', 'get_page', 'think']`. Those are operation names that the fuzz probes over the CLI transport. `person-isolation-fuzz.ts:42` defines `MANDATORY_OPS`, a list of 16 operation names probed on every transport. It includes `memory_recall`, `whois`, `get_chunks`, `delta` and `think`.

### 1c. MCP usage

Transport. Newline-delimited JSON-RPC over stdio. `eval/runner/cat40/gbrain-arm.ts:60` (`McpClient`) spawns `bun <buildDir>/src/cli.ts serve …` (`:93`) with `GBRAIN_HOME` as cwd and reads responses line by line. The Python shim does the same with `McpStdio` (`shim.py:223`, started at `shim.py:794`). The harness-provider gbrain provider starts `serve` through `McpChild` (`gbrain_provider.py:425`). `serve --http` is used by four callers (1b). `eval/runner/systems/mcp-tools.ts` is a neutral adapter over any server with `listTools()` and `callTool()` (`mcp-tools.ts:23-24`). `gbrain-agent.ts:228` feeds it `dispatchToolCall` in process.

Surfaces used by the eval. `starter` is the default in `cat40-model-ladder.ts:740` and is used at `shim.py:825` (unless `GBRAIN_FULL_SURFACE=1` or `GBRAIN_F6=1` selects `full`), `t0/parity.ts:125` and `p4-stream/run.ts:212`. `full` is used at `memory-trust/flag-rate.ts:156`, `p5-agent.ts:107`, `p8-write-cost.ts:105` and `facts-absorb-gate.ts:196`. `cat41-agent-operator.ts:255` loops over all three surfaces.

Tool names called. `scan_mcp2.py` counts a quoted operation name that is the first string argument of a call-shaped site (`call`, `callTool`, `op`, `tryOp`, `write`, `runOp`, `invoke`, `callOp`, `mcpCall`) in non-test `.ts` and `.py` files. That includes `eval/harness-provider` and the shim. The count is 46 distinct operations at 191 sites in 42 files. It is a lower bound. It misses some call shapes, for example `sut.tryOp('local', 'confirm_memory', …)`, `call(ownerAttested(m), 'memory_write', …)` and the `call_many` list in `gbrain_provider.py:557`. Some `op(…)` sites run an operation handler in process and do not use the MCP wire.

| MCP tool | call sites | where (examples) |
|---|---:|---|
| `put_page` | 33 | `shim.py:980`, `gbrain_provider.py:519`, `mpw_workload/bridge.py:208` |
| `get_page` | 24 | `mpw_workload/bridge.py:203`, `n8-proactive-recall.ts`, `n3-temporal-asof.ts` |
| `query` | 13 | `gbrain_provider.py:839`, `mpw_workload/bridge.py:171`, `shim.py:1303` |
| `search` | 13 | `n8-proactive-recall.ts`, `n4-entity-resolution.ts` |
| `remember` | 12 | `n4-entity-resolution.ts`, `p8-write-cost.ts`, `t0-program-primary.ts` |
| `get_links` | 11 | `temporal-edges.ts`, `n12-format-fidelity.ts` |
| `recall` | 10 | `gbrain_provider.py:660` (three sites in that file) |
| `list_pages` | 6 | `shim.py`, `n12-format-fidelity.ts`, `mcp-contract.ts` |
| `entity`, `delete_page` | 5 each | `temporal-ingest-answer.ts`, `agent-retrieval-shapes.ts`, `line-grammar-junk-audit.ts`, `n4-similar-pages.ts` |
| `context_pack` | 4 | `temporal-ingest-answer.ts`, `temporal-edges.ts`, `n5-forget-residue.ts` |
| `get_write_request`, `open_loops`, `volunteer_context`, `forget`, `traverse_graph` | 3 each | `shim.py`, `n14-large-page-fidelity.ts`, `refresh-barrier/agent.ts`, `n7-open-loops-email.ts`, `n8-proactive-recall.ts`, `n5-forget-residue.ts`, `mcp-contract.ts` |
| `get_health`, `entity_identity_list`, `add_timeline_entry`, `ontology_propose`, `get_timeline`, `find_trajectory`, `get_backlinks`, `code_blast`, `code_flow`, `assemble_evidence` | 2 each | `mpw_workload/bridge.py:211` (`get_health`), `n3-temporal-asof.ts`, `lifecycle/observe.ts`, `n13-code-intelligence.ts`, `evidence-delivery/e3.ts` |
| `put_pages`, `get_stats`, `think`, `list_write_requests`, `entity_identity_link`, `loops_mute`, `loops_close`, `wanted_pages`, `ontology_get`, `chronicle_last_seen`, `code_def`, `code_refs`, `code_callers`, `sources_add`, `get_chunks`, `run_doctor`, `find_contradictions`, `begin_page_upload`, `upload_page_part`, `get_versions` | 1 each | `gbrain_provider.py:599`, `n14-large-page-fidelity.ts`, `n7-open-loops-email.ts`, `forward-reference-heal.ts` |

The call sites for the page-upload and `get_versions` rows are `n14-large-page-fidelity.ts:936,938` and `n5-forget-residue.ts:342`.

Names in `eval/harness-provider/mpw/gbrain_provider.py` that the scan does not count as calls are `extract_facts` (`:557`, through `call_many`). The provider also calls `put_pages` (`:599`), `get_health` and `get_stats` (`:622-623`) and `think` (`:947`).

Names the shim lists by constant. `STARTER_CALLS` (`shim.py:97`) is `put_page`, `get_write_request`, `list_write_requests`, `query`, `list_pages`, `synthesize`. `FULL_SURFACE_CALLS` (`shim.py:98`) is `think` and `F6_CALLS` (`shim.py:99`) is `recall`. The comment at `shim.py:95-96` says every starter op must be in `tools/list`. The check runs at install (`shim.py:687-689`) and at every serve start (`shim.py:826-832`).

Not gbrain MCP tools, though they appear in the same call sites. `comparator_http` and `comparator_retain` are methods of the workload bridge (`mpw_workload/bridge.py:246,258`) that a comparator memory service uses. `workload-suites/correction-adapters.ts` calls them (`:134`, `:137`). `retrieve`, `ingest`, `init`, `close`, `gbrain_put`, `gbrain_call` and `gbrain_cli` are harness bridge names in `workload-suites/` (not re-read at this pin, unverified).

### 1d. Adapter and plug-in interfaces

Four seams exist. The first two are TypeScript-only. The third (HTTP protocol v1) and the fourth (a process that a shim or provider drives through CLI and MCP) can take a Rust binary with no TypeScript involved.

1. **`Adapter` (TypeScript, in process).** `eval/runner/types.ts:209-252`. Required members are `name`, `init(rawPages, config)` (resolves to a `BrainState`) and `query(PublicQuery, state)` (resolves to `RankedDoc[]`). The optional members are `snapshot`, `getPoisonDisposition` and `teardown`. `BrainState` is opaque. Implementers are `GbrainInlineAdapter` (`adapters/gbrain-inline.ts:176`), `RipgrepBm25Adapter` (`adapters/grep-only.ts:156`), `VectorOnlyAdapter` (`adapters/vector.ts:101`), `HybridNoGraphAdapter` (`adapters/vector-grep-rrf-fusion.ts:77`), `ClaudeSonnetWithToolsAdapter` (`adapters/claude-sonnet-with-tools.ts:225`), `GbrainNoSourceBoostAdapter` (`cat13b-source-swamp.ts:371`), `PlainHybridPageAdapter` (`retrieval-baselines.ts:73`), `GraphOracleParseAdapter` (`multi-adapter.ts:210`) and `PreparedCat13bAdapter` (`situation-recall-cat13b.ts:67`). The registry is a local list (`allAdapters`, `multi-adapter.ts:731-741`) and `selectAdapters` is at `:679`. `createGbrainProductAdapter()` (`multi-adapter.ts:98`) has one non-test call, at `multi-adapter.ts:732`. `new GbrainInlineAdapter(` has 14 sites in 13 files across `eval/`, `test/` and `docs/`. No adapter spawns a process. A Rust engine would need a TypeScript wrapper, and none exists.

2. **`MemorySystem` (TypeScript, in process).** `eval/runner/systems/types.ts:132-147`. Methods are `capabilities()`, `reset(ns)`, `ingestSession(ns, session, event_time)`, `finishIngest(ns, timeoutS)`, `retrieve(ns, question, policy)`, `deleteSource(ns, sourceId)`, optional `trigger(ns, job, timeoutS)` and optional `close()`. `OwnAnswerSystem` extends it with `answer(…)` (`systems/types.ts:98`). Non-test implementers of `MemorySystem` are `GbrainBrain` (abstract, `systems/gbrain.ts:49`) with `GbrainLegacySystem` (`:136`) and `GbrainShootoutSystem` (`:166`), `FakeMemorySystem` (`systems/fake.ts:25`), `FullContextSystem`, `NoMemorySystem` and `PlainHybridSystem` (`systems/baselines.ts:63,93,105`), `GbrainQuerySystem` (`systems/gbrain-query/system.ts:115`, also a `GbrainBrain` subclass), `HonestReferenceSystem` (`lifecycle-lite/fakes.ts:51`), `ReplaySystem` (`memory-qa/run-systems.ts:367`) and `HttpMemorySystem`. `FileAgentSystem` (`systems/file-agent.ts:392`), `AgentRuntimeSystem` (`systems/agent-runtime.ts:182`) and `GbrainAgentSystem` (`systems/gbrain-agent.ts:101`) implement `AnsweringSystem`.

3. **Protocol v1 over HTTP (language neutral).** `eval/systems/PROTOCOL.md` (158 lines). The client is `HttpMemorySystem` (`eval/runner/systems/http.ts:36`), which implements `OwnAnswerSystem`. The endpoint table is at `PROTOCOL.md:22-34`.
   - `GET /health` returns `{ ok, config }` where `config` is `recipe` or `common`.
   - `GET /capabilities` returns the capability record (`PROTOCOL.md:102-137`).
   - `POST /reset {ns}`, `POST /ingest {ns, session{source_id, event_time, turns[]}}` and `POST /finish {ns, timeout_s}`.
   - `POST /retrieve {ns, question, query_time, policy{name, mode, settings}}` returns `items[]` with `id`, `rank`, `type`, `text`, `source_ids` and `provenance_status`.
   - `POST /delete_source {ns, source_id}`.
   - Optional `GET /entities?ns=` (`PROTOCOL.md:33`, section at `:75-101`) and optional `POST /answer` (`PROTOCOL.md:34`, section at `:52`). The client reads `/entities` in `eval/runner/entity-h2h/memory.ts:95`.
   - `POST /trigger {ns, job, timeout_s}` is served by the gbrain-defaults shim (`shim.py:1417`, `trigger` at `:1386`) and called by `HttpMemorySystem.trigger` (`http.ts:100`). `PROTOCOL.md` does not document it.

   Selection. `--system` defaults to `gbrain` (`memory-qa/run-systems.ts:288`) and an `http(s)://` value selects `HttpMemorySystem` (`:608`). `--system-url` is read at `q1/cell.ts:2316` and used by `systemFor` (`q1/cell.ts:657-662`). There are 9 `new HttpMemorySystem(` sites in non-test code. They are `lifecycle-lite.ts:180`, `memory-qa/run-systems.ts:382,608`, `precisionmembench-system.ts:376,439`, `q1/stress-pilot.ts:228`, `q1/cell.ts:662`, `entity-h2h/memory.ts:50` and `entity-h2h/run.ts:347`. The harness sanitizes inputs and never sends dataset ids or answer labels (`PROTOCOL.md:12-20`, "What crosses the boundary").

4. **CLI and MCP process seam (the gbrain-defaults shim and the harness-provider gbrain provider).**
   - `eval/systems/gbrain-defaults/shim.py` (1445 lines) is a Python HTTP shim that drives an external gbrain. It runs the binary named by `GBRAIN_BIN` (default `gbrain`, `shim.py:82`) for CLI calls (`init`, `apply-migrations`, `doctor --json`, `jobs list --json`, `search modes --json`, `models --json`, `config set`, `extract-conversation-facts`, `repair`, `maintain`). It runs `serve --surface starter|full` over MCP stdio (`shim.py:794`, surface at `:825`). Its adapter class is `GbrainDefaultsAdapter` (`shim.py:543`), with `retrieve` at `:1311`, `answer` at `:1348`, `delete_source` at `:1383` (which reports "unsupported") and `trigger` at `:1386`.
   - `eval/harness-provider/mpw/gbrain_provider.py` builds one hermetic brain per unit. It runs `init --pglite --db-only --non-interactive --json` (`:355`), `apply-migrations` (`:358`), `config set` and `config unset` (`:364`, `:445`, `:448`) and `models --json` (`:374`). It then talks MCP stdio to `serve` (`:425`). It calls `put_page` (`:519`), `put_pages` (`:599`), `extract_facts` (`:557`), `recall` (`:660`), `query` (`:839`) and `think` (`:947`).

Rust implications.
- Option A (cleanest). Implement protocol v1 as an HTTP service. The harness then needs no change, only `--system http://…`. The capability record and `/finish` readiness semantics must be reproduced. An implementation that also serves `/entities` and `/trigger` can run the entity and cost cells.
- Option B. Keep the gbrain-defaults shim or the harness-provider and point `GBRAIN_BIN` (or the provider's CLI) at a Rust binary. That binary must match the CLI verbs and JSON shapes in 1b (especially `doctor --json` checks, `jobs list --json` arrays, `search modes --json` and `models --json` resolved values) and the starter MCP tool list.
- Not possible without a TypeScript build. `--gbrain <checkout>` (`gbrain-under-test.ts`) extracts and runs a TypeScript source tree. `Adapter` and `MemorySystem` are TypeScript interfaces. Path-based imports load `src/*.ts`.

## 2. Agent usage inside gbrain itself

Counting method. `scan_agent.py` finds `gbrain[ \t]+<word>` matches in each surface. It joins each match to the first word of one of the 252 CLI names in `docs/contracts/public-surface.json`. It counts hits per file, over every file type in the surface. MCP names are counted as backticked `` `name` `` and as `mcp__gbrain*__name`. `skills/migrations/` holds per-version upgrade notes. It is counted in its own row and is not part of the `skills/` row. `plugin/skills/` is a near copy of `skills/`. `diff -rq skills plugin/skills` lists 72 common files that differ and 13 entries only in `skills/` (for example `RESOLVER.md`, `manifest.json`, `migrations`, `skillify` and `testing`). It is reported separately and is not added to the totals.

| surface | files | distinct CLI commands referenced | command hits |
|---|---:|---:|---:|
| `skills/` without `migrations/` (101 `.md` files, of them 76 `SKILL.md` and 18 `conventions/*.md`) | 156 | 127 | 1548 |
| `skills/migrations/` (version notes) | 86 | 88 | 1102 |
| `plugin/skills/` (mirror; `plugin/` has 142 files) | 141 | 122 | 1440 |
| templates, `INSTALL_FOR_AGENTS.md`, `AGENTS.md`, `BOOTSTRAP_FOR_AGENTS.md`, `docs/UPGRADING_DOWNSTREAM_AGENTS.md`, `CLAUDE.md` and `README.md` | 34 | 83 | 540 |
| `src/mcp/instructions.ts`, `openclaw.plugin.json`, `src/openclaw-context-engine.ts` and `plugin/README.md` | 4 | 3 (`mcp`, `serve`, `init`) | 3 |

The `skills/` row counts every file type. The 101 `.md` files alone give 126 commands and 1522 hits. The method gives 154 files, 122 commands and 1515 hits on the previous pin's tree, so it is close to the earlier published counts but not identical to them. The files column is a file count from the scan, not a count of `SKILL.md` files.

Top CLI references in `skills/` without `migrations/`. `schema` 96, `doctor` 76, `jobs` 74, `search` 63, `sync` 62, `query` 60, `mcp` 58, `config` 53, `get` 41, `sources` 40, `bootstrap` 32, `eval` 31, `serve` 29, `publish` 27, `files` 25, `capture` 22, `skillpack` 22, `write-request` 22, `recall` 21, `graph-query` 19, `engine` 18, `dream` 18, `init` 18, `put` 18 and `transcripts` 18.

Top references in the entry docs (templates and top-level guides). `bootstrap` 60, `doctor` 39, `setup` 34, `sources` 23, `init` 21, `sync` 18, `config` 17, `serve` 15, `upgrade` 14, `search` 13, `query` 10 and `extract` 10.

Notes on the largest counts.

- `schema` is concentrated in `skills/schema-author/SKILL.md` (40 hits), `brain-taxonomist` (20), `eiirp` (17) and `schema-unify` (9).
- `doctor` appears 27 times in `skills/conventions/agent-operator-protocol.md`. That file is the operator protocol that tells an agent to run health checks.
- `hook` has 0 `gbrain hook` references in `skills/`.

### 2a. MCP server instructions (`src/mcp/instructions.ts`)

The file is 243 lines. It builds the operating contract that an MCP client receives. `GBRAIN_MCP_INSTRUCTIONS` is built at `:192` and `resolveMcpInstructions` is at `:205`. `MCP_SERVER_DESCRIPTION` is at `:31`.

Per-caller generation. The contract is generated from the caller's callable tool set (`:9-12`, `contractClauses(c, …)` at `:87`). A clause that names a tool appears only when that tool is callable. A caller that cannot call `put_page` does not see the `put_page` clause. Clause order follows the 2,048 characters that capped harnesses read. The writeback line, the error protocol, the governing rule and the hidden-tool sentence sit inside that limit (`:100`, `:134`, `:180`). The `memory_conversation_mode` and `watch_job` clauses come after it (`:144`, `:154`).

The text names these tools as agent behavior. Each row appears only when the tool is callable.

| lines | tools and behavior |
|---|---|
| `:90-94` | `search` and `query` before external lookup. `get_page` for canonical page content. `recall` when no search tool is callable. |
| `:97-99` | `context_pack` at session start. `volunteer_context` when the topic shifts. `remember` for what the user asks to keep, with provenance. |
| `:104` | Facts saved with `remember` are read back with `recall` (or `entity`), not with `search`. |
| `:108-113` | `put_page` replaces the whole page. Read it with `get_page` first. Over 256 KB use `edit_page`. Use `append_page` to add text, where it is served. |
| `:114-116` | `put_pages` for more than 3 pages. `wait_ms` and `request_id` replay. |
| `:122` | `entity` card and `get_backlinks` for a brief on an account, person or company. |
| `:139-140` | `list_skills`, `get_skill` and `get_skill_asset`. |
| `:143` | `forget` withdraws active memory. It does not promise erasure of source material, history or backups. |
| `:145` | `memory_conversation_mode`. |
| `:146` | `gbrain://capabilities`, or `whoami`, for the connection's permissions and setup readiness. |
| `:148-149` | `join_brain` and `sync_brain_skills`, under an owner-approved shared-skills follow policy. |
| `:151-152` | `put_skill` and `delete_skill`, which need `skill_editor` authority. |
| `:155` | `watch_job` after `submit_job` or `submit_agent`. It appears only when `content.reportBack` is set. |
| `:181-182` | `request_tools`, which appears when `hiddenCallable` is set and `request_tools` is callable. |

CLI use. The file names one CLI command, `gbrain mcp admin` (`:147`), and points to `docs/mcp/ADMIN.md`. The other `gbrain <word>` strings in the file are prose (`:31`, `:92`, `:94`, `:107`, `:155`).

### 2b. Plugin, OpenClaw and context engine

- `openclaw.plugin.json`. `mcpServers.gbrain` is `./.agents/gbrain-launcher` with args `["serve"]` (`:33-40`). The `skills` array starts at `:41` and has 65 entries. `excluded_from_install` is `skills/setup`, `skills/migrate` and `skills/publish` (`:115-119`). `skills/plugin-exclusions.json` records host-side reasons for `setup` and `migrate`. It has no entry for `publish` (unverified reason). `contracts.contextEngines` lists two entries, `gbrain-context-engine` and `gbrain-context` (`:126-129`).
- `plugin/README.md:11-12`. The README says the plugin's MCP server runs `gbrain serve --surface full` and calls it a 224-operation surface. The full `tools/list` has 195 tools (section 2e), so 224 is the count of all operations. A harness that caps its tool count narrows the surface with `GBRAIN_SURFACE=starter` or `verbs` (`:14-16`).
- `src/openclaw-context-engine.ts` (146 lines). It imports `./core/context-engine.ts`, `./core/context/reflex.ts` and `node:path`. It has no CLI or MCP string. It is an in-process TypeScript integration.

### 2c. Hooks

`gbrain hook <event>` is a harness entry point. It is not an agent command.

- `src/cli/commands/hook.ts:9` says it never opens an engine and talks to the IPC socket of `serve` only. `src/commands/hook.ts:5-12` says the same and says it is registered in the no-engine dispatch branch. `GBRAIN_HOOKS=0` turns every event off (the USAGE text says it exits 0 at once, `src/commands/hook.ts:279`).
- `src/commands/hook.ts:26-33` documents four events. `session-start` prints a digest from file reads only. `user-prompt` reads hook JSON on stdin, asks `serve` for `turn_context` over IPC and prints `additionalContext`. `stop` appends to the per-session live buffer. `session-end` writes a secret-scanned corpus file.
- The USAGE text lists five events. It adds `compact` (PreCompact, `src/commands/hook.ts:275`). It also documents `--harness <claude-code|codex|opencode>` for `user-prompt`.
- Docs that name `gbrain hook`. `docs/mcp/CODEX.md:106`, `docs/mcp/CLAUDE_CODE.md:70` and `docs/guides/setup.md:432`. Others mention only the `GBRAIN_HOOKS=0` kill switch (`docs/mcp/CODEX.md:115`, `docs/mcp/CLAUDE_CODE.md:78` and `:245`, `docs/guides/ambient-writeback.md:311`). `skills/RESOLVER.md:174`, which says "gbrain hooks" in prose and points to `gbrain bootstrap harness --yes`.
- `hook` has 0 `gbrain hook` references in `skills/`.

The eval runs `hook`.

- `eval/runner/p4-stream/hooks.ts:16` spawns `bun <buildDir>/src/cli.ts hook <event>` for `session-start`, `user-prompt` and `compact`. The callers are `p4-stream/run.ts:242`, `:251` and `:294`.
- `eval/runner/t0/delivery.ts:76` spawns it too. `eval/runner/t0/parity.ts:48` writes the hook command into Claude Code settings.
- `eval/runner/cat41/in-container.ts:181` is a wrapper that captures hook stdout.
- The text "gbrain hook" occurs 10 times in 6 files across the eval, `scripts/` and `test/` (grep count, not read in full).
- The gbrain-defaults shim never runs `hook`.

### 2d. Templates and bootstrap

`templates/bootstrap/` has 24 files (12 top-level entries and a `template-repo/` tree). Its command mentions are `bootstrap` 26, `sources` 8, `doctor` 6, `search`, `query`, `get` and `skills` 4 each, and `delta` 2. `BOOTSTRAP_FOR_AGENTS.md` (310 lines) mentions `bootstrap` 29 times, `doctor` 8, `init` 2 and `serve` 2.

### 2e. Surface sizes (inventory cross-check)

- **CLI.** There are 252 public commands in `docs/contracts/public-surface.json`. The `cli-command` array starts at line 3. The same file has 661 `cli-flag` entries (starts at `:257`), 960 `mcp-param` entries and 543 `config-key` entries. `src/cli/command-table.ts` (519 lines) has 149 explicit records. Of them, 47 are pre-connect, 14 are pre-connect-own-engine and 88 are post-connect. The count is over lines that start `{ name: '…'` and have a `phase`. The same method on the previous pin gives 132 records (46, 12 and 74). The other commands dispatch through the operation manifest.
- **MCP.** There are 224 operations, and 205 public `mcp-tool` entries (the array starts at `:920`). The 19 operations that are not public are exactly the operations with a `cliOnly` field. `"cliOnly": {` occurs 19 times in `src/core/operation-manifest.generated.ts`. The field type is at `src/core/ops/contract.ts:906`, and `household_replace` sets it at `src/core/ops/household.ts:522`. `"localOnly"` occurs 30 times in the manifest. It is `true` on 26 operations and `false` on 4. Neither field alone gives the 195-tool full surface.
- **Surface files.** The copies in `docs/research/rust-engine/data/` at `cc206354a3` are stale (7, 41 and 178 tools). The copies on master `ce5d52ef60` (after PR 10695) give `tools-list-verbs` 7, `tools-list-starter` 43 (the 7 verbs and 36 other starter operations) and `tools-list-full` 195. The full list holds every operation that has neither `cliOnly` nor `localOnly: true` (195 operations in the manifest). Ten public tools are not in it. They are `chronicle_backfill`, `code_traversal_cache_clear`, `entity_identity_link`, `entity_identity_unlink`, `file_list`, `file_upload`, `file_url`, `sync_brain`, `takes_rebuild` and `takes_remove`. A manifest scan confirms that these ten are exactly the operations with `localOnly: true` and no `cliOnly`. The code that produced the data files was not read (unverified).
- **`cliHints.hidden`.** It is `true` on 48 operations (count of `"hidden": true` in `src/core/operation-manifest.generated.ts`). It hides an operation from the op-derived CLI. Several of those names are also explicit CLI commands, for example `think`, `capture` and `advisor`. The flag does not by itself mean "internal".

## 3. Classification

### 3a. Rules

Each command gets one class by its primary purpose. Eval use and agent references are separate columns, so a reader can see a dependency without it changing the class.

- **agent-core.** A verb in the 7-tool verbs surface, or a memory-loop operation named in `src/mcp/instructions.ts` (`search`, `query`, `get_page`, `put_page`, `remember`, `recall`, `entity`, `forget`, `context_pack`, `volunteer_context`, `whoami`, `get_backlinks`, `request_tools`, `memory_conversation_mode`), plus the CLI names that map to those operations or to `serve` and `call`. Only memory and retrieval operations that an agent calls during a task.
- **agent-occasional.** An agent calls it in a specific workflow (skills, starter surface or instructions), not in the everyday loop. Examples are ingest, takes, skills, storage, graph, insights and transcripts.
- **admin/maintenance.** Operator tooling (repair, reindex, upgrade, migrations, jobs, sources, config, doctor, backup, sync, export and import, pricing, storage administration). Agents may run some of these as checks. That does not make them agent-core.
- **setup/install.** Bring-up and host wiring (`init`, `setup`, `bootstrap`, `engine`, `connect`, `auth`, `creds`, `providers`, `google`, `remote`, `mcp`, `onboard`, `integrations`, skillpack install).
- **dev/eval-only.** Benchmarks, eval runners, routing and skillpack checks, smoke tests.
- **hidden/internal.** Harness-invoked commands (`hook`), aliases (`get_links`, `link-add`, `link-rm`), and plumbing with no agent or skill references (`conversation-parser`, `compile-context`, `protocol`, `founder`).
- **MCP classes.**
  - `hidden/internal` is an operation that is not in the public `mcp-tool` list. All 19 have a `cliOnly` field.
  - `agent-core` is the 7 verbs (`remember`, `entity`, `synthesize`, `forget`, `recall`, `context_pack`, `delta`) and `search`, `query`, `get_page`, `put_page`, `volunteer_context`, `whoami`, `get_backlinks`, `request_tools` and `memory_conversation_mode`. That is 16 operations.
  - `agent-occasional` is a starter-surface operation. It is also any operation with a reference in skills, agent docs, instructions or eval, when its scope is not `admin` or `sources_admin`.
  - `admin/maintenance` is every other operation. An operation with `admin` or `sources_admin` scope is in this class even when it has references, unless it is on the starter surface (`cancel_job` is that exception).

Counts at this pin.

| class | CLI (252 commands) | MCP (224 operations) |
|---|---:|---:|
| agent-core | 16 | 16 |
| agent-occasional | 107 | 76 |
| admin/maintenance | 93 | 113 |
| setup/install | 18 | not used |
| dev/eval-only | 10 | not used |
| hidden/internal | 8 | 19 |

The CLI counts are a sum over the Part C.1 table of `cli.md` on master `ce5d52ef60` (252 rows). The MCP counts come from the rules above, applied to the operation manifest. Eval references for the MCP rule are the 46 operations in the call-site scan (1c) and the 16 `MANDATORY_OPS` in `person-isolation-fuzz.ts:42`. Both scans find references by text, so an operation that the eval reaches in a way the scan misses can be placed in a lower class.

The full per-command tables live next to the contracts they classify.

- CLI (252 commands). [cli.md, Part C](cli.md#part-c-which-commands-agents-and-evals-use).
- MCP (224 operations). [mcp.md, section 8](mcp.md#8-which-tools-agents-and-evals-use). That section is owned by another map. Its row count and eval column can differ from the MCP counts above.

### 3b. Judgment calls and what would change them

1. **Eval-used operator commands stay operator classes.** The eval invokes 45 distinct CLI verbs (1b). Nine are agent-core (`backlinks`, `call`, `get`, `put`, `query`, `recall`, `remember`, `search`, `serve`). The other 36 are not.
   - Admin (21). `access`, `apply-migrations`, `config`, `dedupe`, `delete`, `doctor`, `dream`, `embed`, `export`, `extract`, `jobs`, `maintain`, `memory-proposals`, `models`, `post-upgrade`, `repair`, `sources`, `stats`, `sweep`, `sync`, `trust`.
   - Setup (3). `auth`, `init`, `setup`.
   - Dev (3). `beliefs`, `decide`, `eval`.
   - Agent-occasional (8). `core`, `extract-conversation-facts`, `git`, `import`, `list`, `schema`, `tags`, `timeline`.
   - Hidden (1). `hook`.
   If "any eval use" should mean agent-core, those 36 move. For porting order they are required for parity runs either way. The eval-use column in Part C.1 of `cli.md` marks only 26 verbs as used. That column is owned by the `cli.md` map.
2. **`doctor` (75 refs in `skills/` `.md` files, 76 over all file types) is admin/maintenance.** `conventions/agent-operator-protocol.md` tells agents to run it as a health gate, and the shim uses `doctor --json` as the quiesce gate (`shim.py:391-417`). It is still an operator diagnostic.
3. **`schema` (96 skill refs) is agent-occasional.** The refs sit in `schema-author`, `brain-taxonomist`, `eiirp` and `schema-unify`. The eval uses it only in `eval/runner/entity-h2h/run.ts`.
4. **`serve` and `call` are agent-core.** `serve` is the MCP entry point that every host launches, and the eval spawns it constantly. `call` is the generic CLI bridge to an operation, and the eval uses it.
5. **`hook` is hidden/internal.** A harness launches it on session events (2c). The eval also spawns it, to simulate that harness. The shim never runs it.
6. **`decide` is classed dev/eval-only, but it is mixed.** `src/cli/commands/decide.ts:3-5` says `decide probe` works with only a key and `decide judge-agreement` is eval-only and never opens a brain. A split would be needed if the Rust port keeps both.
7. **Low-confidence classes.** In Part C.1 of `cli.md`, 68 of 252 commands have no skill references, no MCP operation and no eval use (counted from that table on master `ce5d52ef60`, not re-read from each help header). Examples are `apple-contacts`, `brainstorm`, `protocol` and `compile-context`. Their class comes from the help header only.
8. **MCP hidden is "not in the public contract".** The 19 operations are `purge_deleted_pages`, `get_skill_retention`, `prune_skill_revisions`, `retain_skill_revision`, `import_skill_proposal`, `file_register`, `file_verify`, `storage_register`, `storage_update`, `sources_inspect`, `get_recent_transcripts`, `connectors_status`, `connector_sync`, `extraction_review`, `purge_fact`, `list_page_purges`, `unpurge_page`, `migrate_embeddings` and `household_replace`. All have a `cliOnly` field. 16 of them also have `localOnly` (`purge_fact`, `list_page_purges` and `unpurge_page` do not). An MCP client cannot reach them, so they need only the CLI.
9. **Operations added since the previous table.** 20 operations are in the 224 but not in the earlier 204-row table. 14 are admin (`reveal_secret`, `check_claims`, `policy_check`, `agent_policy`, `capabilities`, `log_action`, `ledger`, `policy_reserve`, `household_add`, `household_mark`, `onboarding_status`, `onboarding_off`, `propose_jobs`, `propose_decide`). Five are agent-occasional (`correct`, `household_due`, `learned`, `learned_keep`, `learned_undo`). One is hidden (`household_replace`). No operation was removed.

## 4. Caveats and methods

All scan scripts are scratch files outside the repository. Each method is stated here so a reader can repeat it.

- **Imports (1a).** `scan_imports.py <root>` counts `.ts` files that import `gbrain/…`, `gbrain-cues/…` or `gbrain-reader/…` by static `from`, by `import()` or by `require`. On the previous eval commit (`cd447b3ae`) it gave 131 files (82 under `eval/`, 79 under `eval/runner/`, 46 under `test/`, 3 under `docs/`) and 28 dynamic-import files. Those are the previously published counts.
- **Path-based `src/…` use (0, 1a).** `scan_src2.py <eval-root> <gbrain-pin> <out.json>` counts `src/…` literals that are call or array arguments, with the regex `[(,\[]\s*'src/…'\s*[,)\]]`, in non-test `eval/` files. The earlier published figure (116 paths in 68 files) could not be reproduced. The same scan on the previous eval commit gives 140 paths in 95 files. The new figures (162 paths in 119 files) are comparable with that result and not with the earlier one.
- **CLI verbs (1b).** A lenient regex finds arrays that start with a verb, in arguments to the CLI helpers (`cli`, `op`, `runCli`, `must`, `gb`). A hand pass removed false hits. The scan misses spawn shapes whose first array item is an expression. Those were added by hand with `rg` over `src/cli.ts` spawn sites (`hook`, `eval brainbench`, `decide enable` and `decide dataset`, `init --migrate-only`). The 45-verb count is a lower bound.
- **MCP call sites (1c).** `scan_mcp2.py <eval-root> <ops.tsv> <out.json>` counts a quoted operation name that is the first string argument of a call-shaped site. It is a lower bound. It misses `sut.tryOp('local', 'confirm_memory', …)`, `call(ownerAttested(m), 'memory_write', …)` and `call_many` (`gbrain_provider.py:557`).
- **Agent surfaces (2).** `scan_agent.py <root> <cmdfile>`, with the command list from `public-surface.json`. On the previous pin it gave 154 files, 122 commands and 1515 hits. The earlier published figures were 122 commands and 1505 hits, and its "90 entries" file count could not be reproduced.
- **MCP references (3).** `scan_mcp_refs.py` counts references per surface. On the previous pin it reproduces the skills, docs and instructions columns of the earlier table exactly (204 of 204 operations). Under the same eval rule the previous tree would give 16, 70, 100 and 18, so the earlier eval column was narrower than this one.
- **`gbrain-cues`.** The commit `939232f17463…` is not in the local `gbrain` repository. Its export map is not checked (unverified).
- **Data copies.** `docs/research/rust-engine/data/` at `cc206354a3` is stale. The tools-list sizes come from master `ce5d52ef60`. The `cliHints.hidden` count of 48 comes from the generated manifest, not from a data file.
- **Not exact.** The `plugin/skills` diff count (72) is a `diff -rq` count of common files. `person-isolation-fuzz.ts` and the shim were read at the cited lines only. Items marked "Not checked" in 1b were not read. The workload-suites bridge names in 1c were not re-read at this pin.
- **Eval is read only.** The eval was read at gbrain-evals `1e9bd7e6f`. It pins gbrain at `3a360389f152`, ten VERSION steps behind master. The `package.json` `exports` map was compared at the two commits and is the same. Other behavior at the pinned commit was not diffed against master.
