# C1 endpoint matrix: fresh `gbrain init --rust` on 14 part cuts

Measurement only. No plan, gate, date, manifest or code changed. Round 2 adds cuts 8.1 to 8.6, a PostgreSQL arm (local container, no real data) and a byte-for-byte stderr compare on CLI and MCP.

## TL;DR

We learned that the fresh-init path (C1) first passes at cut **8.6**. At 8.6 all 6 verbs pass on CLI and MCP, byte for byte against the TypeScript PGLite reference, apart from named volatile fields. 8.5 is one cell short: MCP import (`put_pages`) is refused because the store member `matchTakeRows` (takes) lands at 8.6. The C1 proof test passes already at 8.5, because it has no MCP import step. Stderr is byte-equal on every CLI verb and every MCP call at 8.6. Only 2 lines in the MCP serve stream differ, and Rust matches PostgreSQL on both. The PostgreSQL arm passes on all 14 cuts after 3 named differences.

You should name **8.6** as the first C1 cut, and add an MCP `put_pages` step to the C1 proof test, so that the test cannot pass at 8.5 again.

| | |
|---|---|
| Exact first cut where C1 passes (all 6 verbs, CLI and MCP, stdout) | **8.6** |
| Cuts that pass | 8.6, 8.7, 9.4 |
| Last failing cut | 8.5: MCP import (`put_pages`) REFUSED, `matchTakeRows` needs the `takes` capability |
| Stderr at 8.6 | CLI: 14 of 14 steps byte-equal. MCP: 14 of 14 calls byte-equal. MCP serve stream: 2 lines differ per serve (named below) |
| PostgreSQL arm (driver) | PASS on all 14 cuts against PGLite, after 3 named differences (`stale`, scores past the 7th decimal, init engine label and store path) |
| PostgreSQL arm (C1 proof test) | 6 pass, 0 fail on 8.5, 8.6, 8.7 and 9.4 (PGLite, PostgreSQL and Rust arms) |
| Round 1 result | 8.7 first passing endpoint. Still true for endpoints; 8.6 is the exact cut |

## Inputs (pinned)

| Item | Value |
|---|---|
| Plan of record | p16.3, `docs/handoff/parts-cutter/cut-plan.json` on `rust-engine/parts-manifest` at `99504087d2`, sha1 `d014f93c4272072d203e8a64776e98c02824e34b` |
| Plan master | `e5bdba554e633c1412118a60ae6ca473e8baa35b` |
| Plan merged head | `b8820dcf10524cd0e27a5f38de3e4b07009617f4` |
| Cuts | the 8 part endpoints (5.1c, 5.1f, 5.3, 5.10, 6.8, 7.6, 8.7, 9.4) and every cut of part 8 before its endpoint (8.1 to 8.6) |
| Cutter | `cut.ts` from the same manifest commit, `--out` into a detached worktree. In-range additions from `vorflux/fullunit-driver` `additions.tsv` applied (for 5.1c: `addb2fe8c0` applied, `4fb868192f` covered; no addition is in range for the other cuts) |
| Report base | `origin/master` `b39a5c5bf0e6b0dccac39137f63f3ad190076923` |
| Toolchain | Bun 1.4.5, cargo 1.100, Linux x64 glibc, 32 cores |
| PostgreSQL | container image `pgvector/pgvector:pg16` (the major version CI uses), bound to 127.0.0.1 only, data on tmpfs. Each brain is a scratch database made by `CREATE DATABASE` before init and dropped (`WITH (FORCE)`) after the run. No real data |
| Corpus | the 7 pages of the C1 proof test; digest `8630d9b993a0418aada38a3efc6c795a44c577c29693d8eb980f2db43bfb01ce` (sha256 over sorted `path\0content\0`) |
| Embedder | local fixed-vector embedder (384-wide hashed bag of words) behind `OLLAMA_BASE_URL`, model `ollama:all-minilm`. No paid provider was called |

