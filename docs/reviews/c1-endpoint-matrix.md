# C1 endpoint matrix: fresh `gbrain init --rust` on the 8 part endpoint cuts

Measurement only. No plan, gate, date, manifest or code changed.

## TL;DR

We learned that the fresh-init path (C1) already passes at the **8.7** endpoint, the end of part 8. All 6 verbs pass on CLI and MCP, byte for byte against the TypeScript PGLite reference, apart from named volatile fields. 9.4 also passes. The C1 proof test (`test/rust-fresh-init-e2e.serial.test.ts`) passes too: 4 pass, 0 fail on 8.7 and 9.4, with its Postgres arm skipped. Manifest section 11 says C1 first passes only at C1-proof. That statement is out of date for the PGLite and Rust arms.

You should treat part 8 as the critical path to C1, not part 9. The three blocking operations land at 8.3, 8.5 and 8.2. Measure 8.3 to 8.6 next to pin the exact first passing cut.

| | |
|---|---|
| Earliest endpoint where C1 fully passes | **8.7** (strict rule; there are no score-only differences anywhere) |
| Endpoints that pass | 8.7, 9.4 |
| Endpoints that fail | 5.1c, 5.1f (init), 5.3, 5.10 (init, then refusals), 6.8, 7.6 (import refused, then an empty brain) |
| Top 3 blocking operations | 1. `import` -> store member `moveChunkIndexes` (lands at 8.3). 2. `remember` -> store member `isFactPurged` (lands at 8.5). 3. MCP keyword `search` -> `searchKeywordPages` with `excludePrivate` (lands at 8.2) |

## Inputs (pinned)

| Item | Value |
|---|---|
| Plan of record | p16.3, `docs/handoff/parts-cutter/cut-plan.json` on `rust-engine/parts-manifest` at `99504087d2`, sha1 `d014f93c4272072d203e8a64776e98c02824e34b` |
| Plan master | `e5bdba554e633c1412118a60ae6ca473e8baa35b` |
| Plan merged head | `b8820dcf10524cd0e27a5f38de3e4b07009617f4` |
| Endpoint cuts | last cut of each part PR: 5.1c, 5.1f, 5.3, 5.10, 6.8, 7.6, 8.7, 9.4 (packet 02, manifest section 0) |
| Cutter | `cut.ts` from the same manifest commit, `--out` into a detached worktree. In-range additions from `vorflux/fullunit-driver` `additions.tsv` applied (for 5.1c: `addb2fe8c0` applied, `4fb868192f` covered) |
| Report base | `origin/master` `b39a5c5bf0e6b0dccac39137f63f3ad190076923` |
| Toolchain | Bun 1.4.5, cargo 1.100, Linux x64 glibc, 32 cores |
| Corpus | the 7 pages of the C1 proof test; digest `8630d9b993a0418aada38a3efc6c795a44c577c29693d8eb980f2db43bfb01ce` (sha256 over sorted `path\0content\0`) |
| Embedder | local fixed-vector embedder (384-wide hashed bag of words) behind `OLLAMA_BASE_URL`, model `ollama:all-minilm`. No paid provider was called |

## Build table

Every cut built. `cargo build --release -p gbrain-napi`, `CARGO_INCREMENTAL=0`, one target dir per Rust tree hash.