## Build table

Every cut built. `cargo build --release -p gbrain-napi`, `CARGO_INCREMENTAL=0`, one target dir per Rust tree hash. The tree is the pinned identity. The cut commit carries the cut time, so it changes on each re-cut (round 2 re-cut every tree; every tree hash matches round 1).

| Cut | Tree | Blob check | Rust tree hash | Build s | Addon sha256 (16) |
|---|---|---|---|---|---|
| 5.1c | `d33be1babc` | 2150/2150 match | `ca01c84b9456e1eb` | 272 | `177e7460b4c030fa` |
| 5.1f | `e2925aeb8a` | 2192/2192 match | `b1582d1ace4de18d` | 261 | `623158f9f747681f` |
| 5.3 | `783a16d46c` | 2419/2419 match | `f88683df85b836e3` | 261 | `c6abf129f5d78265` |
| 5.10 | `929aad0117` | 2627/2627 match | `c5681218f76931a5` | 266 | `96011285cadd21fa` |
| 6.8 | `6effcd9e66` | 2864/2864 match | `adab763f2fee67f3` | 262 | `5f33c6f4229fc0f2` |
| 7.6 | `53c8a04c9d` | 3043/3043 match | `429208a8438b2c4c` | 264 | `0b1ece68148ae201` |
| 8.1 | `68b4aae2b7` | 3081/3081 match | `429208a8438b2c4c` (same as 7.6) | cached | `0b1ece68148ae201` |
| 8.2 | `29181ba8d1` | 3150/3150 match | `dc3de6e3d0c85f50` | 224 | `7e7070e1a89e2bb6` |
| 8.3 | `8001765c86` | 3212/3212 match | `dc3de6e3d0c85f50` (same as 8.2) | cached | `7e7070e1a89e2bb6` |
| 8.4 | `02040beca2` | 3248/3248 match | `dc3de6e3d0c85f50` (same as 8.2) | cached | `7e7070e1a89e2bb6` |
| 8.5 | `4073b77502` | 3378/3378 match | `5ff4162efe18f279` | cached | `aca3632d14fea515` |
| 8.6 | `9ab81cd878` | 3416/3416 match | `5ff4162efe18f279` (same as 8.5) | cached | `aca3632d14fea515` |
| 8.7 | `1500ea5f6b` | 3502/3502 match | `5ff4162efe18f279` (same as 8.5) | 256 | `aca3632d14fea515` |
| 9.4 | `8a5206144a` | 3756/3756 match | `5ff4162efe18f279` (same as 8.5) | cached | `aca3632d14fea515` |

8.5, 8.6, 8.7 and 9.4 run the same Rust addon. So the 8.5 to 8.6 change is in TypeScript only (the `matchTakeRows` binding and its `READ_MEMBERS` entry).

## Method

The cuts do not carry the C1 proof test (it exists only on the merged head and in the C1-proof cut). A standalone driver therefore runs the verbs directly. The driver source is [c1-endpoint-matrix-driver.ts.txt](c1-endpoint-matrix-driver.ts.txt).

- **Arms.** `pglite-a` is the reference. `pglite-b` is a second PGLite run, used only as a noise control. `rust` is the arm under test. `postgres-a` is the PostgreSQL arm, compared against `pglite-a`. `postgres-b` is a second PostgreSQL run, used only as a noise control for `postgres-a`. Each arm has its own scratch HOME and a minimal environment: `HOME`, `GBRAIN_HOME=''`, `TMPDIR`, `PATH`, `LANG=C.UTF-8`, `TZ=UTC`, `OLLAMA_BASE_URL`, `GBRAIN_NO_ONBOARD_NUDGE=1`, `GBRAIN_RUST_ENGINE_ADDON=<absolute addon path>`. No `DATABASE_URL` is set; PostgreSQL init writes the URL into the brain's own config.
- **Init.** PGLite: `init --pglite --db-only --embedding-model ollama:all-minilm --json`. Rust: `init --rust --embedding-model ollama:all-minilm --json`. PostgreSQL: `init --url <scratch database> --db-only --non-interactive --embedding-model ollama:all-minilm --json` (the C1 proof test's PostgreSQL argv).
- **Brain A, CLI.** `import <corpus> --json`, `embed --stale`, `search` (keyword, hybrid, `--json`), `query` (vector, hybrid, `--no-expand --json`), `get notes/bicycle` and `get people/alice-example` (Markdown), `remember ... --json`, `recall --entity` and `recall <topic>` (`--json`). Extra rows: `links --status all`, `links --as-of 2022-06-01`, `backlinks`.
- **Brain A, MCP** (stdio `serve`). `search` x2, `query` x2, `get_page`, `remember` (then `get_write_request` until settled), `recall` x2. Extra rows: `get_links` x2.
- **Brain B, MCP import.** MCP has no `import` tool. The MCP import path is `put_pages`. The driver runs a fresh init, then `put_pages` with the corpus (fixed `request_id`, `wait_ms` 25000). It reads the batch back through `put_pages {request_id}` until it is terminal and its links settled. Then it runs `get_page people/alice-example` and a keyword `search`.
- **Serve shutdown.** The driver ends the serve's stdin and waits up to 30 s for it to exit by itself. (The MCP SDK's own `close()` sends SIGTERM after 2 s, which would cut off a slow clean shutdown.) The exit code and signal are a compared step. Every serve on every arm and cut exited `0` with no signal.
- **Stdout compare.** Two named substitutions only: the arm's HOME path becomes `<home>`, and the store becomes `<store>` (the store path on PGLite and Rust; the database URL and the database name on PostgreSQL). JSON is compared by path, and MCP `text` blocks are parsed as JSON when they parse. The MCP compare covers the whole result (`content`, `_meta`, `isError`). Markdown is compared line by line.
- **Stdout diff classes.**
  - `volatile`: the same path also differs between the two control runs (`pglite-a`/`pglite-b`, and for PostgreSQL also `postgres-a`/`postgres-b`), or both values have an ISO-timestamp or UUID shape.
  - `score`: a number under a score key that differs by 1e-6 or less (verdict FAIL-score on Rust).
  - Anything else is `real` (verdict FAIL).
- **Stderr compare (new).** The full stderr of init and of every CLI step. The full stderr of every MCP serve, as one stream per serve, and also the slice of it that arrived during each call (the slice is read 50 ms after the reply). Same two substitutions; nothing else is removed. A step is `BYTE-EQUAL` when the bytes match. Otherwise the lines are aligned (longest common subsequence) and each differing line gets one class:
  - `volatile:control`: the same line also differs between the control runs.
  - `volatile:order`: the same line is on both sides, in a different order.
  - `volatile:timing`, `volatile:iso-time`, `volatile:uuid`: the line matches a line on the other side after that token class is masked (a duration such as `3ms`, an ISO timestamp, a UUID).
  - `real`: anything else.
  - A step with only volatile lines is `EQUAL-AFTER-NAMED`. A step with a real line is `DIFF`.
- **Named stdout exemptions** (the only `real` diffs that do not fail a cell):
  - `$.engine` on init (`pglite` against `rust` or `postgres`). This is the requested engine.
  - `$.duration_s` on CLI import. This is wall-clock time.
  - PostgreSQL only: the init receipt has no `path` key (a server database, not a file), and `stale` on search and query rows (see the PostgreSQL section).