| Cut | Cut commit | Tree | Blob check | Rust tree hash | Build s | Addon sha256 (16) |
|---|---|---|---|---|---|---|
| 5.1c | `47fcc3f9be` | `d33be1babc` | 2150/2150 match | `ca01c84b9456e1eb` | 272 | `177e7460b4c030fa` |
| 5.1f | `1dc9cf9664` | `e2925aeb8a` | 2192/2192 match | `b1582d1ace4de18d` | 261 | `623158f9f747681f` |
| 5.3 | `dc2787630c` | `783a16d46c` | 2419/2419 match | `f88683df85b836e3` | 261 | `c6abf129f5d78265` |
| 5.10 | `c89c0102c6` | `929aad0117` | 2627/2627 match | `c5681218f76931a5` | 266 | `96011285cadd21fa` |
| 6.8 | `fd9da8bf26` | `6effcd9e66` | 2864/2864 match | `adab763f2fee67f3` | 262 | `5f33c6f4229fc0f2` |
| 7.6 | `af54449ea9` | `53c8a04c9d` | 3043/3043 match | `429208a8438b2c4c` | 264 | `0b1ece68148ae201` |
| 8.7 | `a89457e50f` | `1500ea5f6b` | 3502/3502 match | `5ff4162efe18f279` | 256 | `aca3632d14fea515` |
| 9.4 | `050696b3bf` | `8a5206144a` | 3756/3756 match | `5ff4162efe18f279` (same as 8.7) | cached | `aca3632d14fea515` |

The cut commits are local to the measuring machine (cutter output, not pushed). The trees reproduce from the plan sha above.

## Method

The endpoint cuts do not carry the C1 proof test (it exists only on the merged head and in the C1-proof cut). A standalone driver therefore runs the verbs directly. The driver source is [c1-endpoint-matrix-driver.ts.txt](c1-endpoint-matrix-driver.ts.txt).

- **Arms.** `pglite-a` is the reference. `pglite-b` is a second PGLite run, used only as a noise control. `rust` is the arm under test. Each arm has its own scratch HOME and a minimal environment: `HOME`, `GBRAIN_HOME=''`, `TMPDIR`, `PATH`, `LANG=C.UTF-8`, `TZ=UTC`, `OLLAMA_BASE_URL`, `GBRAIN_NO_ONBOARD_NUDGE=1`, `GBRAIN_RUST_ENGINE_ADDON=<absolute addon path>`.
- **Init.** PGLite: `init --pglite --db-only --embedding-model ollama:all-minilm --json`. Rust: `init --rust --embedding-model ollama:all-minilm --json`. A probe on 8.7 and 5.3 confirmed that the Rust store is `~/.gbrain/brain.rust/records.redb` with `config.engine = rust`, and that no PGLite store exists.
- **Brain A, CLI.** `import <corpus> --json`, `embed --stale`, `search` (keyword, hybrid, `--json`), `query` (vector, hybrid, `--no-expand --json`), `get notes/bicycle` and `get people/alice-example` (Markdown), `remember ... --json`, `recall --entity` and `recall <topic>` (`--json`). Extra rows: `links --status all`, `links --as-of 2022-06-01`, `backlinks`.
- **Brain A, MCP** (stdio `serve`). `search` x2, `query` x2, `get_page`, `remember` (then `get_write_request` until settled), `recall` x2. Extra rows: `get_links` x2.
- **Brain B, MCP import.** MCP has no `import` tool. The MCP import path is `put_pages`. The driver runs a fresh init, then `put_pages` with the corpus (fixed `request_id`, `wait_ms` 25000). It reads the batch back through `put_pages {request_id}` until it is terminal and its links settled. Then it runs `get_page people/alice-example` and a keyword `search`.
- **Compare.** Stdout only. Two named substitutions only: the arm's HOME path becomes `<home>` and the store path becomes `<store>`. JSON is compared by path, and MCP `text` blocks are parsed as JSON when they parse. The MCP compare covers the whole result (`content`, `_meta`, `isError`), not only joined text. Markdown is compared line by line.
- **Diff classes.**
  - `volatile`: the same path also differs between `pglite-a` and `pglite-b`, or both values have an ISO-timestamp or UUID shape.
  - `score`: a number under a score key that differs by 1e-6 or less (verdict FAIL-score).
  - Anything else is `real` (verdict FAIL).
- **Named exemptions** (the only `real` diffs that do not fail a cell):
  - `$.engine` on init (`pglite` against `rust`). This is the requested engine.
  - `$.duration_s` on CLI import (0.6 s against 0.2 s on 9.4). This is wall-clock time. On 8.7 the control run also differed there, so it was already volatile.