- **Named stderr exemption.** Init stderr names the engine that it sets up (the stderr form of `$.engine`). It is reported below, not counted in a cell.
- **Cell rule.** A cell is the first step of that verb and surface that does not pass, in run order. FAIL means a non-zero exit or a real diff. REFUSED means a typed refusal (`engine_capability_missing`, or `unavailable` naming a missing capability); a refusal is not a pass. A `put_pages` result with `state: "failed"` whose page errors are all `engine_capability_missing` also counts as REFUSED (the driver's raw verdict for that step is FAIL). NOT RUN means an earlier step made the step impossible.

## Matrix: Rust against PGLite, stdout (14 cuts x 6 verbs x 2 surfaces)

Footnotes give the first error line and file:line. Line numbers are in that cut's tree.

| Cut | init | import CLI | import MCP | search CLI | search MCP | query CLI | query MCP | get CLI | get MCP | remember CLI | remember MCP | recall CLI | recall MCP |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 5.1c | FAIL [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] |
| 5.1f | FAIL [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] | NOT RUN [a] |
| 5.3 | FAIL [b] | REFUSED [c] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [f] | REFUSED [d] | REFUSED [g] | REFUSED [d] | REFUSED [g] | REFUSED [d] |
| 5.10 | FAIL [b] | REFUSED [c] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [e] | REFUSED [d] | FAIL [f] | REFUSED [d] | REFUSED [g] | REFUSED [d] | REFUSED [g] | REFUSED [d] |
| 6.8 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | REFUSED [i] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 7.6 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | REFUSED [i] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.1 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | REFUSED [i] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.2 | PASS | REFUSED [c] | REFUSED [h] | FAIL [e] | FAIL [o] | FAIL [e] | FAIL [j] | FAIL [f] | FAIL [k] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.3 | PASS | REFUSED [p] | REFUSED [q] | FAIL [r] | PASS | FAIL [r] | PASS | REFUSED [s] | REFUSED [s] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.4 | PASS | REFUSED [p] | REFUSED [q] | FAIL [r] | PASS | FAIL [r] | PASS | REFUSED [s] | REFUSED [s] | REFUSED [l] | REFUSED [l] | FAIL [m] | FAIL [m] |
| 8.5 | PASS | PASS | **REFUSED [q]** | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |
| **8.6** | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |
| 8.7 | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |
| 9.4 | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS |

Extra rows (not in the 6 verbs):

| Cut | links/backlinks CLI | get_links MCP (all, as of 2022-06-01) |
|---|---|---|
| 5.1c, 5.1f | NOT RUN [a] | NOT RUN [a] |
| 5.3, 5.10 | REFUSED: `getLinks (option temporal)`, `links` capability | REFUSED [d] |
| 6.8 to 8.2 | FAIL [n] | FAIL [n] |
| 8.3, 8.4 | PASS | FAIL [t] |
| 8.5 to 9.4 | PASS | PASS |

Cells after a refused import read an empty or partial brain. Those FAIL cells are consequences of the refusal. They do not show that the read path is wrong. They do not show that it is right either.

### Footnotes

- **[a]** `Error [unknown_flag]: unknown flag --rust for 'gbrain init' (did you mean --dest?)`, rc 2. Raised at `src/cli/cli-error.ts:144`. `src/commands/init.ts` has no `--rust` in 5.1c or 5.1f; the cut plan places `init.ts` at 5.1i (manifest ruling A: rc 2 up to 5.1h).
- **[b]** `init` exits 0, but `setup_migrations` differs: PGLite `applied` 5, `pending` 0; Rust `applied` 0, `pending` 4, `failed: "migration_failed"`. Migration v0.11.0 fails in its `jobs smoke` step (`src/commands/migrations/v0_11_0.ts:92`) on `executeRaw` (`raw_sql`). Every later Rust CLI step on 5.3 and 5.10 prints a `[migrations_pending]` `[AGENT]` block on stderr. Fixed by 6.8.
- **[c]** `Error [engine_capability_missing]: This brain's engine does not support moveChunkIndexes yet (it needs the chunks capability), so nothing ran.` Caller: `src/core/import-file.ts:806` (`applyMoveWaves`) -> `src/core/page-state/chunk-moves.ts:82`. Raised at `src/core/rust-engine/errors.ts:23`. Through 8.1, `embed --stale` is also refused (`executeRaw`, `raw_sql`).
- **[d]** `engine_capability_missing: This brain's engine does not support <tool> for a remote caller yet (it needs the access_control capability), so nothing ran.` Raised at `src/mcp/engine-access-refusal.ts:24`. Every MCP tool is refused on 5.3 and 5.10. The capability is present at 6.8; the exact cut inside part 6 was not measured.
- **[e]** Real diff `$.length`: PGLite 1 (keyword) or 7 (hybrid, vector), Rust 0. The brain is empty because of [c].
- **[f]** `Error [page_not_found]: Page not found: notes/bicycle`, rc 1. The brain is empty because of [c].
- **[g]** CLI remember: `Error [unavailable]: ... executeRaw ... raw_sql`. CLI recall: `Error [engine_capability_missing]: ... executeRaw ... raw_sql`.
- **[h]** `put_pages` returns `state: "failed"` with 7 of 7 pages failed, each with `engine_capability_missing: ... moveChunkIndexes ... It was refused at publication on 3 claims, the limit (3)`. Same member as [c].
- **[i]** Keyword search: `engine_capability_missing: This brain's engine does not support searchKeywordPages (option excludePrivate) yet (it needs the keyword_search capability), so nothing ran.` Caller: `src/core/search/keyword-paging.ts:218`. Cleared at 8.2.
- **[j]** Real diffs on the empty brain: vector query `$._meta.retrieval.crag.reason` is `weak_semantic_top` against `zero_results`; `$._meta` gains `gbrain_notices`; hybrid `$.content.length` 4 against 3.
- **[k]** `page_not_found: Page not found: notes/bicycle` (empty brain).
- **[l]** `Error [unavailable]: This brain's engine does not support isFactPurged yet (it needs the facts capability), so nothing ran.` Caller: `src/core/facts/withdrawal.ts:289`. MCP returns the same code. Cleared at 8.5.
- **[m]** Real diffs: `$.facts.length` and `$.total` 1 against 0 (CLI) and 2 against 0 (MCP). There are no facts because of [l].
- **[n]** Real diffs: `links` `$.length` 5 against 0, as-of 3 against 0, `backlinks` 2 against 0 on the empty brain.
- **[o]** 8.2: the keyword refusal [i] is gone. Keyword search now runs and returns 0 rows against 1, because the brain is still empty ([c], [h]).
- **[p]** 8.3 and 8.4: `moveChunkIndexes` is bound now, and all 7 files import (`[import.files] 7/7 ... imported=7`). The post-import `[extract.stale]` phase is then refused: `Error [engine_capability_missing]: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.` rc 1. The exact caller was not pinned. Cleared at 8.5.
- **[q]** `put_pages` returns `state: "failed"`, 7 of 7 pages failed, each with `engine_capability_missing: This brain's engine does not support matchTakeRows yet (it needs the takes capability), so nothing ran. It was refused at publication on 3 claims, the limit (3)`, `detail: member=matchTakeRows capability=takes outcome=none written=nothing`. Callers in the 8.5 tree: `src/core/persistence/canonical-projections.ts:698` (the take-collision fence at publication) and `src/core/persistence/import-reads.ts:170`. The serve stderr shows one `[persistence] phase=publication reason=engine_capability_missing` line per claim. `matchTakeRows` enters `READ_MEMBERS` in `src/core/rust-engine/member-access.ts:291` at 8.6. On 8.3 and 8.4 the same refusal shows.
- **[r]** 8.3 and 8.4: keyword search passes. Hybrid search and both queries return the same rows and scores, but one field differs: `$[1].stale` is `true` on PGLite and `false` on Rust. Import stopped during `extract.stale` [p]; the link between the two was not pinned. The field matches from 8.5.
- **[t]** 8.3 and 8.4: MCP `get_links` (all, and as of 2022-06-01) returns the same links, but `$.content[0].text[0].context` is `''` on PGLite and the page text on Rust. The CLI `links` rows pass on the same brain. The cause was not pinned. It matches from 8.5.
- **[s]** `Error [engine_capability_missing]: This brain's engine does not support pageAwaitsRederive yet (it needs the pages capability), so nothing ran.` Caller: `src/core/ops/get-page-projection.ts:232`. `pageAwaitsRederive` enters `READ_MEMBERS` (`member-access.ts:288`) at 8.5.

## The exact first passing cut: 8.6

- **Strict rule:** 8.6. No Rust cell anywhere is FAIL-score.
- **What 8.6 adds:** the takes store members. `matchTakeRows` (TypeScript binding in `src/core/rust-engine/store-members/takes.ts`, entry in `READ_MEMBERS`), which `put_pages` needs at publication. 8.5 and 8.6 run the same Rust addon (`aca3632d14fea515`).
- **Where each blocker clears:**

| Blocker | Verb and surface | Refused through | Clears at |
|---|---|---|---|
| `searchKeywordPages (excludePrivate)` | search MCP | 8.1 | 8.2 |
| `moveChunkIndexes` | import CLI and MCP | 8.2 | 8.3 |
| `executeRaw` in post-import `extract.stale` | import CLI | 8.4 | 8.5 |
| `pageAwaitsRederive` | get CLI and MCP | 8.4 (shown from 8.3, when pages exist) | 8.5 |
| `isFactPurged` | remember CLI and MCP | 8.4 | 8.5 |
| `matchTakeRows` | import MCP (`put_pages`) | 8.5 (shown from 8.3) | **8.6** |

- **The C1 proof test passes one cut early.** The proof test, copied unchanged into 8.5, 8.6, 8.7 and 9.4 as a scratch file that was not pushed, gives 6 pass, 0 fail on each, with its PostgreSQL arms running. It passes at 8.5, where MCP import is still refused, because its MCP steps are reads, `remember` and `recall` on a brain that the CLI imported. It has no `put_pages` step.
- **Raw byte-equal stdout at 8.6:** 16 of 32 compared steps (the same count as 8.7 and 9.4; 15 on 8.5). The count includes the 2 settle polls and the 2 serve exits. The rest are equal after the volatile fields below.

## Stderr: Rust against PGLite

| Cut | CLI steps (14) | MCP calls (14) | MCP serve stream (A, B) | Init (named) |
|---|---|---|---|---|
| 5.3, 5.10 | 14 DIFF: refusals, and a `[migrations_pending]` `[AGENT]` block on every step | 11 BYTE-EQUAL, 2 DIFF (`search keyword`, `put_pages`), 1 not run | DIFF | engine lines |
| 6.8, 7.6, 8.1 | 3 BYTE-EQUAL, 11 DIFF (refusals, empty-brain notices) | 11 BYTE-EQUAL, 3 DIFF (`search keyword`, `search hybrid`, `put_pages` with one `[persistence]` line per refused claim) | DIFF | engine lines |
| 8.2 | 3 BYTE-EQUAL, 11 DIFF | 12 BYTE-EQUAL, 2 DIFF (`search keyword`, `put_pages`) | DIFF | engine lines |
| 8.3, 8.4 | 9 BYTE-EQUAL, 5 DIFF (`import`, both `get`, `remember`, `recall entity`) | 13 BYTE-EQUAL, 1 DIFF (`put_pages`, [q]) | DIFF | engine lines |
| 8.5 | 13 BYTE-EQUAL, 1 EQUAL-AFTER-NAMED (`timing`) | 13 BYTE-EQUAL, 1 DIFF (`put_pages`, [q]) | DIFF | engine lines |
| **8.6** | **14 BYTE-EQUAL** | **14 BYTE-EQUAL** | DIFF, 2 lines per serve | engine lines |
| 8.7, 9.4 | 13 BYTE-EQUAL, 1 EQUAL-AFTER-NAMED (`timing`) | 14 BYTE-EQUAL | DIFF, 2 lines per serve | engine lines |

The 14 MCP calls are the 10 on brain A (`search` x2, `query` x2, `get_page`, `get_links` x2, `remember`, `recall` x2) and the 4 on brain B (`put_pages`, its read-back, `get_page`, `search`). The two settle polls are driver checks and have no stderr row. 5.1c and 5.1f have no Rust stderr rows, because init failed.

The difference between 8.6 (14 of 14 CLI steps byte-equal) and 8.7 or 9.4 (13 plus 1) is run noise: on 8.6 the two PGLite runs happened to print the same `collect_files` duration, so no step needed the timing class.

**Named stderr differences on the passing cuts (8.6, 8.7, 9.4).**

1. MCP serve stream, both brains, every cut from 6.8:
   - PGLite: `[serve-sync] on-commit: owner of this host's notifier (serve)`
   - Rust: `[serve-sync] on-commit: owner of this host's notifier (serve, fence 1)`
2. MCP serve stream, both brains, every cut from 5.3: Rust prints `GBrain MCP server: graceful exit (stdin-end)` as its last line. PGLite does not. Both serves exit `0` with no signal, after a stdin end, within about 70 ms. The driver did not send a signal, so the missing line is not a kill artifact.
3. CLI `import`, `volatile:timing` only: `[gbrain phase] import.collect_files done 2ms files=7` against `3ms`. The two PGLite runs differ on this same line on 8 of 14 cuts (5.1f, 6.8, 7.6, 8.1, 8.3, 8.4, 8.7, 9.4).
4. Init (named exemption, the stderr form of `$.engine`):
   - PGLite prints `Setting up local brain with PGLite (no server needed)...` and `  Setting up brain schema (v354)...`.
   - Rust prints `Setting up local brain with the Rust engine (opt-in; no server needed)...` and no schema line.

PostgreSQL prints the same text as Rust on differences 1 and 2. On these two lines PGLite is the odd one out, not Rust. Between Rust and PostgreSQL at 8.6, the serve streams differ only by the PostgreSQL transport line and the `[backup]` count (see below).

The two PGLite runs were byte-equal on stderr for every step except difference 3. No `iso-time`, `uuid` or `order` class fired on any cut.

## PostgreSQL arm

**Driver (all 14 cuts): PASS against PGLite on every verb and surface, stdout**, after these named differences. They are the same on every cut:

| Difference | Where | Detail |
|---|---|---|
| `stale` | CLI `search --match hybrid`, `query` (vector, hybrid): `$[1].stale` | PGLite `true`, PostgreSQL `false`. This is the C1 proof test's `POSTGRES_UNCOMPARED_FIELD`: the PostgreSQL keyword statements in `postgres-engine.ts` select `false AS stale`. Present on all 14 cuts |
| Scores | the same 3 CLI steps: `score`, `cosine`, `base_score` | Largest difference 4.1e-8 (float32 against float64 cosine). Equal at 6 decimals. MCP scores are byte-equal |
| Init receipt | `$.engine` (`postgres`), no `path` key | by design |

13 of 32 PostgreSQL steps are raw byte-equal at 8.6 (the same on 8.5, 8.7 and 9.4). The PostgreSQL arm passes on 5.1c to 7.6 too. The PostgreSQL path is TypeScript and does not depend on the Rust parts.

**PostgreSQL stderr against PGLite:**
- CLI: every step BYTE-EQUAL on every cut. `import` is EQUAL-AFTER-NAMED (`volatile:timing`, as above) on the 8 cuts where the PGLite control differs on that line.
- MCP calls: 12 of 14 BYTE-EQUAL on every cut. The 2 DIFF calls are the first call on each serve (`search keyword` on brain A, `put_pages` on brain B). That call carries the serve's one-time backup check: PGLite `[backup] checked 1 asset(s): 1 without a git remote (computed_by=serve)`, PostgreSQL `... 0 without a git remote ...`. The PGLite store is a local file asset; the PostgreSQL brain is a server database. Rust prints the PGLite line on brain A from 8.3 and on brain B from 8.6. Up to 8.5, Rust brain B holds no pages after the refused `put_pages`, and it prints `[backup] checked 0 asset(s): 0 without a git remote (computed_by=serve)`.
- MCP serve stream: differences 1 and 2 above, the backup line, and one extra PostgreSQL line `[gbrain serve] transport pooler_mode=session_or_direct prepare=true max_pipeline=100 max_pipeline_reason=default statement_timeout=5min`.
- Intermittent: on 2 of 14 runs (5.1c and 8.1), one PostgreSQL serve also printed `[serve-sync] on-commit: releasing the notifier lease failed: No database connection: connect() has not been called. ...` at shutdown. The serve still exited `0`. The `postgres-b` control did not print it on those cuts. This is a shutdown race on PostgreSQL. It does not touch the C1 verdict.
- Init: PostgreSQL prints its connect, pgvector and migration lines (`348 migration(s) applied` on 8.6) instead of the PGLite setup lines (named exemption).

**C1 proof test, PostgreSQL arm.** With `DATABASE_URL` set to a test-named database in the container (`GBRAIN_TEST_ALLOW_DATABASE_URL=1`, one shot), the test gives 6 pass, 0 fail, 0 skip on 8.5, 8.6, 8.7 and 9.4. Its PostgreSQL arms ran on both tests (first-day commands, about 19 s; second source and named sync, about 21 s). Every scratch database that the test and the driver made was dropped afterwards.

## Named volatile stdout fields on the passing cuts (8.6, 8.7, 9.4)

Volatile, and present on both PGLite runs or shaped as a timestamp or UUID:
- init: `content.brain_id`, `content.source_incarnation`, `first_value.memory_check.elapsed_ms`
- links and get_links: `recorded_at`, `retired_at`
- remember (CLI and MCP): `revision`, `outcome.revision`, `request_id`, `created_at`, `updated_at`, and the same keys under `write_request`
- recall: `facts[].created_at`
- get_page: `knowledge_revision`, `text_projection_revision`, `revision`, `created_at`, `updated_at`, `ingested_at`
- put_pages (and read-back): `pages[].revision`
- get_page after put_pages: also `effective_date` (the write time, because the pages carry no date)

Exempted real: `engine` on init, and `duration_s` on CLI import.

## Limits of this measurement

- The per-call MCP stderr slice depends on arrival time. The driver reads it 50 ms after each reply. A line that arrives later counts against the next call. The whole serve stream is also compared, so no line is lost; only its attribution can move.
- The serve stderr from the settle polls (`get_write_request`, `put_pages {request_id}`) falls into the next call's slice. It was empty on every passing cut.
- A shape-based volatile rule (ISO or UUID) could hide a wrong date. On 8.6, 8.7 and 9.4 every such stdout value was a run timestamp or a fresh id (listed above). On stderr no such rule fired.
- The corpus is 7 pages, and the embedder is a local hashed model. Ranking parity under a real embedding model was not tested.
- The exact caller of the 8.3/8.4 `extract.stale` `executeRaw` refusal [p] was not pinned.
- Inside part 6 the exact cut where MCP `access_control` arrives was not measured. Part 6 and part 7 have no effect on the C1 answer, because 8.1 still fails.
- PostgreSQL ran one version (pg16, pgvector image) on one machine. Its `stale` and score differences are the same ones that the C1 proof test already names.
- 5.1c to 5.1f could not run any Rust verb by design (ruling A). That is expected, not a regression.