- **Cell rule.** A cell is the first step of that verb and surface that does not pass, in run order. FAIL means a non-zero exit or a real diff. REFUSED means a typed refusal (`engine_capability_missing`, or `unavailable` naming a missing capability); a refusal is not a pass. NOT RUN means an earlier step made the step impossible.

## Matrix (8 x 6 verbs x 2 surfaces)

Footnotes give the first error line and file:line. Line numbers are in that cut's tree.

| Cut | init | import CLI | import MCP | search CLI | search MCP | query CLI | query MCP | get CLI | get MCP | remember CLI | remember MCP | recall CLI | recall MCP |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 5.1c | FAIL [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] |
| 5.1f | FAIL [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] |
| 5.3 | FAIL [b] | REFUSED [c] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [f] | REFUSED [d] | REFUSED [g] | REFUSED [d] | REFUSED [g] | REFUSED [d] |
| 5.10 | FAIL [b] | REFUSED [c] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [f] | REFUSED [d] | REFUSED [g] | REFUSED [d] | REFUSED [g] | REFUSED [d] |
| 6.8 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | REFUSED [i] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 7.6 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | REFUSED [i] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.7 | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |
| 9.4 | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |

Extra rows (not in the 6 verbs):

| Cut | links/backlinks CLI | get_links MCP (all, as of 2022-06-01) |
|---|---|---|
| 5.1c, 5.1f | NOT RUN [a] | NOT RUN [a] |
| 5.3, 5.10 | REFUSED: `getLinks (option temporal)`, `links` capability | REFUSED [d] |
| 6.8, 7.6 | FAIL [n] | FAIL [n] |
| 8.7, 9.4 | PASS | PASS |

Every cell in 6.8 and 7.6 after import reads an empty brain, because the import was refused. Those FAIL cells are consequences of [c] and [h]. They do not show that the read path is wrong. They do not show that it is right either.

### Footnotes

- **[a]** `Error [unknown_flag]: unknown flag --rust for 'gbrain init' (did you mean --dest?)`, rc 2. Raised at `src/cli/cli-error.ts:144`. `src/commands/init.ts` has no `--rust` in 5.1c or 5.1f; the cut plan places `init.ts` at 5.1i (manifest ruling A: rc 2 up to 5.1h).
- **[b]** `init` exits 0, but `setup_migrations` differs: PGLite `applied` 5, `pending` 0; Rust `applied` 0, `pending` 4, `failed: "migration_failed"`. A follow-up `apply-migrations` on 5.3 names it: `Error [migration_failed]: Migration v0.11.0 failed (smoke: ... jobs smoke)`, caused by `Error [engine_capability_missing]: This brain's engine does not support executeRaw yet (it needs the raw_sql capability)`. Caller: `src/commands/migrations/v0_11_0.ts:92` (`gbrain jobs smoke`). Fixed by 6.8.
- **[c]** `Error [engine_capability_missing]: This brain's engine does not support moveChunkIndexes yet (it needs the chunks capability), so nothing ran.` Caller: `src/core/import-file.ts:806` (`applyMoveWaves`) -> `src/core/page-state/chunk-moves.ts:82` (`tx.moveChunkIndexes`). Raised at `src/core/rust-engine/errors.ts:23`. On 5.3 and 5.10, `embed --stale` is also refused (`executeRaw`, `raw_sql`).
- **[d]** `engine_capability_missing: This brain's engine does not support <tool> for a remote caller yet (it needs the access_control capability), so nothing ran.` Raised at `src/mcp/engine-access-refusal.ts:24`. Every MCP tool is refused on 5.3 and 5.10. The capability is present at 6.8; the exact cut inside part 6 was not measured.
- **[e]** Real diff `$.length`: PGLite 1 (keyword) or 7 (hybrid, vector), Rust 0. The brain is empty because of [c].
- **[f]** `Error [page_not_found]: Page not found: notes/bicycle`, rc 1. The brain is empty because of [c].
- **[g]** CLI remember: `Error [unavailable]: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.` CLI recall: `Error [engine_capability_missing]: ... executeRaw ... raw_sql`.
- **[h]** `put_pages` returns `state: "failed"` with 7 of 7 pages failed. Each page has `engine_capability_missing: This brain's engine does not support moveChunkIndexes yet (it needs the chunks capability), so nothing ran. It was refused at publication on 3 claims, the limit (3)`. Same caller as [c].
- **[i]** Keyword search: `engine_capability_missing: This brain's engine does not support searchKeywordPages (option excludePrivate) yet (it needs the keyword_search capability), so nothing ran.` Caller: `src/core/search/keyword-paging.ts:218`. Hybrid search then shows real diffs on the empty brain: `$.content.length` 4 against 3, and `$._meta` gains `gbrain_notices` and drops `retrieval.page_cap`.
- **[j]** Real diffs on the empty brain: vector query `$._meta.retrieval.crag.reason` is `weak_semantic_top` against `zero_results`; `$._meta` gains `gbrain_notices`; `$._meta.retrieval` drops `page_cap` (and adds `crag` on hybrid); hybrid `$.content.length` is 4 against 3.
- **[k]** `page_not_found: Page not found: notes/bicycle` (empty brain, [c]).
- **[l]** `Error [unavailable]: This brain's engine does not support isFactPurged yet (it needs the facts capability), so nothing ran.` Caller: `src/core/facts/withdrawal.ts:289`. MCP returns the same code.
- **[m]** Real diffs: `$.facts.length` and `$.total` 1 against 0 (CLI) and 2 against 0 (MCP), and Rust adds a `status` key. There are no facts because of [l]. On 6.8, MCP topic recall also drops `_meta` and `facts_calibration`.
- **[n]** Real diffs: `links` `$.length` 5 against 0, as-of 3 against 0, `backlinks` 2 against 0. The MCP as-of call drops `gbrain_notices` and shows `temporal.hidden` 2 against 0 (empty brain, [c]).

## First failing operation per endpoint

| Endpoint | First failing operation | Status |
|---|---|---|
| 5.1c | `init --rust` | FAIL [a], so nothing else ran |
| 5.1f | `init --rust` | FAIL [a], so nothing else ran |
| 5.3 | `init` setup migration v0.11.0 (`jobs smoke` -> `executeRaw`) | FAIL [b]; first verb: `import` REFUSED [c] |
| 5.10 | same as 5.3 | FAIL [b]; first verb: `import` REFUSED [c] |
| 6.8 | `import` -> `moveChunkIndexes` | REFUSED [c], [h] |
| 7.6 | `import` -> `moveChunkIndexes` | REFUSED [c], [h] |
| 8.7 | none | all PASS |
| 9.4 | none | all PASS |

## Earliest endpoint where C1 fully passes: 8.7

- **Strict rule:** 8.7. No cell anywhere is FAIL-score, so accepting score drift changes nothing.
- **Second check:** the C1 proof test, copied unchanged from the merged head into the 8.7 and 9.4 cut trees as scratch files that were not pushed: `bun test` gives 4 pass, 0 fail, 2 skip on each. The PGLite and Rust arms of both tests pass. The Postgres arms skipped because `DATABASE_URL` was not set.
- The intermediate cuts 8.1 to 8.6 were not measured. The placements below put the true first pass at or after 8.5, which is where `isFactPurged` lands.

## The blocking operation at the last failing endpoint (7.6): `import`

| Item | Value |
|---|---|
| Caller | `src/core/import-file.ts:806` `applyMoveWaves(tx, ...)` -> `src/core/page-state/chunk-moves.ts:82` `tx.moveChunkIndexes(pageId, waves)`. The MCP `put_pages` path reaches the same member through import. |
| Store member | `moveChunkIndexes` in `src/core/rust-engine/store-members/import-members.ts` (hub `var:moveChunkIndexes`, cut **8.3**), plus its `WRITE_MEMBERS` entry in `src/core/rust-engine/member-access.ts` (cut **8.3**). Siblings in the same hub at 8.3: `getChunkReuseRows`, `setChunkerVersion`, `writeTextProjectionSeal`. |
| Rust side | Already present on every endpoint measured: `rust/crates/gbrain-store/src/import_members.rs` (`fn move_chunk_indexes`) and `rust/crates/gbrain-napi/src/families/import_members.rs`. Only the TypeScript binding and its member-access entry are late. |
| Tests that move with it | `test/engine-parity/import-members.test.ts` (file, 8.3). 8.3 hub entries also land in `test/engine-parity/coverage.ts`, `test/engine-surface-coverage.test.ts`, `test/engine-sql-caller-raw-sql-pins.test.ts` and `test/helpers/postgres-engine-sql-cases.ts`. `src/core/import-file.ts` itself is placed at 8.3. |

The next two blocking operations, which also clear only in part 8:

| Operation | Caller | Store member (cut) | Tests (cut) |
|---|---|---|---|
| `remember` (CLI and MCP) | `src/core/facts/withdrawal.ts:289` | `isFactPurged` in `src/core/rust-engine/store-members/trust-withdrawals.ts` and `READ_MEMBERS` in `member-access.ts` (**8.5**) | `test/engine-parity/trust-withdrawals.test.ts` (8.5) |
| MCP keyword `search` | `src/core/search/keyword-paging.ts:218` | `searchKeywordPages` with `excludePrivate` in `src/core/rust-engine/members/content.ts` and `members.ts` (**8.2**) | `test/engine-parity/search-privacy.test.ts`, `test/engine-parity/search-private-fence.test.ts` (8.2 hub entries) |

The 5.x blockers are already cleared by 6.8: `init --rust` (5.1i), the setup migration's `executeRaw` (part 6), and MCP `access_control` (part 6).

## Named differences on the passing endpoints (8.7, 9.4)

Volatile, and present on both PGLite runs or shaped as a timestamp or UUID:
- init: `content.brain_id`, `content.source_incarnation`, `first_value.memory_check.elapsed_ms`
- links and get_links: `recorded_at`, `retired_at`
- remember (CLI and MCP): `revision`, `outcome.revision`, `request_id`, `created_at`, `updated_at`, and the same keys under `write_request`
- recall: `facts[].created_at`
- get_page: `knowledge_revision`, `text_projection_revision`, `revision`, `created_at`, `updated_at`, `ingested_at`
- put_pages (and read-back): `pages[].revision`
- get_page after put_pages: also `effective_date` (the write time, because the pages carry no date)

Exempted real: `engine` on init, and `duration_s` on CLI import (see Method). 14 of 32 steps are raw byte-equal on both 8.7 and 9.4. The rest are equal after the volatile fields above.

## Limits of this measurement

- Postgres was not measured. The driver has no Postgres arm, and the C1 test's Postgres arm skipped.
- Only stdout is compared. Stderr notices, `[AGENT]` blocks and progress lines are not compared.
- A shape-based volatile rule (ISO or UUID) could hide a wrong date. On 8.7 and 9.4 every such value was a run timestamp or a fresh id (listed above). None was a content date.
- The corpus is 7 pages, and the embedder is a local hashed model. Ranking parity under a real embedding model was not tested.
- The plan-10x blind spots of the C1 test do not apply to the driver's verdicts. The driver compares numbers exactly, not with the `-?\d+\.\d{7,}` scrub, and it compares the whole MCP result. The `seeded: true` shadow-opener point (A-W1) was not checked.
- Cells after a refused import measure an empty brain. They tell nothing about read-path parity on 5.3 to 7.6.
- 5.1c to 5.1f could not run any verb by design (ruling A). That is expected, not a regression.
