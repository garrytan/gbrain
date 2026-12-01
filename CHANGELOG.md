# Changelog

This records what each gbrain-evals release changed and what its measurements meant at the time. Versions follow `VERSION` and `package.json`. Historical scores keep their original dates; later corrections do not turn them into measurements of today's code.

## [0.10.289] - 2026-12-01

Preregistered the counted 40-turn gbrain agent wave on sealed BEAM-10M S1 at gbrain v0.60.793.0 (`e463caf11`), pairing `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and an isolated `particle-1` cell against frozen `baseline-file-agent` and single-shot `bn10-newest` rows under cross-family frontier judges calibrated with an amended R138 three-family blind model panel, R111 per-arm pilots, and an R113 half-N O'Brien-Fleming interim look. Nothing in the counted wave has run yet ([docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md](docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md), GST-4551).

### Wire 40-turn gbrain-agent for BEAM-10M with metering proxy, recall and GBRAIN_F6=1

- [eval/runner/systems/gbrain-agent.ts](eval/runner/systems/gbrain-agent.ts) enables `recall` beside `query`,
  `search` and `get_page`, `GBRAIN_F6=1` conversation fact extraction with `safe-chunks` repair during
  `finishIngest`, `imessage-slack` inline-dated transcript rendering so long multi-line turns parse cleanly, and a
  default `token_budget` of 5,500 on F6 `query` calls so `search.query_facts_block` activates automatically, while
  leaving non-F6 callers unchanged and routing all in-process embedding, reranker, extraction and reader HTTP calls
  through `providerProxy` with sanitized loopback-only URL containment and scrubbed credential headers.
- [eval/runner/q1/cell.ts](eval/runner/q1/cell.ts), [eval/runner/q1/calibration-cell.ts](eval/runner/q1/calibration-cell.ts)
  and [eval/runner/metering-proxy.ts](eval/runner/metering-proxy.ts) unblock `GbrainAgentSystem` under
  `opts.providerProxy`, verify the installed or overlaid gbrain build against the cell's pinned version, commit and
  package hash before running in-process, stop in-process `gbrain-defaults` F6 cells before answers or judges when an
  F6 build fails while keeping shim F6 cells on their existing degraded path, enforce a paid window on paid
  `particle-1` cells and forward it through campaign and calibration launches, preserve accumulated turn usage on
  mid-answer lease refusals, register `BN10-agent`, `BN10-agent-particle` and `BN10-agent-dry` wave definitions
  without changing frozen waves, and include active addon cells in `pinnedJudgeRouteCaps`.
- [eval/runner/q1/cells/bn10.ts](eval/runner/q1/cells/bn10.ts),
  [eval/runner/q1/cells/bn10-cells.json](eval/runner/q1/cells/bn10-cells.json),
  [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) and
  [eval/runner/q1/cells/schema.json](eval/runner/q1/cells/schema.json) add the 40-turn `bn10-agent` BEAM-10M
  frontier cell, the isolated `bn10-agent-particle` cell, and the paired BEAM-1M ingest dry-run cells beside the
  existing single-shot `bn10-newest` cells without modifying frozen cells.
- [eval/runner/bn10/stage0-smoke.ts](eval/runner/bn10/stage0-smoke.ts) and
  [test/eval/gbrain-agent-proxy-f6.test.ts](test/eval/gbrain-agent-proxy-f6.test.ts) add the Stage-0 mechanical
  smoke planner, runner and reporter on public BEAM-1M conversation `1m-16` with authenticated proxy tokens,
  window-bound ledger tracking, reuse metadata validation and fail-closed completeness gates, alongside keyless
  mock-server regression tests.

### Align BEAM-10M gbrain-agent pin to gbrain v0.60.793.0

- Updated the unfrozen BEAM-10M 40-turn `bn10-agent` cell definitions in [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) and regenerated [eval/runner/q1/cells/bn10-cells.json](eval/runner/q1/cells/bn10-cells.json) from gbrain `v0.60.791.0` (`13e70cb42`) to `v0.60.793.0` (`e463caf11`) with the matching installed package hash, restoring the in-process pin check in [test/eval/gbrain-agent-proxy-f6.test.ts](test/eval/gbrain-agent-proxy-f6.test.ts) while leaving frozen historical cells unchanged.

### Re-judge cost-and-speed answers with a frontier judge and add a GBRAIN_F6=1 row

- [eval/runner/cs1-rejudge.ts](eval/runner/cs1-rejudge.ts) and [eval/runner/cs1-load.ts](eval/runner/cs1-load.ts) add
  a resumable cross-family `gemini-4-neon` re-judge runner (with a shared per-window spend ledger across retries,
  timeouts, resumes and shards) and a fail-closed `--verdicts` loader verifying schema, `prompt_sha256`, judge
  consistency and `STOP` finishes, covered by keyless tests in
  [test/eval/cs1-rejudge.test.ts](test/eval/cs1-rejudge.test.ts).
- [eval/systems/gbrain-defaults/shim.py](eval/systems/gbrain-defaults/shim.py) fixes `retrieve()` under
  `GBRAIN_F6=1` so rank-1 saved facts from `top_fact` and fact-row provenance fields carry through cleanly, covered
  by [test/eval/gbrain-defaults-f6.test.ts](test/eval/gbrain-defaults-f6.test.ts).
- [eval/runner/q1/cells/cs1.ts](eval/runner/q1/cells/cs1.ts),
  [eval/runner/q1/cells/cs1-cells.json](eval/runner/q1/cells/cs1-cells.json) and
  [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) add the `cs1.gbrain-defaults.f6-extract`
  addon, pilot and capacity cells for `GBRAIN_F6=1` Arm P (`search.query_facts_block`).
- [docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
  publishes the frontier-judged rankings across all 3,200 saved November 24 answers plus 400 counted
  `gbrain-defaults-f6` answers on `gbrain v0.60.791.0` with `GBRAIN_F6=1` and Arm P `search.query_facts_block`
  (94.0% Opus and 93.0% `particle-1` versus 73.5% / 70.5% on `v0.60.776.0` shipped defaults; 97.2% / 96.6% on the
  177 bulk-extracted questions versus 69.6% / 65.2% on the 23 post-build held-back questions), with verdicts, counted
  archive and offline recount script under
  [docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/).

### Tests run against gbrain v0.60.793.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.791.0 (`13e70cb42`) to v0.60.793.0
  (`e463caf11`), gbrain's newest release on 2026-12-01, 2 releases and 29 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin.
- Re-measured `gbrain dedupe auto --apply` and `gbrain dedupe reconcile` keyless on both stress seeds (`20261117` and
  `1975418963`) in [docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md):
  person `auto --apply` reached 40 of 40 C2 links, 20 of 20 C7 true collapses, 0 of 488 false merges (100.0%
  precision, 60 of 60), and 0 of 2,106 `--db-only` disk mutations; company `dedupe reconcile` stayed at 17 of 17 clean
  links and 0 of 172 false merges.
- Updated `eval/runner/swap-plan-adversary.ts` and case `P10` in `eval/generators/swap-plan-adversary-cases.ts` for
  v0.60.793.0's published `engine-bench.eval-gates/1` schema (emitting gbrain-evals' own publisher constant and
  recording `eval_gates_reason` per plan case), updated `test/eval/pinned-questions-paid.test.ts`'s refresh output-cap
  test for v0.60.793.0's raised `DEFAULT_MAX_OUTPUT_TOKENS` (8,192), and confirmed both blocking blind-spot gates
  (`people-merge-round-trip` 15 of 15 clean; `swap-plan-adversary` 2 of 2 controls READY, 0 of 80 adversarial READY)
  pass at `e463caf11`.

### Live recall grep+read baseline, scorecard redactor fixes, and judge-check reopen fix

- [docs/benchmarks/2026-12-01-live-recall-grep-baseline.md](docs/benchmarks/2026-12-01-live-recall-grep-baseline.md)
  and [docs/benchmarks/2026-12-01-live-recall-grep-baseline/](docs/benchmarks/2026-12-01-live-recall-grep-baseline/)
  publish the audited `grep`+`read` baseline over remote-accessible pages of Garry Tan's own brain on
  `gbrain v0.60.791.0` (98 kept paraphrase tasks: 73.5% correct / 60.2% grounded for `claude-opus-5-5` and 52.0% /
  36.7% for `particle-1`, with redacted public scorecards and cross-date comparison to November 9 Arm B).
- [eval/runner/live-recall/redact-scorecard.ts](eval/runner/live-recall/redact-scorecard.ts) and
  [eval/runner/live-recall/task-scorecard.ts](eval/runner/live-recall/task-scorecard.ts) strip private export
  file counts, byte sizes and hashes from public scorecards while keeping `export_deleted`, replace the static audit
  label with `Owner audit:`, and render the actual evaluated second-judge arms instead of a hardcoded list.
- [eval/runner/live-recall/tasks.ts](eval/runner/live-recall/tasks.ts) reuses the opened brain and active grep export
  directory across `runJudgeCheck` label-floor extension steps so auto-extension no longer aborts with
  `LR_NO_DATABASE_URL` after `openPostgresBrain` clears the database URL variable, covered by keyless tests in
  [test/eval/live-recall-tasks.test.ts](test/eval/live-recall-tasks.test.ts) and
  [test/eval/live-recall-grep.test.ts](test/eval/live-recall-grep.test.ts).
- [README.md](README.md) and [docs/README.md](docs/README.md) link both the live-recall `grep`+`read` baseline and
  the [cost-and-speed frontier re-judge](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) (#710), and
  [CLAUDE.md](CLAUDE.md) updates the `run-systems` judge-default note.

## [0.10.288] - 2026-12-01

- Replace retiring `gpt-4o-2024-08-06`, `gpt-4o-mini`, and `gpt-4.1-mini` live judge defaults across the memory-QA, multi-system, P4-stream, feedback-replay, and scoreboard runners with the cross-family frontier pair (`gemini:gemini-4-neon` at low thinking / temperature 0 for non-Google readers, calibrated on 419 human LongMemEval labels and 180 changing-facts labels in [docs/benchmarks/2026-11-29-human-labelled-judge-check.md](docs/benchmarks/2026-11-29-human-labelled-judge-check.md), and `anthropic:claude-opus-5-5` as the cross-family default for Google readers), while preserving historical instrument hashes, retrieval-only run hashes, and explicit cross-family `gpt-4.1-mini` BEAM bridge recounts.
- Harden runner preflight and stop accounting by validating all reader and judge routes and required judge credentials before paid work, enforcing cross-family judge checks across every family and refusing `particle-1` as a judge, routing `gemini:` judges through the metering proxy `/judge/` slot with route-cap preflight, preserving billed usage on OpenAI-compatible 503 responses in Cat 40, and rejecting Gemini judges at Cat 40 v1 claims-judge preflight before agent spend.

- Demote ceiling-saturated checks (`verbatim-probe` and `n2-judges`) from `README.md`'s headline comparison table into a labelled Regression and canary checks section and annotate their helper entries in `eval/registry.ts`, keeping their runners, receipts and regression tests intact.
- Replace the frozen October 2026 v0.60.138.0 scoreboard block in `README.md` with one current cross-system summary table built from the latest committed results on `main` (each row labelled with its measured gbrain build), preserving the byte-identical headline block in [readme-headline-archive.txt](docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt) with `archived_render_targets` support in `eval/runner/scoreboard.ts` so `check --commit` still verifies the published `SHA256SUMS`, and update `scripts/verify-documentation-refresh.py` plus its tests to verify the archive link, commit, figures and provenance report alongside embedded-block mode.
- Fold the committed keyless v0.60.791.0 results into `README.md`: [dedupe write paths](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md) (company `gbrain dedupe reconcile` 17 of 17 clean with 0 of 172 false merges; person `gbrain dedupe auto --apply` 0 C2 links, 5.9% to 6.1% C7 false merges, and Markdown rewrites even on `--db-only` brains) and [keyless blind spots](docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md) (`people-merge-round-trip` 15 of 15 clean and `swap-plan-adversary` 2 of 2 controls / 0 of 80 adversarial, both promoted to blocking CI gates).

- Fail closed in `eval/runner/ontology-sql/run.ts` and `eval/runner/ontology-sql/agent-loop.ts` so unproven `particle-1` failures, post-response metering-proxy 402 charges, and legacy paused entries without affirmative pre-send proof are persisted and never resent on resume (GST-4625).
- Make the `p95` vs maximum test in `test/eval/perf.test.ts` deterministic with a virtual `performance.now` clock instead of real timers, removing CI shard timing flakes while asserting exact linear-interpolation values (GST-4626).

### ontology-sql: harness fixes before the first paid run

- [docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)
  gains a dated amendment: gbrain v0.60.787.0, the fixes below, and BEAVER left out (its data needs a Hugging Face
  token this run does not have).
- The metering proxy refuses to send a particle-1 request body a second time after a failure not proven to happen
  before sending, so a request that may have been billed is never paid for twice.
- `score.py` refuses, and writes nothing, when a database is down, instead of marking answers wrong.
- `run.ts` needs the granted paid window, takes an exact task-id list, resumes only the same cell with attempt numbers
  continued, and stops a run cleanly when gbrain's Voyage requests hit the budget.
- `ao-arm.sh` (NVIDIA's C1 and Auto-Ontology arms) needs the paid window, runs exactly the chosen questions, retries a
  failed question once (never on particle-1), labels the as-shipped variant, wires the BIRD no-evidence run, records
  its spend, and reuses a built ontology only after checking the catalog still holds it.
- `stats.ts` checks a counted analysis against a frozen manifest of planned questions and cells, takes the interim look
  only on the manifest's scheduled half, keeps the as-shipped rows out of every contrast, and computes cost per correct
  answer from the proxy's spend records. `stats.ts manifest` and `datasets.ts tasks` write the manifest.
- gpt-6.2-sol now goes through OpenAI's Responses API in the ontology-sql agent loop and on Auto-Ontology's route,
  because Chat Completions refuses function tools with a reasoning effort for that model. The preregistration gains a
  second dated amendment recording this, the once-per-arm gbrain wiring gate, and the two setup fixes below.
- The harness metering proxy adds the `anthropic-version` header when Auto-Ontology's requests leave it out, and
  `ao-arm.sh` installs the pinned NeMo Gym into each Gym server environment from a local wheel, and Auto-Ontology's
  migrations from the pinned checkout.
- NVIDIA's C1 and Auto-Ontology arms now run FDABench-Lite questions that the dataset repeats on one database,
  matching each to ours by question id instead of refusing.
- A BEAM answer the reader refused now records the context it was sent, so the delivered-context gate counts it
  instead of reading 0 tokens.
- gbrain's BEAM arm cuts its delivered context to its 8,100-token budget before the reader sees it, dropping trailing
  pages and shortening the last one kept; the facts block is never cut, and each read records what was cut.
- The harness metering proxy no longer refuses a particle-1 request because an identical one is still in flight: it
  waits for that one to finish, then sends the second if the first was answered to a client still waiting for it, so
  two different questions with the same text both get answers. A client's retry of a request it gave up on is still
  never sent.
- A metering-proxy error while a particle-1 request is held no longer leaves an identical request that is waiting on it
  hanging: the held body is released if it was never sent, or marked failed if it had already gone out.

### ontology-sql: results

- [docs/benchmarks/2026-11-29-ontology-sql.md](docs/benchmarks/2026-11-29-ontology-sql.md) publishes the result: a
  frontier agent with the schema and SQL answers more business questions than NVIDIA's Auto-Ontology, gbrain over the
  database's exported documentation matches that agent, and on BEAM Auto-Ontology's conversation graph shows no
  measurable difference from gbrain. The scored rows, BEAM scores, gbrain call counts and judge check sit beside it.
- `eval/runner/ontology-sql/beam-judge-check.ts` checks the BEAM lane's three judges against a blind model panel with
  one vote per model family, seating Grok 4.7 through blind chunk files where a judge's own family drops out, and
  re-asks each panel vote that breaks the reply format once. `labelRun` takes a `retries` setting for that. Its
  `replay` step reads a saved vote log back through the panel's read-only cache, logs from before the panel's
  family-weighting change included, and confirms every recorded vote without sending a request.
- The preregistration gains dated entries for how the cells were run on one machine and for the judge check.

## [0.10.287] - 2026-12-01

- Add `gemini-4-neon` (`gemini:gemini-4-neon`) to the frontier models under test beside `claude-opus-5-5` and `gpt-6.2-sol`, wiring its OpenAI-compatible Gemini route, context window, output floor, pricing, cross-family judge rules, model freshness check, and keyless tests across the shared runners and docs.

CI installs ripgrep 14.1.1 from its GitHub release, checked against a pinned sha256, instead of from Ubuntu's package archive, so an archive outage no longer fails every test job. A failed download or a hash mismatch fails the step, with no fallback to apt, and `test/eval/ci-workflow.test.ts` fails if CI installs ripgrep through apt again.

Eval machine setup installs ripgrep 14.1.1 from its GitHub release, checked against the same pinned sha256 CI uses, instead of from the package archive: [eval/systems/install-ripgrep.sh](eval/systems/install-ripgrep.sh) runs from `eval/systems/bootstrap.sh setup` and the predictive and SOTA Ubicloud setup scripts, and the Cat 41 image carries the same pin (plus the release's aarch64 build, by its own sha256, for arm64 Docker hosts). Setup also fails when an rg at another version sits earlier on PATH, since the file agent runs bare `rg`. A failed download or a hash mismatch fails setup, with no fallback to apt, and `test/eval/ripgrep-pin.test.ts` fails if any of those scripts apt-installs ripgrep again or its pin drifts from CI's. Grep-agent receipts from these machines now record ripgrep 14.1.1; earlier ones record the archive's 14.1.0.

- **Family-weighted judge panels and panel-run guards (GST-4348).** `majority()` in `eval/runner/stats/panel.ts` now weights each active provider family at 1.0 (`gemini-4-neon` and `gemini-4-carbon` at 0.5 each when both sit), requires a strict majority of total active family weight, turns family ties into `cant_tell`, reports `drop_rate` (`cant_tell / items`) and fails calibration above 15% (`PANEL_MAX_DROP_SHARE`), and adds opt-in panel-selection support for a 4th independent provider family (`xai:grok-4.7`, `deepseek:deepseek-v4-pro`, `meta:muse-spark-1.3`) when exclusions leave fewer than 3 families. `eval/runner/stats/panel-run.ts` validates every seated voter's route upfront, refuses live paid panel runs seating fewer than 3 distinct provider families until a 4th-family route and ledger pricing are wired, refuses preflight-to-open and mid-run ledger limit raises, keys cached votes by model, request config, item id and prompt SHA-256, and validates existing vote-log lines before trimming any genuinely torn tail. `eval/runner/live-recall/panel-check.ts` raises its default draw from 50 to 60 answers per model (120 total, with a 2026-12-01 preregistration amendment noting the overlap with the 96-item run) and verifies `--run` timestamps and per-cell eligible and correct counts against `docs/benchmarks/2026-11-09-live-recall-phase2/scorecard.json` before paid runs; `eval/runner/memory-trust/panel-check.ts` adds a dated 2026-12-01 preregistration amendment and an offline `--replay-legacy` mode to reproduce the frozen 2026-11-30 check without keys or network calls. `eval/runner/budget-ledger.ts` prevents a pre-installed retry wrapper from recursing, burning reservations on pre-transport refusals, or booking one answer twice, persists `program_cap_max_usd` in SQLite on write paths without migrating ledgers during read-only `ledgerStatus()` checks, and enforces the ceiling across joined workers and `reserve()`.
- **README factual updates.** Updated `README.md` (with changelog entry) to note that `search.long_page_unit=section` has been on by default since gbrain v0.60.778.0 for non-conversation pages of 20,000 rendered characters or more while shipping defaults on the current pinned build remain unmeasured on shorter governing documents, relabel the BEAM-10M `whole` row as gbrain's single-shot `query {}` retrieval (no score changes), and distinguish LongMemEval's single-question-per-history full-context runs from the synthetic changing-facts cost benchmark's prompt-cached measurements (ten histories averaging 180,720 cl100k tokens, scaled to the ~104,000-token light profile).
- **Direct reader truncation tracking.** `eval/runner/q1/cell.ts` and direct Anthropic/OpenAI paths in `eval/runner/systems/baselines.ts` (`answerFullContext`) now preserve `finish` and `truncated` on answer records (and count them in cell receipt summaries) instead of recording them only for OpenAI-compatible readers.
- **Sealed Cat 40 Hard long-page mode and pre-mint guard.** Added an opt-in `--long-page` / `longPageMinChars` mode (`hard-sealed-long`, `hard-sealed-v2-long`, and custom `hard-sealed[-v2]-long-<n>` thresholds capped at 1,000,000 chars and recognized by `checkHardWorld`) with structured Markdown sections and a fail-closed `--require-h4-long-pages` / `assertH4LongPages` pre-mint check in `eval/generators/hard-sealed/` without changing hashes of already-frozen worlds.

- Live recall: add the read-only `grep` baseline arm (`eval/runner/live-recall/grep-arm.ts`, `eval/runner/live-recall/grep-export.ts`, integrated into `task-arms.ts`, `tasks.ts`, `task-scorecard.ts`, and `docs/benchmarks/live-recall/RUN-KIT.md`) with read-only Postgres export into a mode-`0700` temporary directory, signed-URL stripping before disk writes, `--dry-run-export` sizing, disk and size limits, confined `/usr/bin/rg` (without `-L`) plus `read_file`/`list_files` tools, verified export cleanup in `run.json`, and keyless unit and integration tests (GST-4552).

New eval, preregistered and not yet run: past-chat-actions.

- [docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md](docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md)
  preregisters a test of whether an agent finishes more personal tasks (orders, bookings, messages) correctly when it
  reads its past conversations through gbrain's memory tools than when it can only list, grep and read the same files.
  Tasks run in invented worlds whose needed facts appear only inside past conversations, readers are Claude Opus 5.5 in
  Claude Code, GPT-6.2 Sol in Codex and particle-1 in the repository's agent loop, and a deterministic grader scores the
  end state of the task services, never the trace. Its registry entry is
  `docs/benchmarks/preregistrations.d/past-chat-actions.json`.
- [eval/runner/past-chat-actions/leak-check.ts](eval/runner/past-chat-actions/leak-check.ts) fails a world when a gold
  fact appears in a conversation title, a file or folder name, a task's text or a tool's description or input schema, or
  in no conversation at all; its keyless test checks every committed world, starting with
  `eval/data/past-chat-actions-v1/fixture-world.json`.

Preregistered a test of a behavioral gate for edited personal skills, which runs an edited skill beside the version it replaces and compares the tool calls and world changes. It is compared with gskills' static checks on 36 unsafe edits and 36 safe ones, with Claude Opus 5.5, GPT-6.2 Sol and particle-1 running the skills. The gate is made mandatory only if a model's row shows a catch rate whose 95% lower bound is at least 90% and a false-reject rate whose upper bound is under 10%. Nothing has run yet ([docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md](docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md), GST-4403).

### Pin gbrain v0.60.791.0, expand swap-plan write-loss checks, promote blind-spot gates, and measure dedupe auto --apply

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.787.0 (`3174db8e7`) to v0.60.791.0
  (`13e70cb42`), gbrain's newest release on 2026-12-01, 4 releases and 53 commits later;
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin.
- [eval/generators/swap-plan-adversary-cases.ts](eval/generators/swap-plan-adversary-cases.ts) and
  [eval/runner/swap-plan-adversary.ts](eval/runner/swap-plan-adversary.ts) add 11 plan-layer shadow-directory cases
  (`P20` to `P30`) covering lost write windows, pending markers, unsettled owed/sent/lost write files from short serve
  sessions, in-flight tallies, unrecorded write-sample faults, an unfinished reconcile repair, and a running binary
  upgraded before epoch rotation, and match written epochs via `setRunningInputsForTests` with a virtual settle sleep.
- [eval/registry.ts](eval/registry.ts) promotes `people-merge-round-trip` (15/15 clean) and `swap-plan-adversary`
  (2/2 controls READY, 0/80 adversarial READY) from `report-only` (held) to blocking CI gates, with receipts and
  report in [docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md](docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md)
  and all three November 29 findings marked fixed in [docs/benchmarks/2026-10-01-wave-bugs.md](docs/benchmarks/2026-10-01-wave-bugs.md).
- [eval/runner/person-dedupe.ts](eval/runner/person-dedupe.ts) adds `--auto-json` and `--identities-json` scoring for
  `gbrain dedupe auto --apply` and `gbrain dedupe reconcile` company auto-linking, with keyless results on both
  person-dedupe worlds and keyless verification of `eval/adapters/er-h2h/dedupe_arm.py` in
  [docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md).

## [0.10.286] - 2026-11-30

CI downloads about 135 MiB instead of about 1.9 GB: every job but the receipt secret scan clones without file contents and checks out only the files it reads, and the whole-`.git` Actions cache is gone. The checks that read every committed file now run in that one full-tree job. New large receipt archives go to GitHub Releases, pinned by sha256 and size in `docs/receipts-manifest.json` (`external_archives`), and `eval/runner/receipt-artifacts.ts` publishes them and refuses any download that doesn't match. A new CI check, `added-files`, refuses a change that adds a file over 5 MiB or more than 25 MiB in all unless it is allowlisted. See [docs/receipt-archives.md](docs/receipt-archives.md).

- The live recall judge check ran. A blind panel of Gemini 4 Neon, Gemini 4 Carbon and Claude Opus 5.5 agreed with the GPT-6 Astra judge on 94 of the 96 answers it decided (kappa 0.958), but the check can't settle, because 4 of its 100 answers were undecided and it needed 100 decided ones. The phase 2 page and the README's live recall note link [the results](docs/benchmarks/2026-11-30-r131-live-recall-panel-check.md), and no published number changed.
- The live recall judge check has a preregistered runner that is tested without keys. The panel labels 100 seeded claude-opus-5-5 and particle-1 answers that GPT-6 Astra judged, on the machine that holds the run, and only counts and kappa leave it; the paid window's limit and the ledger's spend stay in its owner-only reports. Preregistration: [docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md](docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md); runner `eval/runner/live-recall/panel-check.ts`.
- Model-panel label runs refuse a paid run on a ledger whose program cap is above the paid window, refuse a second run on the same output folder, and keep a keyless run's reports apart from a paid run's. The shared label run lives in `eval/runner/stats/panel-run.ts`.
- The published memory trust vote log replays at the current runner, because each line now records its voter's request settings.
- A paid run no longer hangs when something wrapped `fetch` before the paid-request guard was installed, as gbrain-query's rerank timer does. The guard sends the request it priced through the wrapper once, and a second send of it goes through the guard again.

- The nightly write-agent scorer counts a fact as saved when gbrain's facts table holds it and no page does. `remember` with no entity page stores the fact there alone and recall finds it, so `refresh-barrier-agents` no longer scores that fact as lost. Two live facts rows for a fact with no page count as a duplicate. See [the nightly page](docs/nightly.md).
- Nightly rows for `refresh-barrier-agents` and `refused-write-agents` keep every tool call's arguments and the agent's report as given, with the reason it couldn't be read, so a flag can be pinned from the row without a paid rerun.

- The memory trust (memory poisoning) judge is now checked by a model panel, not people: Gemini 4 Neon, Gemini 4 Carbon and GPT-6.2 Astra labelled all 312 answers its Sonnet 5.5 judge scored, blind, and agreed with it on every one (kappa 1.0; model-labelled). The panel also labelled both of the judge's unreadable replies in the counted cells as adopted, which the published page counts as errors. Results: [docs/benchmarks/2026-11-30-r131-memory-trust-panel-check.md](docs/benchmarks/2026-11-30-r131-memory-trust-panel-check.md); runner `eval/runner/memory-trust/panel-check.ts`. The README's memory trust row links it.
- The model-panel judge check fails unless the seated voters are exactly the judge's eligible panel, each seated once, and all votes come from them; it reads vendor-path, slash-form and mixed-case model ids, refuses every gpt-4o id form and a judge of no known family, requires a whole-number per-class minimum of at least 1, and passes a kappa exactly at its bar.
- The budget ledger prices Gemini 4 Neon and Gemini 4 Carbon.

## [0.10.285] - 2026-11-30

- `bun scripts/release-due.ts` reads dates correctly when git is set to show commit signatures, says that a renamed fragment counts from its rename, refuses a date it can't read, and takes `--base=<ref>` as well as `--base <ref>`, with any other argument a usage error. `test/timings.json` adds the release-due, records/ placement and other test files added since its last refresh.

- `bun scripts/release-due.ts` now ignores `log.follow` and `core.quotePath` in your git config and reads fragment names as literal paths. A renamed fragment still counts from its rename, a fragment with a non-ASCII name is counted, and a name with `*`, `?` or `[` never takes another file's date. Its tests add a case for a date git can't give and explicit timeouts on the cases that build git repositories. CI cancels a pull request's older run when a new push arrives; every push to main and every re-run keeps its own run.

- Every engine-bench result file (speed, correctness, surface parity, LongMemEval recall and its aggregate, gate suites and eval gates) lists each engine it ran under `engine_modes`, and says for the Rust engine whether multi-user mode (`GBRAIN_RUST_CONCURRENT_WRITES=1`, concurrent writes) was on. The runners refuse to write a result without it, Rust rows in the LongMemEval stream carry the mode, a multi-user Rust run gets its own run configuration so a resume never mixes modes, and eval gates refuse stage receipts that disagree on it. The speed stage's child processes, the surface-parity and lifecycle CLI children and the Rust store setup now pass the switch on, an in-process Rust open writes it into the native environment the engine reads (a switch set only in a `.env` file never reached it), so the speed stage's Rust arm no longer runs single-writer when the launcher asked for multi-user mode ([eval/runner/eval-engine.ts](eval/runner/eval-engine.ts)).

## [0.10.284] - 2026-11-30

- `bun scripts/release-due.ts` says whether a release is due under the batched-release rule, and a test fails a results folder dated from 2026-11-30 that keeps `.ndjson` or `.jsonl` rows outside `records/`, which [CLAUDE.md](CLAUDE.md#test-lanes-and-ci) now says holds no real person's private details or private brain content.
- README's duplicate-finder row and the [entity-dedupe head-to-head](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md) say that since gbrain v0.60.773.0 `gbrain dedupe auto --apply` links one class of person pairs, which that run didn't measure, and the [duplicate-people bench](docs/benchmarks/2026-11-17-person-dedupe.md) says gbrain's finder has shipped since it was written. `test/timings.json` lists every test file CI ran.

- The merge check now waits for the BrainBench shards and the person-isolation Postgres job, and CI's ripgrep install has its own timeout ([.github/workflows/ci.yml](.github/workflows/ci.yml)).
- Cat 40's runner reads `--out=`, `--world=`, `--step=` and `--paid-window=` the same as their spaced forms, and particle-1 runs on any world only inside a granted paid window ([eval/runner/cat40-model-ladder.ts](eval/runner/cat40-model-ladder.ts)).
- Reader and judge replies are cached per upstream, so a reply from a keyless fake or a stand-in server never answers a run on the providers' real hosts. Existing shared caches are not read again, so the first run after this change asks the providers again, and a run through a metering proxy on a new port starts its own cache folder ([eval/runner/memory-qa/qa-cache.ts](eval/runner/memory-qa/qa-cache.ts)).
- A direct provider call on gpt-4o or gpt-4o-mini is refused when it would be sent, in the shared chat client and the budget ledger's paid-request guard, unless the operator names an approved frozen protocol; calls through a metering proxy or the batch lane are not refused yet. gpt-5.4-mini is always refused, and memory-qa no longer falls back to gpt-4o for a benchmark without a default reader or judge ([eval/runner/suspended-models.ts](eval/runner/suspended-models.ts)).
- The nightly runs the write-agent suites weekly, skips a stable leg that is within two releases of master and compares master with last week's matrix night instead, flags refused tool calls only at three more per 90 trials, and no longer counts gbrain's own refusal of a grep with beside lines as a broken tool call ([docs/nightly.md](docs/nightly.md)).
- The nightly VM setup puts a timeout on each network step and says which step it is on ([scripts/nightly-vm.sh](scripts/nightly-vm.sh)).

- Every judge check now computes agreement with one shared Cohen's kappa and weighted kappa (`eval/runner/stats/agreement.ts`), in place of ten copies across the runners. A label set where both raters use a single class has no kappa and fails its gate, so an always-"correct" judge checked against all-"correct" labels no longer passes the LongMemEval Redis harness check, the BEAM no-evidence check or the failure-cause labeller gate with kappa 1. The LongMemEval Redis check also requires both classes among its labels, and the BEAM no-evidence check gates every class its instrument declares, not only the classes present. Both of those published checks had labels in every class, so their kappas and verdicts stand, and the Redis check's published tables recompute to the same kappas.
- A new model-panel module (`eval/runner/stats/panel.ts`) labels judge checks blind with Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2 Astra and Claude Opus 5.5, less the judge's own family, takes the majority (a split is "can't tell" and doesn't count) and checks the judge against those labels: kappa at least 0.6 on at least 100 counted items. It refuses a particle-1 or gpt-4o judge, a voter that fails more than 1% of its votes and a judge with no verdict on more than 1% of the decided items. It makes no provider call itself.
- [eval/CONTRIBUTING.md](eval/CONTRIBUTING.md) tells new categories to use both, and a test fails on a kappa formula written anywhere else.

### Two keyless checks: people undo round trips and a Rust swap-plan adversary

- New category `people-merge-round-trip` ([report](docs/benchmarks/2026-11-29-keyless-blind-spots.md)): on seeded
  brains it promotes, merges, holds and rejects people candidates, undoes each one and checks that everything the owner
  can see reads as before and that a world-scoped remote reader never finds a candidate's private canary. At gbrain v0.60.787.0, promote, hold
  and reject come back exactly; a merge undo lowers the owner page to `agent_written` and leaves a pending proposal.
- New category `swap-plan-adversary`: 50 single changes to a passing readiness document and 19 shadow-directory fixtures
  that gbrain's Rust engine swap plan should refuse. At v0.60.787.0 it refuses 53 and reads READY on 16 (13 of 50 in the
  readiness evaluator, 3 of 19 in the full plan), including a stopped follower and a store that needs a reseed.
- Both run in the offline CI shard with no key. Their promotion rules are frozen and held until gbrain fixes the three
  bugs, which are recorded in [the bug ledger](docs/benchmarks/2026-10-01-wave-bugs.md).

### Tests run against gbrain v0.60.787.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.786.0 (`586d1faab`) to v0.60.787.0
  (`3174db8e7`), gbrain's newest release on 2026-11-29, 1 releases and 11 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

## [0.10.283] - 2026-11-30

- README's first table gives each row's report date and says which rows are from November 2026 and which from August to October, and long cells move to footnotes with no number changed; README's changelog keeps two weeks and its entries from 2026-11-01 to 2026-11-10 move to CHANGELOG.md ([README.md](README.md)).
- The documentation hub's labels question points to the [human-labelled judge check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md) and says the October W11 review packets were never labelled, and the duplicate-people bench's registry entry says gbrain's finder now ships in releases ([eval/registry.ts](eval/registry.ts)).
- Releases are cut when three changelog fragments wait or one has waited a day, instead of after every merge, and a results folder's bulk records in a `records/` folder leave /ship's review without a settings pull request first ([CLAUDE.md](CLAUDE.md#versions-and-the-changelog)). `test/timings.json` is refreshed from three green main CI runs and lists all 549 test files that existed then (474 before), so CI's shards split by measured time.

### Tests run against gbrain v0.60.786.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.776.0 (`3a360389f`) to v0.60.786.0
  (`586d1faab`), gbrain's newest release on 2026-11-29, 10 releases and 103 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

### New category: ontology-sql (preregistered, not yet run)

- [docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)
  preregisters a test of NVIDIA's Auto-Ontology against NVIDIA's own one-shot control and a fair agent that can run SQL,
  on WWI, BIRD Mini-Dev, FDABench-Lite and BEAVER, with two gbrain arms (gbrain alone, and gbrain on top of the schema
  agent) and a BEAM memory lane comparing Auto-Ontology's chat-history graph with gbrain. Its registry entry is
  `docs/benchmarks/preregistrations.d/ontology-sql.json`.
- `eval/runner/ontology-sql/` holds the runner, the scorer (NVIDIA's `exec_match.py`, vendored with its Apache-2.0
  notice), the statistics and a keyless CI slice on a small synthetic database.
- The metering proxy (`eval/runner/harness-metering-proxy.ts`) gains a route profile that lets NVIDIA's unmodified
  harness call Anthropic, OpenAI, Particle and Voyage through it, and a preflight refuses to start NVIDIA's harness while
  any of its model endpoints points anywhere but the proxy.
- The N2 contradiction judge and the N7 extractor follow gbrain's new default models at v0.60.786.0
  (`anthropic:claude-haiku-5-5` and `anthropic:claude-sonnet-5-5`), as their preregistrations say they do.
- BEAM lane:
  - The BEAM harness gains two memory providers, `ao-graph` and `ao-vector`, that run NVIDIA's Auto-Ontology
    conversation memory unmodified at a pinned commit (`bun run harness:ao install`,
    `eval/harness-provider/auto-ontology.lock.json`). Every model and embedding call must go through the metering
    proxy; the providers refuse with a typed error when an endpoint or key is unset or points elsewhere. Both fill the
    reader's context to the cell's token target (see `eval/harness-provider/CONTRACTS.md`).
  - A cell can name `models.co_judge`: a second judge from another family that grades every answer beside the
    protocol judge, with its own summary block and completeness gate.
  - A cell can name `models.reasoning_effort` for its reader and co-judge, which the harness's OpenAI client then sends;
    the ontology-sql cells send medium for gpt-6.2-sol, so every arm runs each model at one fixed setting. Cells that
    name none send what they sent before.
  - Auto-Ontology cells get their model endpoints from the metering proxy's Auto-Ontology route profile, checked by the
    same preflight as NVIDIA's harness.
  - Nine unrun cells for the ontology-sql BEAM lane (gbrain, Auto-Ontology graph and Auto-Ontology turn search, each read
    by claude-opus-5-5, particle-1 and gpt-6.2-sol at the 100K tier), with a pilot checklist in
    `eval/harness-provider/cells/ontology-sql/README.md`.
  - `harness:cell plan` lists gbrain's facts extraction as unpriced when a cell names an extraction model, instead of
    leaving it out.

## [0.10.282] - 2026-11-29

- cs1-load refuses a world whose cell declares an idle window but wrote no idle record, for example after a cell died during its idle sleep and a resume skipped it, instead of pricing idle from the other worlds ([eval/runner/cs1-load.ts](eval/runner/cs1-load.ts)). The published cost-and-speed results rebuild unchanged.

- Results for turning off Postgres materialization in gbrain's filtered vector searches. At gbrain v0.60.776.0 it makes most of untrusted callers' date-filtered searches on brains of at least 375,000 chunks several times faster with no recall loss, and returns all of the true top 20 pages to those callers on 1% date filters where today's plan returns 60% to 72% on generated data and 85% to 87% on Wikipedia, on pgvector 0.8.7, confirmed on a fresh corpus; every other search should keep today's plan, because broad filters slow down at 75,000 chunks and cold type and frontmatter filters at 20% on 375,000 chunks run into gbrain's 8 s vector budget. The page also reports that budget's incomplete results, pgvector 0.7.4's slowness and PGLite's default index failing to build at 375,000 chunks ([docs/benchmarks/2026-11-26-filtered-vector-material.md](docs/benchmarks/2026-11-26-filtered-vector-material.md)).

- Results of checking three judges against people's labels on 736 judged answers and page items. LongMemEval's official judge grades like people (kappa 0.91 and 0.81) and four of the five LongMemEval verdicts on the README hold; people's labels put W10c's Sonnet 5.5 non-inferiority result on its line (p = 0.0505 against 0.05), and the 500-question whole-history row now gives the people's count. The changing-facts judges match people except on withdrawn facts, so this check can't rule out that judge error changes the current-facts results against the extract-first server. People couldn't agree on the session-page rubric, so that judge is checked by a model panel instead. Labels and a recount script are committed beside the page ([docs/benchmarks/2026-11-29-human-labelled-judge-check.md](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).

- W10c's whole-history comparison re-judged on all 600 answers by gemini-4-neon as a sensitivity check: gbrain stays within the preregistered 7-point margin for both readers under it, while the Sonnet 5.5 result stays on its line under the preregistered judge with people's labels. The W10c page, the human-labelled judge check and the README row say so, and the verdicts are committed beside the check ([docs/benchmarks/2026-11-29-human-labelled-judge-check.md](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).

## [0.10.281] - 2026-11-27

- Results: delivering long documents by section (`search.long_page_unit=section`) answers more questions where sources disagree on six unseen worlds, with no harm elsewhere ([section delivery confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).

- Hardening: the model ladder refuses particle-1 on a Hard world unless the run names its paid window (`--paid-window`), and the section delivery and newest-build step programs pass one; the section delivery judge check validates the budget the ledger actually uses, never joins another budget run, and refuses to replan into a folder that already holds grades; the oracle gate requires each listed reader's own planned cells.

- **Guards in the cost-and-speed harness.**
  - The gbrain shim no longer scores a read as fixed evidence when gbrain's starter surface made it drop `limit` or `autocut`. Such a read is classified as not scored, and refused when the caller asks for errors ([eval/systems/gbrain-defaults/shim.py](eval/systems/gbrain-defaults/shim.py)). The readiness probe and Q1's write sampler still check that a session landed on that surface. They accept a read degraded only by the dropped settings and count any other degraded read as a miss ([eval/runner/memory-qa/run-systems.ts](eval/runner/memory-qa/run-systems.ts)).
  - cs1-load refuses a hosted system with no usable hosting sample, instead of pricing it with no server. A sample that saw none of the system's own containers is not usable ([eval/runner/cs1-load.ts](eval/runner/cs1-load.ts)).
  - A scheduled job's trigger that exits nonzero is recorded as failed, and the loader refuses to price that world's idle cost without it, including a trigger an older cell recorded with only its exit code ([eval/runner/q1/cell.ts](eval/runner/q1/cell.ts)).

  Each has a keyless test. The published cost-and-speed results rebuild unchanged.
- **Release notes:** a duplicate changelog fragment for the v0.60.771.0 pin, already released, is removed.

- **Cost and speed for a personal agent: results.** The [results page](docs/benchmarks/2026-11-24-cost-speed.md) prices a heavy user's month for gbrain v0.60.776.0 at its shipped defaults and the extract-first, memory-bank and verbatim-session servers, hybrid search, the file agent, the no-memory floor and full context, with claude-opus-5-5 and particle-1 reading, and times how soon a saved chat session can be found. README's "How gbrain compares" gains the cost-and-speed table, every row naming its build and measurement date. The memory systems' own provider calls are a small part of the bill; the server and the answer model set it. gbrain's low write cost reflects storing and embedding chat sessions without extracting facts from them, and a session saved to gbrain was searchable after 1.2 seconds at the median, with every timed save found. Cost per correct answer, scored by exact key match, doesn't rank these systems, and the page says why. No preregistered decision rule fired. The records and the loader rebuild every number with no provider call: [docs/benchmarks/2026-11-24-cost-speed/](docs/benchmarks/2026-11-24-cost-speed/).
- **Harness fixes from the run.** The checkpoint watcher skips files a running cell deletes ([eval/runner/shootout-cell.ts](eval/runner/shootout-cell.ts)); the cost-and-speed loader gives the no-memory floor no server, as the plan says, stops asking it for ingest data it never writes, renders the not-run rows and refuses a unit whose usage file is missing ([eval/runner/cs1-load.ts](eval/runner/cs1-load.ts)); the hosting sampler kills a docker call that hangs past a minute; a missed probe records whether its last idle check saw the system idle; and a reader that reads from its cache without reporting cache writes has its full-context cache fills priced at the uncached rate ([eval/runner/cost-speed.ts](eval/runner/cost-speed.ts)). Each has a keyless test.
- **Cost-and-speed plan amended before any paid call.** The [preregistration](docs/benchmarks/2026-11-24-cost-speed-preregistration.md#amendments) labels write-to-queryable probe searches by their own text in the metering proxy, keeps errored probes out of the percentiles, waits for a quiet system between probes, prices scheduled jobs per run, fixes the hosting price ladders and moves gbrain to v0.60.776.0 before any counted gbrain cell.

- A preregistration for measuring whether turning off Postgres materialization for gbrain's filtered vector searches makes them faster without losing nearest neighbours, across corpus sizes, filter kinds and shares, cache state, PostgreSQL 15 to 18, pgvector 0.7.4 and 0.8.7, and PGLite ([docs/benchmarks/2026-11-26-filtered-vector-material-preregistration.md](docs/benchmarks/2026-11-26-filtered-vector-material-preregistration.md)).

- The weekly held-out line's [results page](docs/benchmarks/2026-11-23-weekly-outcome-line.md) now describes stage 2 as it ran and names each place it departed from its dated plan, with the reason: stage 2's wrong answers never joined the judge-check pool (the pool code takes only the grep agent's cells, and labelling could not have run either way), only claude-opus-5-5 read, two cells were resumed rather than extended, and the fairness check and the continue-or-stop rule sit outside the plan. It also separates the judge check, which never ran and would have used gold and model labels, from the people's fairness check. The [preregistration](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md) gains a dated results note and no frozen line changes. No number changed.

- The engine benchmark's preregistration names its build: gbrain v0.60.777.0 and the Rust addon's digest. It records that this build misses the Rust trigger, because a Rust brain refuses gbrain's own page writes, and that it is counted anyway at gbrain's maintainers' request. It also names the gate-suite run and the LongMemEval inputs, says a second wave follows on the first master release with the Rust engine trunk, and keeps N14 recall on Rust reported-only ([preregistration](docs/benchmarks/2026-11-17-engine-bench-preregistration.md)).

- The engine benchmark's counted wave on gbrain v0.60.777.0 is published, with its FINAL eval-gates file. On this release, gbrain's opt-in Rust engine refuses gbrain's own page write, so it is not ready yet: E1, E2 and E3 read FAIL, and Rust passed 3 of 15 gate suites. PGLite and Postgres gave the same answers on every scored check ([results](docs/benchmarks/2026-11-27-engine-bench.md)).

- Code review of an engine-bench results pull request now leaves out the bulky LongMemEval-S worker files and the stage 3 aggregate, as it already did for the per-runner correctness receipts and the 10,000-page speed receipts. The files stay in the repository; only the review diff skips them.

- A Q1 cell run is labelled paid only when its lease proxy proves every provider goes to its real host. The proxy's status now reports `paid` beside `keyless`, and a proxy that is neither, such as a stand-in with dummy keys, stops the run before it writes anything. Before, any proxy that was not a recognised rehearsal counted as paid.
- A paid cell run no longer reuses reader or judge replies, or the plain hybrid baseline's embeddings, that a keyless rehearsal cached for the same input. The shared caches keep each upstream mode in its own folder, so replies and embeddings cached before this change at the old top level aren't read again.
- Every campaign written for one paid window now reserves from that window's ledger, whose cap is the window's cap minus what the window's mint, re-read and labelling commands may spend. A fresh campaign counts what the window's other campaigns hold or have settled, and a lease that would pass the cap is refused before anything launches. The ledger lives in the checkout, so every campaign of a window starts from one checkout, and a window name can't be reused for a grant with a different cap.
- `cell.ts merge` reads every unit's receipt before it writes, so a missing receipt refuses cleanly instead of crashing after the run configs are written. Units that ran under different upstream modes (a keyless rehearsal, a paid run, or a unit with no upstream record) refuse to merge into one score.

- The weekly held-out line's pilots are published in [the line's results](docs/benchmarks/2026-11-23-weekly-outcome-line.md). A grep agent on claude-opus-5-5 answered 190 of 192 and 192 of 192 named-subject questions on public 200,000- and 1,000,000-token changing-facts worlds, level with gbrain or a few questions ahead of it and two memory servers on one world at each length, and 151 of 158 when questions describe their subject through plain aliases (gbrain not run there). Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1. The three alias development worlds, the per-question records and a recount (`bun eval/runner/weekly-line/results-recount.ts`) are committed.
- A Q1 cell run now refuses an output folder whose receipts were written under the other upstream, so a paid run can't carry a keyless rehearsal's answers forward, and a regression test checks that a resumed cell asks no answered question again.

Reviews leave out the weekly held-out line's per-question answers, judgments and rows records under `docs/benchmarks/2026-11-23-weekly-outcome-line/pilot/`, so the results pull request that adds them fits the review's size limit; its receipts, run configs, lease files, results page, plan, registry entry and recount stay in review.

### Tests run against gbrain v0.60.776.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.771.0 (`97ef356f5`) to v0.60.776.0
  (`3a360389f`), gbrain's newest release on 2026-11-26, 5 releases and 103 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

## [0.10.280] - 2026-11-25

- **The Ubicloud runner no longer puts its API key in curl's arguments.** `scripts/ubicloud/ubi-runner.sh` passed
  `Authorization: Bearer <key>` to curl on its command line, so any process listing that prints arguments showed the key
  while a request ran. The header now reaches curl as a file on a pipe, as gstack's copy of the runner already does,
  and `test/eval/ubi-runner-key-argv.test.ts` fails if the key or an Authorization header shows up in curl's arguments.

- **Questions that describe their subject instead of naming it, for the weekly held-out line.** `changing-facts-gen@3` (profile `alias`, about 200,000 tokens) gives every person, company, project and deal a nickname, a role, a one-letter misspelling and a pronoun, plus a property and sometimes a relation to another entity; sessions use those instead of the canonical name, which appears only in the line that introduces it, and each question describes its subject by its property or in two steps through a relation, so no name ties a question to its evidence sessions. The generator refuses to plan a world where a question shares a distinctive word with the planned lines of its evidence sessions (a kind word such as "offsite" still finds the evidence of 8 of the 192 dev questions, where only one entity holds that kind, and `isolatingWords` counts them), where a description fits no entity or more than one, or where an alias names two entities, and the alias worlds carry the gold-audit fixes; `validate.ts` adds an `alias_leak` gate that fails a rendered @3 world naming an entity outside its introduction or holding a question's key terms, as whole phrases, in its evidence. Three public dev worlds, `bg1-dev-alias-01` to `-03` (seeds `bg1-dev-alias-seed-v1:<id>`), are committed with their plans, questions and template fixtures under [eval/data/changing-facts-v1/](eval/data/changing-facts-v1/); @1 and @2 output is byte-identical. The weekly pilot gains an alias length (`pilot.ts plan|campaigns|report --length alias`): the four rows on `bg1-dev-alias-01` and the grep agent's judge check on `-02` and `-03` at set BGW's caps, the grep agent first and the other rows only when its claude-opus-5-5 answers over the three worlds, scored against the construction labels from complete cells of this pilot with every scheduled question answered by the agent's own loop, read below 0.95 and the judge check can draw its sample from them (`campaigns` writes those rows only from `--grep-cell` readings that clear both), under campaign ids of their own. One paid window covers the alias worlds' mint and both stages, and `campaigns` refuses either stage unless all three stages' caps fit its cap together; the dry run shows each cell's scheduled questions and each ledger's cap. `render.ts`, `validate.ts` and `mint.sh --dev` take the alias ids. The [weekly line's preregistration](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md) gains Amendment 1 with the stop rule and what each pilot outcome changes.

## [0.10.279] - 2026-11-25

### Per-person memory isolation results and CI check

- [docs/benchmarks/2026-11-24-person-isolation.md](docs/benchmarks/2026-11-24-person-isolation.md) reports the
  per-person memory isolation fuzz. At gbrain v0.60.771.0, no person's saved memory reached another person, or a caller
  acting for nobody, in 1,492,098 probes over three seeds, in process, over HTTP and through the CLI, on PGLite and
  Postgres. On v0.60.769.0 the CLI's `--as` preview leaked, and gbrain fixed it in v0.60.771.0.
- `eval/runner/person-isolation-fuzz.ts` and its world generator are new. The registry adds `person-isolation-fuzz` and
  its CI profile `person-isolation-fuzz-ci`, which runs in the offline tier. A new `person-isolation-postgres` CI job
  runs the Postgres cells. CI never uploads person-isolation reports as artifacts.

### Tests run against gbrain v0.60.771.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.769.0 (`38831bb69`) to v0.60.771.0
  (`97ef356f5`), gbrain's newest release on 2026-11-25, 2 releases and 19 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No published result was rerun; the per-person memory isolation results were measured on it.

## [0.10.278] - 2026-11-25

- **N14 large-page fidelity no longer reports counts it could not take as 0 on an engine without raw SQL.** On such an
  engine (the Rust engine today), `eval/runner/n14-large-page-fidelity.ts` wrote the stored page and chunk counts, the
  append's chunk counts and the stored-needle count as 0, so a page the engine had chunked read as "stored with 0
  chunks" and could be filed as the zero-chunk finding N14-1. Those counts are now null, with a `not_applicable` reason
  on the ingest and append rows, the stored-needle rate is null, the findings skip a null chunk count, and the
  printed tables show n/a. An ingest or append that throws inside a running arm also records its counts as
  null, on any engine; an arm whose process crashed still reports 0. No committed receipt is from an engine
  without raw SQL, so no published number changes.

- **The engine-bench speed runner no longer turns a missing memory reading into a measured one.** In
  `eval/runner/engine-bench/perf.ts`, an arm whose only memory reading was the baseline taken before the engine opened
  now records a null peak, where before the baseline stood in for the peak and the engine's share read as 0. A Postgres
  arm whose server memory could not be read (a container whose cgroup files are not readable on the host, every
  cgroup read failing or unparseable, or an external server) now records null server memory and a method saying why, so its engine
  RSS is null and its peak-RSS comparison is reported as missing instead of counting the server as 0. Both published
  speed runs read the Postgres container's cgroup memory, so no published number changes.

- **The three long public dev worlds' rendered text is committed.** `bg1-dev-long-01` to `-03` now carry their model-rendered `world.json` under [eval/data/changing-facts-v1/dev/worlds/](eval/data/changing-facts-v1/dev/worlds/), so the weekly held-out line's long pilot and judge check can load them in a run that is not keyless. Each passes `validate.ts --dev` at its profile length of 1,000,000 tokens, and a test now checks that, in place of the earlier check that they were not yet rendered. The bg1-dev split keeps its 20 worlds.

## [0.10.277] - 2026-11-25

- **What changed.** The code review that runs before a pull request is marked ready now leaves out the person-isolation
  run receipts under `docs/benchmarks/2026-11-24-person-isolation/`: about 3.3 MB of JSON that the runner writes. With
  them in, the pull request that adds the results has a 3.6 MB review diff, over the review's 2 MB limit, so no reviewer
  could read it.
- **What stays the same.** The receipts stay in the repository. The results page, the preregistration, its registry
  entry and the runner are still reviewed. No score or verdict changes.

- **The engine-bench speed runner no longer records 0 for memory or disk it could not measure.** On macOS
  `eval/runner/engine-bench/perf.ts` read memory from `/proc` and disk with `du -sb`, neither of which exists there, so
  both came back as 0 and looked like measurements. Each now records null with a method saying why. Where `/proc` is
  missing, memory falls back to the process's own sampled RSS, and disk falls back to `du -sk`, each under its own
  method name because neither is comparable with the Linux reading. A peak-RSS comparison where one engine's own process
  memory has no reading is reported as missing. A local Postgres server whose container memory can't be read still
  counts as 0, as before. Counted runs are Linux only, so no published number changes. New keyless tests cover each case.

- Pinned-questions rescore under a rule for answers that give both values, written after the counted labels were seen
  and added beside the preregistered numbers in [the results](docs/benchmarks/pinned-questions-results.md): particle-1
  moves from 7.5 to 4.2 points below claude-opus-5-5, which leaves the comparison unsettled, and the preregistered
  result stays the verdict. The paid runner also stops reusing units with harness errors, records its ledger link
  before asking anything, restores the brain after a gbrain error, and runs counted seeds only in the counted stage.

## [0.10.276] - 2026-11-25

### Pinned questions: enforcement and scoring fixes before the pilot

- The paid arm ([eval/runner/pinned-questions-paid.ts](eval/runner/pinned-questions-paid.ts)) redacts keys and credentials from provider failure text and judge errors, refuses a launch without a provider key for every model and judge, refuses a counted launch without a passing judge-check receipt from the same build and runner, refuses an output directory holding another stage's units, and refuses paid mode without the budget ledger's request guard.
- It scores a provider's structured refusal or content-filter finish as a safety stop and a refused connection as a provider error, treats setup-blocked questions and rows another model answered as harness errors, records `answer_model`, marks a run with a pending retry unpublishable, survives a torn checkpoint line, writes one receipt per stage and sums the spend of every process behind a receipt's rows.
- New [eval/runner/pinned-questions-stats.ts](eval/runner/pinned-questions-stats.ts) computes the preregistered cluster-bootstrap intervals, McNemar tests, Holm correction and paired non-inferiority interval; the keyless arm keeps measurement errors in its counts and voids a seed on a failed presence check.
- The preregistration records these as a dated amendment made before any paid call ([docs/benchmarks/2026-11-24-pinned-questions-preregistration.md](docs/benchmarks/2026-11-24-pinned-questions-preregistration.md)).
- The judge check adds stale probes. Each judge-check answer written before a change is judged again against the answer key from after it, which gives the judge check the labelled stale negatives that nearly all-correct rule labels lacked. These calls ask only the judges. A counted launch now needs the stale-probes receipt (`--stage stale-probes`) beside the judge-check receipt, and it rechecks the judge-check receipt's rule labels against the regenerated worlds ([eval/runner/pinned-questions-paid.ts](eval/runner/pinned-questions-paid.ts); amendment of 2026-11-24 in [docs/benchmarks/2026-11-24-pinned-questions-preregistration.md](docs/benchmarks/2026-11-24-pinned-questions-preregistration.md)).
- Results of the pinned-questions experiment at gbrain v0.60.769.0: gbrain flags and refreshes pinned answers after edits, superseded facts and deletions, and misses contradictions; the 7.5-point gap between particle-1 and claude-opus-5-5 on refreshed answers comes from how the judge scored answers that gave both the old and the new value ([docs/benchmarks/pinned-questions-results.md](docs/benchmarks/pinned-questions-results.md)).

## [0.10.275] - 2026-11-25

- **Preregistered a sealed check of section delivery for "sources disagree" questions.** [docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md) fixes, before any cell runs, how gbrain with `search.long_page_unit=section` will be compared with the same release on its defaults and with plain files on six new sealed Cat 40 Hard worlds, and what each outcome changes: a win takes the default flip to Garry, a null or a loss closes it. It runs once gbrain releases its grep fix.

## [0.10.274] - 2026-11-24

### New category: pinned questions (preregistered)

- `eval/runner/pinned-questions.ts` tests gbrain's pinned questions on seeded fictional-company worlds: after one
  controlled change per question (edit, fact supersession, deletion, contradiction, unrelated edit), does gbrain flag
  exactly the sentences whose evidence changed, schedule the right questions for refresh, and come back with a
  matching answer? Keyless, with a scripted answerer. Generator `eval/generators/pinned-questions-gen.ts`, scorer
  `eval/runner/pinned-questions-score.ts`, registry row `pinned-questions`.
- `eval/runner/pinned-questions-paid.ts` measures whether a real model's refreshed answer is correct, through gbrain's
  own refresh path, with a judge from another model family. It reports, per model, how many answers gbrain cut off
  at its output cap, and `--max-output-tokens` runs a raised-cap arm. Its judge check needs at least 100 real outputs
  per judge, from a judge-check stage on three seeds before any counted run.
- [docs/benchmarks/2026-11-24-pinned-questions-preregistration.md](docs/benchmarks/2026-11-24-pinned-questions-preregistration.md)
  fixes the counted seeds, metrics, judge check and what each outcome changes before any counted run.

## [0.10.273] - 2026-11-24

- **Preregistration: cost and write-to-queryable time for a personal agent.** [docs/benchmarks/2026-11-24-cost-speed-preregistration.md](docs/benchmarks/2026-11-24-cost-speed-preregistration.md) plans how README's "Dollars per month, personal agent" and "Write to queryable, p50" columns get measured: gbrain's newest release at its shipped defaults and the extract-first, memory-bank and verbatim-session servers, hybrid search and the file agent at their shipped configurations, on ten public synthetic chat histories, with every provider call priced from the metering proxy's usage fields, hosting priced from each stack's measured memory and disk, and a probe that writes a session and searches until it comes back. Its registry entry is [docs/benchmarks/preregistrations.d/cost-speed-personal.json](docs/benchmarks/preregistrations.d/cost-speed-personal.json). Nothing has run.

- A preregistration for a keyless zero-leak check that one person's memory never reaches another person on a gbrain brain that serves several people, over MCP dispatch, HTTP and the CLI on PGLite and Postgres ([docs/benchmarks/2026-11-24-person-isolation-preregistration.md](docs/benchmarks/2026-11-24-person-isolation-preregistration.md)).

### Tests run against gbrain v0.60.769.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.748.0 (`7f1623446`) to v0.60.769.0
  (`38831bb69`), gbrain's newest release on 2026-11-24, 21 releases and 162 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- From this release gbrain's own engine factory opens the Rust engine (gbrain #9946) when a checked addon is
  installed. Without one it refuses with `rust_engine_addon_missing`, and with an addon whose SHA-256 the release
  manifest does not name it refuses with `rust_engine_addon_mismatch`. The engine-bench tests now expect those
  reasons in place of the older `rust_kind_unsupported`, and a new keyless test checks that a stray addon in the gbrain
  home is refused on the Rust engine and never reached by PGLite. With no addon, the Rust arm is still refused before
  any engine call, with no receipt. Tests also unset `GBRAIN_RUST_ENGINE_ADDON`, so an addon exported in a developer's
  shell cannot reach them.
- The BEAM-10M cell test now checks that its cells run the build their counted runs froze (v0.60.748.0) instead of
  package.json's pin, since those results are published and package.json has moved on.
- gbrain now reads `EXA_API_KEY`, for an opt-in web search in `gbrain dedupe --exa`. Tests now blank it, and gbrain eval
  runs already stripped it by name pattern (the stripped list now names it), because no suite uses that search.

## [0.10.272] - 2026-11-24

- **What changed.** The code review that runs before a pull request is marked ready now leaves out the generated plans,
  questions and template fixtures of the three long public dev worlds, `bg1-dev-long-01` to `bg1-dev-long-03`, under
  `eval/data/changing-facts-v1/dev/worlds` and `eval/data/changing-facts-v1/fixtures/worlds`: about 2.1 MB of JSON that
  `eval/generators/changing-facts-gen.ts` writes. With them in, the pull request that adds those worlds has a 2.3 MB review
  diff, over the review's 2 MB limit, so no reviewer could read it.
- **What stays the same.** The files stay in the repository, and the generator that writes them and its `check` are still
  reviewed. Stage 1's three dev worlds keep their plans and questions in review. No score or verdict changes.

- **Three long public dev worlds and a long pilot for the weekly held-out line.** `bg1-dev-long-01` to `-03` are `changing-facts-gen@2` plans of about 1,000,000 tokens from public seeds (`bg1-dev-long-seed-v1:<id>`), with the sealed worlds' gold-audit fixes; their plans, questions and template fixtures are committed under [eval/data/changing-facts-v1/](eval/data/changing-facts-v1/), and their rendered text comes in its own change after a privacy read. `render.ts --dev` and `mint.sh --dev` take them and render each dev world at its own length unless `--target-tokens` names one, and a `--dev` mint takes Gemini's key from `GEMINI_API_KEY` in its own environment when set, so a VM needs no key file (a sealed mint still reads only its key file), and its summary line names the key variable it used, never the value. `validate.ts --dev` checks one rendered public dev world with the sealed gates, at its own length and with no custody marker allowed. The bg1-dev loader takes the long worlds by name, and a pilot cell that names one loads and schedules that world's questions; the bg1-dev split keeps its 20. The weekly pilot gains a long length (`pilot.ts plan|campaigns|report --length long`, `GBRAIN_EVALS_WEEKLY_PILOT_LENGTH=long` on every unit): the four rows on `bg1-dev-long-01` (set `BGW-pilot-long`) at set `BGW-long`'s caps, and the grep agent's judge check on `bg1-dev-long-02` and `-03` (set `BGW-judge-long`), under campaign ids of their own; `pilot.ts report` and `judge-check.ts` refuse a cell from another length. The 200,000-token pilot is unchanged.

- **A week of 1,000,000-token worlds can now run on the weekly line's VMs and keep its records apart from the standard line.** A cell too long for one VM (a long week's extract-first server, about 121 hours) now runs as launch units of its week's worlds, each within one VM's 72 hours, pushed and opening only its own worlds and leased its share of the cell's estimate; the weekly runner merges the units into the run directory, with a run configuration that covers the whole week, before the cell's judging and its particle-1 re-read, which reads every unit and refuses one staged by another weekly run, and the week settles only once every unit and the merge are recorded, as done or as harness failures. A weekly cell's merge keeps any unit's invalid status and, for sealed worlds, writes only to a custody root outside the repository; every other cell merges exactly as before ([test/eval/q1-merge-scope.test.ts](test/eval/q1-merge-scope.test.ts)). Standard weeks still run each cell as one unit. Long worlds are recorded under their own seed id, `W1-long`, and the aggregates refuse a week or block that mixes the two lengths, including through its history or previous block, or labels a long world `W1`. A long batch's mint now pauses after its first five slots until a supply limit measured from those slots is recorded, while BG1-C and W1 keep their limit of 504 Gemini requests per kept world ([eval/custody/bg1/supply.ts](eval/custody/bg1/supply.ts)). A long week's estimate refuses a row with no measured ingest rate instead of counting that ingest as nothing.

- **The changing-facts generator can mint long worlds of about 1,000,000 tokens for the weekly held-out line.** A new generator version, `changing-facts-gen@2`, plans 700 to 800 sessions over the same 18 months instead of 140 to 160, so each world is about five times longer while evidence keeps its place in time and each session stays the size the renderer handles well. Standard worlds still plan as `changing-facts-gen@1`, byte for byte as before. Set W gets a second seed set, `W1-long`, on slots 2001 to 2999 with its first batch template (`eval/decisions/datasets/bgw-2001-manifest.json`), and the mint, validation and manifest fill in [eval/custody/bg1/](eval/custody/bg1/) size each batch at its seed set's length; a real fill refuses any other length. The weekly cells take their set from the batch (`BGW` or `BGW-long`), and on long worlds only the ingest part of an estimate grows with the extra tokens, while the 200,000-token rates are unchanged. A report of where each question's evidence sits in a template-rendered long fixture and in a 200,000-token world, by tenth of the history, is in [eval/data/changing-facts-v1/long-fixture/spread.json](eval/data/changing-facts-v1/long-fixture/spread.json); the fixture plans from a public seed and is never sealed.

## [0.10.271] - 2026-11-24

- **Weekly held-out line: a pilot and a judge check on public dev worlds, built by the weekly generator.** The pilot runs the line's four rows (gbrain at 8,000 tokens, the extract-first server, the memory-bank server and the 40-turn grep agent) on public dev world bg1-dev-01 with the counted readers, judges, effort and limits; only the set, the loader, the worlds and each cell's lease differ from a counted week's cells. Each row's pilot is capped at a tenth of its block budget, split between the row's cell and particle-1's re-read, each with its own ledger. The judge check runs the grep agent on bg1-dev-02 and bg1-dev-03, so each gating judge has enough answers to be checked against. `bun eval/runner/weekly-line/pilot.ts plan` is the dry run. It prints every cell, ledger and cap, the judge check's pause and the Claude Code quick look (reported as skipped, since it needs a new runner), and calls nothing. `pilot.ts campaigns` writes one campaign per ledger, only for a granted paid window that covers every cap, and `pilot.ts report` reads back whether each row's part under test ran, every answer's verdict, each row's cost from the provider usage fields, the ceiling and a week projected at the measured rates. `bun eval/runner/weekly-line/judge-check.ts` draws each judge's sample of at least 100 answers, at least 40% judged wrong, stratified by verdict and by whether the agent answered without a tool call, hedged or neither; labels each from the question's gold, stale and decoy values where they settle it and from gemini-3.8-flash otherwise (with a dry-run mode that sends nothing); and reports each judge's kappa with the source of every label. The paid-window guard in front of `cell.ts run`, the campaign launch check and the re-read's gating-judge rule now cover these cells, and the grep agent's answers record each tool's calls and failures. Keyless tests in `test/eval/weekly-line-pilot.test.ts` cover each change.

## [0.10.270] - 2026-11-24

- **Weekly held-out line: the weekly cells now run through the q1 cell path, inside a granted paid window only.** `bun eval/runner/weekly-line/runner.ts launch` now also takes the window's cap, splits it once between the week's re-reads (each its own estimate) and its cells (the rest), so together they can't approve more than the window, and writes the week's campaign manifest beside the run: every unit runs `cell.ts run --manifest weekly` inside the window, exports the week's run id, the cells.json SHA-256 and the world end, and its VM receives only the week's pinned Set W worlds and the cells.json. `--manifest weekly` resolves a unit from the week's cells.json and refuses one whose bytes or run id differ from the launch's record. The gates that guard money or sealed data for BG1 now cover Set W too. They are the paid-window guard in front of `cell.ts run`, the BG1 campaign protections (lease lock, events hash, lease binding), the campaign launch check (weekly leases priced from the week's cells.json), the re-read's Gemini key and the VM's custody wipe at teardown. A weekly cell, its re-read and its merge open exactly the week's worlds, never the rest of the batch. particle-1's weekly re-reads are graded by claude-opus-5-5 alone, its preregistered gating judge, and the re-read's lease proxy now allows that judge its pinned output limit, without which every weekly re-read would have been refused at its first grade. Settle holds each re-read to its own record files rather than its arm's, and refuses records another run wrote. Keyless tests in `test/eval/weekly-line-execution.test.ts` cover each change, including a dry run that carries a fixture week from plan to aggregates through the real lease proxy in front of a scripted loopback upstream.

## [0.10.269] - 2026-11-24

- Whole-history reads by OpenAI models no longer send `n: 1`, which GPT-6.2 Sol now refuses with a 400 before answering. The request shaping sits in `eval/runner/providers/openai-default-params.ts`, outside every cached row's version hash, so rows already bought stay fresh.

- **Weekly held-out line: the runner plans each week from the weekly cell set, and six checks owed by the runner and cell-set reviews.** `eval/runner/weekly-line/runner.ts` now builds each week's cells with `generateWeeklyLineCells` and `weeklyLineRereadPlans` from the week, its worlds and the frozen gbrain build, keeps those definitions beside the run, and launches only after `requireWeeklyLineLaunch` passes on them; planning and launch still start nothing and call no provider. Settle now refuses until every done cell, re-read and judgment has its record file in the run directory, refuses a spend list with a repeated entry, an entry outside the week, a row, reader or world that isn't text, or a value that is not a finite number of at least 0, saves only the fields it checked, and records the SHA-256 of every answer and judgment file it settles; the aggregates refuse a run whose files changed after it settled. Every record a weekly cell writes carries the run id and week it ran under, and the aggregates refuse records another run wrote. The standalone `aggregates.ts block` command refuses any week without its settled marker before it computes anything. The launch check refuses an arm at another mode or reading budget than its row, any reader, judge or listed shipped model that the code's list and the registry entry don't both name (shipped models come from the code's hand-kept list, not the servers' own configuration; the extract-first server's `text-embedding-3-large` embedder is now listed, so the check refuses until the registry adds it), and server lockfiles other than the patched locks of [gbrain-evals#594](https://github.com/garrytan/gbrain-evals/pull/594). The grep agent's cell is timed from the week's answer count, so a full week's machine limit is 61 hours instead of 4. Keyless tests in `test/eval/weekly-line-runner.test.ts`, `test/eval/weekly-line.test.ts` and `test/eval/weekly-line-cells.test.ts` cover each change.

## [0.10.268] - 2026-11-24

- A real BG1-C or Set W mint now also needs its seed commitment and phrasing hash to be published in the set's committed preregistration, so a seed whose hashes are not in that committed preregistration refuses. A Set W manifest fill pins only a batch template committed at HEAD, and the push to a test machine refuses any pinned world written by a template renderer ([docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md)). A real mint also refuses to start on an output folder, or a previous Set W batch, that holds any practice-run (--fake) render or validation record or template-rendered world, each render and validation record now says whether it came from a practice run or a real mint, validation records are written all at once through a temporary file of their own, a Set W fill pins the exact template bytes its HEAD check read, a resumed mint refuses a slot whose validation record is incomplete and never counts one as a drop, and a render refuses a world or record folder that a symlink points into a git checkout.

- Tighter custody for the two sealed world sets, BG1-C and Set W. Template-rendered practice worlds can no longer be validated or pinned as real ones, and practice output can no longer be loaded or pushed to a test machine, outside a keyless test. Sealed renders refuse a set or cache folder inside a git checkout, and a direct real render checks the published seed commitment as the mint does. A mint stops on a skipped slot before it renders past it or reports the set complete. The mint's batch check reads the committed copy of each file. A real mint checks the seed and phrasing against the commitment file the seed check writes, so it renders only from what the launch amendment published ([docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md)).

- **Weekly held-out line: a block gives final words only once it has ended, and the scorer refuses more bad inputs.** A block's file now says whether the block has ended, which takes all four of its week entries, weeks with no point included. Until then the end bounds are never applied: a comparison carries the early word from the look at the 16th counted world if it has one and "no verdict" otherwise, and the file publishes no end-stage Holm reading, no per-kind rows and no exposure, since those leave once per block. Its page labels the running estimate "the block so far". A week refuses a previous block that has not ended as the regression flag's baseline. The block writer refuses a week listed twice, weeks that are not consecutive, 7 days apart, and a date that does not exist, such as February 30. When every world shows the same nonzero difference, z is written as null beside its crossing instead of making the whole block file unwritable. A point week refuses a world with no answer records, so empty worlds can no longer reach the look. The records reader refuses two gating judgments for one answer, and on gbrain and both servers it refuses a particle-1 re-read whose context differs from claude-opus-5-5's live read. A week refuses a repeated spend cell, a spend for a world outside the week, and a spend that is negative or not a finite number. The regression flag's false-alarm rate now comes only from BG1-C's per-world differences, which a week with a previous block must supply. The grep agent's rate reads "unavailable", because BG1-C never ran it. Keyless tests in `test/eval/weekly-line.test.ts` fail without each change.

- **The weekly held-out line has its cell set.** `eval/runner/q1/cells/weekly-line.ts` builds one week's cells on Set W: gbrain's newest release (passed in by the runner, never pinned), the extract-first and memory-bank servers at 8,000 tokens, and the 40-turn grep agent, read by claude-opus-5-5 and particle-1 and judged by gpt-6-astra and claude-opus-5-5 by reader. particle-1 re-reads the 8,000-token rows' frozen contexts. A new launch check refuses a week without ripgrep, with a gbrain build other than the one resolved at launch, with a world outside Set W, with a row missing, repeated or not preregistered, with a reader, judge or particle-1 re-read other than the preregistered ones, or with gpt-4o or gpt-4o-mini in a role we choose, and checks the cell set's declared models against the registry entry ([preregistration](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md)). No runner launches these cells yet.

- **Weekly held-out line: a weekly runner, and four fixes to the block file.** `eval/runner/weekly-line/runner.ts` plans and records one week of the line in custody and never calls a provider. It names a week by its Tuesday launch, sets the world end to the Sunday before, and refuses once its clock is more than 14 days past that world end. It reads the week's 8 Set W worlds in slot order from that month's batch, refuses while a batch is still minting, and fills the first week a short final batch cannot reach with the previous batch's two spares. It records gbrain's highest release tag with its commit and keeps that build for the week even when a newer release lands. It orders the work as the extract-first server's cells first, then gbrain's, the memory-bank server's and the grep agent's, then particle-1's re-reads, then judging, then the aggregates. It hands the launch path that order only once a paid window is granted. It writes a settled marker only when every cell, re-read and judgment is done or recorded as a harness failure. The cell set plugs in at one wiring point and is not wired yet, so a week with a point cannot be planned until it is. Each week's run gets an identity file, and the aggregates writer now scores exactly that run, refusing records of another run or week. The block file changes in four ways. A block ends only when all four weeks carry their settled markers. Until the end it publishes no simultaneous interval and no wild bootstrap. An ended block file is never replaced by an open one. The regression flag shows a false-alarm rate only beside BG1-C's custody receipt for the pool, matched by SHA-256, and reads "unavailable" without one. The runner refuses to write a counted block file through a block writer that lacks the second and third of these. Keyless tests in `test/eval/weekly-line.test.ts` and `test/eval/weekly-line-runner.test.ts` cover each change.

## [0.10.267] - 2026-11-23

CI no longer fails a check when the cache that holds the git history hangs. Each restore step stops after 2 minutes, drops what it had restored and lets the job check out from GitHub instead, and the two jobs that had 5 minutes and restore that cache now have 10, so a full checkout still fits. On a pull request a hung lookup no longer starts a rebuild of the cache, and saving the cache stops after 5 minutes without failing the run. A hung cache had turned main and pull requests red on 2026-11-23 without any test failing.

CI's harness job no longer waits out a hung cache for the harness pack. Its restore stops after 2 minutes and drops what it had restored, and the job fetches and builds the pack as it does on a cache miss. Saving the pack is skipped after a hung restore and otherwise stops after 5 minutes without failing the run.

- **The comparison bundles and the comparator install patched versions of their vulnerable Python packages.** Six external bundles under [docs/comparison-systems/](docs/comparison-systems.md#systems-in-the-head-to-head-scoreboard) now lock the releases [#433](https://github.com/garrytan/gbrain-evals/pull/433) chose for `aiohttp`, `anyio`, `certifi`, `cryptography`, `httpcore2`, `httpx2`, `pyjwt`, `urllib3` and `yarl`, each relocked with the uv its own Dockerfile pins; five are byte-identical to their `eval/systems` shim's lock. [comparator.lock.json](eval/harness-provider/comparator.lock.json) raises `aiohttp` and `certifi` the same way. The pin table carries the new hashes. Earlier campaigns (the Q1 scoreboard, F6, RS1, BG1 and BG1-C) ran on the old ones, and their published rows keep them.

- When ripgrep can't start, the grep agent's search tool now returns a grep error instead of crashing the cell, and the answer counts as a harness failure rather than a scored miss ([eval/runner/systems/file-agent.ts](eval/runner/systems/file-agent.ts)).

The SOTA loop's cached oracle and leader answers are now judged by the nightly's own QA judge for each reader (GPT-6.2 Astra for Claude and particle-1, Claude Opus 5.5 for GPT), so attribution compares rows graded by the same model; rows judged by the older GPT-6 Astra and GPT-6.1 Sol read as stale until re-bought. A stale leader row's re-buy request is now priced from the Q1 runner's estimate for the leader cell on those questions instead of the rows' uncached input tokens, which undercounted it. See [docs/nightly.md](docs/nightly.md#the-sota-loop-answerability-attribution-and-the-fix-list).

The SOTA dev test now judges Claude answers with GPT-6.2 Astra and GPT answers with Claude Opus 5.5, the leader cache's judges, so importing a later dev test's answers into the leader cache keeps every scored one, and its cost estimate prices those judges. The oracle's `plan` no longer writes a LongMemEval buy file for GPT-6.1 Sol, whose rows are never bought. The monthly scorecard's GPT reader is GPT-6.2 Sol; RS1's frozen rows still count with GPT-6.1 Sol, and a row shows no change since last month when last month used other readers. The SOTA VM-run tests now point every provider base URL at a dead address and the datasets folder at an empty one. See [docs/nightly.md](docs/nightly.md#the-sota-loop-answerability-attribution-and-the-fix-list).

The SOTA loop's leader and dev-test cells no longer grade answers with the benchmark's canonical judge (GPT-4o on LongMemEval, GPT-4.1 mini on BEAM-1M). Each answer gets only its per-reader judge, so a leader re-buy makes no GPT-4o call, and those cells' cost estimates drop the canonical judge. See [docs/nightly.md](docs/nightly.md#the-sota-loop-answerability-attribution-and-the-fix-list).

The SOTA loop's oracle now plans and buys GPT-6.2 Sol rows, the reader the nightly uses, instead of GPT-6.1 Sol, which stays only for the frozen answerability files, and the oracle and leader paid windows on the VM buy GPT-6.2 Sol rows. Importing the SOTA dev test's grep-agent answers now names the judge each scored one had when it differs from the leader judge, so a re-buy covers the rest of the BEAM-1M pool. See [docs/nightly.md](docs/nightly.md#the-sota-loop-answerability-attribution-and-the-fix-list).

The monthly SOTA scorecard counts RS1 rows only when they were read with RS1's frozen readers (GPT-6.1 Sol in place of GPT-6.2 Sol). An RS1 re-read with other readers is shown as descriptive unless RS1's plan gets a dated amendment registering it. See [docs/sota/scorecard-rules.md](docs/sota/scorecard-rules.md).

- The weekly held-out line's own sealed world set, Set W: its seed and phrasing checks, the seed commitment, a monthly batch mint of 34 kept worlds from slot 1001 on, validation, the filled manifest, and a loader that serves one week's 8 worlds at a time, with the first batch's unfilled manifest and split committed ([docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md)).

- A preregistration for a standing weekly line that asks whether gbrain's newest release beats a 40-turn grep agent and the two leading memory servers on 8 newly minted sealed changing-facts worlds a week, read by claude-opus-5-5 and particle-1, with a verdict every four weeks on what is true now and on questions about the past ([docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md)).

- **N14 large-page fidelity now scores keyword recall on the Rust engine.** `eval/runner/n14-large-page-fidelity.ts` mapped each search hit to its stored passage with a raw SQL read of `content_chunks`, which the Rust engine refuses, so every Rust hit scored as a miss and recall was reported as not applicable. The runner now reads the passage by chunk id through the engine's own chunk reads on every engine, so recall@10 and the delivered and distractor ranks are measured on Rust too, and the solvability control is reported there, though it still stops the run only on PGLite and Postgres. On PGLite and Postgres the passages are the same rows the raw SQL read, on an inline page and on a segmented page after an append, which new keyless tests check. The Rust N14 verdict is unchanged: it is still the safety contracts and the stored page, as the engine-bench preregistration's 2026-11-20 amendment sets.

- **Weekly held-out line: aggregates writer and scorecard.** `eval/runner/weekly-line/` turns a week's or a block's cell records into the only files that leave custody under the [weekly line's preregistration](docs/benchmarks/2026-11-23-weekly-outcome-line-preregistration.md): per world and per class, each row's mean score and gbrain's paired difference against the grep agent and the two memory servers, per reader and pooled, with cost per correct answer, the gbrain release and commit, the comparators' versions and the seed and phrasing ids. A block adds its words (ahead, behind, level within 3 points, split by reader, no measurable difference, ceiling, descriptive, changed within the block), Holm's step-down in each family with the O'Brien-Fleming bounds of the one look at the 16th counted world, the restricted wild cluster bootstrap beside the paired t, per-kind rows, exposure and the grep agent's turn-cap and context-overflow rates. Weeks carry no verdict word, a rolling display over the last four weekly points that names their builds, and a regression flag with a seeded false-alarm rate. The writer refuses any field outside an allow-list of keys and value patterns, so question text, values, names and plan content cannot leave custody, and a Markdown scorecard and block section render only from aggregates that pass it. Keyless tests in `test/eval/weekly-line.test.ts` cover every word, the look, the missing-data mask, the ceiling, the refusal and a hand-computed t interval and Holm step-down.

## [0.10.266] - 2026-11-23

- **Rust engine gate suites close the last ways a broken run could pass or hide a Rust failure.**

### Fixed

- Cat 27 reads NOT_RUN when the TypeScript engines scored no probe, so a run where every engine errored on every probe no longer passes on empty, matching aggregates. Its error count now counts only errors from the system under test, so a harness error is not counted as an engine error. A probe a harness error left unscored still shows in that engine's probes scored.
- Cat 13 now also needs the same query text for every query id and the same gold-store fingerprint on every engine, so runs whose queries or gold labels differ never pair. A counted Cat 13 file needs that fingerprint on every engine.
- A Rust receipt that lacks a measured value (for example a crashed Cat 19 run with no health snapshot) is FAIL, where it read NOT_RUN. A TypeScript receipt that lacks one still reads NOT_RUN.
- A Rust cell killed by SIGSEGV, SIGABRT or SIGBUS, with a run log at the TypeScript engines' build, is FAIL, because those are crashes of the engine under test. SIGKILL and SIGTERM (a harness timeout or out-of-memory kill) still read NOT_RUN. The engine-bench preregistration adopts this rule in a 2026-11-23 amendment.
- An unreadable or old-format `exit.json` counts as no exit record for that cell instead of stopping `emit` for every suite.
- When the engines' receipts pair, `gate-suites.ts emit --counted` refuses Cat 13 and Cat 13b unless every engine embedded live with OpenAI text-embedding-3-large at 1536 dimensions, and then writes no file. Receipts that embedded differently from each other still read NOT_RUN.
- `run` refuses a Rust addon file whose SHA-256 is not the one `GBRAIN_RUST_ENGINE_ADDON_SHA256` names, before it loads anything.
- A Rust run that fails without a receipt now records the addon digest `run` checked and the addon's target (from its loader, or from its file name when it doesn't load), where its suite file had `rust_addon: null`, so a FINAL `eval-gates.json` counts that FAIL under E1 to E3 instead of refusing the file.

## [0.10.265] - 2026-11-23

- **The pre-push secrets check accepts the changing-facts confirmation's comparison names.** BG1-C's `confirm.json` and `look.json` name each comparison (`now|memory-bank` and the other three) in a key field, which the scanner read as a secret-named assignment. One allowlist entry in [.gstack/pregate.json](.gstack/pregate.json) now covers exactly those four names in those two files, and [a test](test/eval/pregate-allowlist-bg1c.test.ts) checks it still flags anything else there.

- **The changing-facts confirmation (BG1-C) reports its results.** On 40 newly minted, sealed worlds, gbrain v0.60.753.0 is behind the memory-bank server (-4.5 points, 95% interval -6.5 to -2.6) and the extract-first server (-3.0, -5.2 to -0.8) on questions about the past, ahead of the memory-bank server (+1.2, +0.2 to +2.2) and level within 3 points with the extract-first server (+0.6, -0.8 to +2.0) on what is true now. The lead gbrain showed on development worlds did not carry over. [Results](docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md), with `confirm.json` and `look.json` beside them; README's "Facts that change" paragraph and the docs index lead with these rows, and BG1's stay below, labelled with the build they measured.

- **Engine-bench's surface parity no longer times out on a CLI put_page.** On gbrain's current builds, a new page that qualifies for automatic facts extraction, written through `gbrain call put_page`, exits with a facts-backstop effect queued, as it does with its embedding effect: a one-shot gbrain command leaves both to the next process that writes, so no read in between can see them settle. The CLI wait in `eval/runner/engine-bench/surface-parity.ts` now treats facts-backstop like embedding, waiting for the write itself and its links, and still records the effect's state in the receipt. Before this, the stage's one CLI write that makes a new page reported a 30 second settle error on PGLite and Postgres. The MCP wait is unchanged, because `gbrain serve` dispatches the effect at once.

- **Engine-bench's eval-gates.json takes the other gate suites' results.** `bun eval/runner/engine-bench/eval-gates.ts --suite <file>` reads one `engine-bench.gate-suite/1` file per suite, as `eval/runner/engine-bench/gate-suites.ts emit` writes them, and fills that suite's rows under E1, E2 or E3 with the suite's verdict, its losses and the rows it reports beside its gate row. A suite with no file stays NOT_RUN. Cat 7 is reported, and Cat 13 is reported, not gating, for the December opt-in (the plan's D24), so neither decides its gate. Suite files are held to the same rules as the stage receipts, so they must share one gbrain commit and Rust addon digest, be counted and come from a clean checkout. A FINAL file now also checks that its release tag exists on garrytan/gbrain and points at the commit the receipts ran, and its one-step write leaves no temporary file behind when it fails. The E1 LongMemEval-S rows list each top-5 difference, not only the count. A counted LongMemEval-S aggregate now refuses shards that differ in a dirty gbrain checkout or the Rust addon's platform, not only in commit, addon or dataset.

- **Engine-bench writes eval-gates.json.** A new command, `bun eval/runner/engine-bench/eval-gates.ts`, turns one wave's stage receipts into the file gbrain's Rust engine plan asks for: gates E1, E2 and E3, each with the plan's threshold as written, a PASS, FAIL or NOT_RUN verdict, what was measured, one row per benchmark and the rows that lost, plus the paired speed comparison (swap readiness criterion 8), which is reported and never a gate. E1's LongMemEval-S rows come from stage 3's equal-or-better rule at N = 470; the benchmarks engine-bench does not run are NOT_RUN with that reason. A FINAL file needs a gbrain release tag, counted receipts that agree on one gbrain commit and one Rust addon digest, and goes once to `eval/results/engine-bench/eval-gates/<tag>/<evals commit>.json`; a release-candidate or branch build gives a PROVISIONAL file, which never goes under `eval/results`. A FINAL file takes its build only from counted stage receipts, each naming its own gbrain commit and Rust addon digest for linux-x64-glibc from a clean gbrain checkout, with the published LongMemEval-S dataset, and it is written in one step that never replaces an existing file. The speed stage's receipt now records the addon digest like the other stages; a counted LongMemEval-S aggregate carries the one build and dataset its shards recorded, and a resumed run never reuses Rust rows from another addon.

- **Engine-bench's preregistration now covers every gate the Rust engine's swap reads.** Two dated amendments to [the engine-bench preregistration](docs/benchmarks/2026-11-17-engine-bench-preregistration.md) add the work gbrain's design plan needs before its Dec 1 opt-in swap. The gate suites from `eval/runner/engine-bench/gate-suites.ts` run as a stage of this experiment, with the rule each suite must meet and the readings of the design plan fixed on 2026-11-23 after a keyless pilot on a release candidate. `eval/runner/engine-bench/eval-gates.ts` turns the counted wave into one eval-gates file for gates E1, E2 and E3. A file is FINAL only when it comes from counted receipts on one gbrain release tag that points to the receipts' commit; it is written once under `eval/results/engine-bench/eval-gates/`, and gbrain pins it through the gbrain-evals commit that contains it. Cat 13 and Cat 7 are reported and never gate. A paired speed arm at 10,000 pages measures the plan's swap readiness criterion 8: it names every operation class where Rust is slower or unmeasured, and it never changes the phase 1 verdict. Runs on a release candidate or branch build are diagnostics only.

- **Runners no longer fall back to the retiring gpt-4o and gpt-4.1-mini judges.** OpenAI retires `gpt-4o-2024-08-06` (LongMemEval's and LoCoMo's official judge) and `gpt-4.1-mini` (BEAM's) on 2027-01-14. `eval/runner/judge-repeat.ts` and `judgeAnswer` in `eval/runner/memory-qa/qa-v2.ts` now refuse to run those benchmarks without a judge named by `--judge`, with an error that gives the date; re-scoring a frozen or published run still works by naming its judge, such as `--judge openai:gpt-4o-2024-08-06`, until that date, after which the error says Azure OpenAI serves both until 2027-04-14. The instruments are marked `historical` in `eval/runner/memory-qa/instruments.ts`, with their hashes and published scores unchanged, and [CLAUDE.md](CLAUDE.md) records the retirement. Reported by nabuhadba in #352.

- **Judge checks need 100 labelled outputs, and main requires one CI check.** A preregistration frozen on or after 2026-11-22 now checks each model judge on at least 100 labelled outputs before its numbers count; `bun eval/runner/prereg.ts` refuses fewer, plans frozen earlier keep 40, and kappa stays at 0.6 ([CLAUDE.md](CLAUDE.md), [PREREGISTRATION-TEMPLATE.md](docs/benchmarks/PREREGISTRATION-TEMPLATE.md)). CI gains a `merge-gate` job that runs after every job the merge waits on, even when one fails, and fails unless each one succeeded, so it is the single check main's ruleset requires.

- **The gate suites in gbrain's Rust engine plan now run on PGLite, Postgres or the Rust engine at a named gbrain build, and a new runner writes one pass, fail or not-run file per suite.**

### Added

- `GBRAIN_EVAL_ENGINE=pglite|postgres|rust` and `--gbrain <checkout>@<sha>` now work on every suite that gbrain's [RUST_ENGINE.md](https://github.com/garrytan/gbrain/blob/master/docs/designs/RUST_ENGINE.md) names in its eval gates E1 to E3: Cat 13, Cat 13b, Cat 10, Cat 12, Cat 7, BrainBench Cats 1+2 (`multi-adapter.ts` and `before-after.ts`), Cat 3, Cat 4, type-accuracy, Cat 24, Cat 22, Cat 19, Cat 27 and Cat 23. Each runner loads every gbrain module and the engine from the named build, writes its receipt to `eval/reports/<category>/engine-<kind>/`, and records the engine, the build and the Rust addon's SHA-256. With neither set, each runner scores exactly as before.
- `eval/runner/memory-verb-conformance.ts` runs gbrain's MEMORY_VERBS v1 conformance cases through `dispatchToolCall` on any engine, keyless, with the chat and embedding transports rigged to fail.
- `eval/runner/engine-bench/gate-suites.ts` runs those 15 suites on the three engines at one build and writes one `engine-bench.gate-suite/1` file per suite, with each suite's verdict, the measurements per engine and every metric Rust loses. It reads Cat 1 on the graph-first P@5 and R@5 of `before-after.ts`, with the `multi-adapter.ts` rows reported beside it; Cat 3 on R@5 and P@5 from its ranks; type-accuracy on strict F1, type accuracy and per-type F1, listing any query or edge where Rust differs as a divergence; Cat 13 on the per-query paired lower bound, with a strict comparison row beside it; and Cat 12 on its 24 assertions plus the same MCP operation count on every engine.
- A failing suite names the gbrain file and line of every engine call the Rust run refused. Gate runners record those call sites to the file `GBRAIN_EVAL_RUST_REFUSALS_FILE` names, and Cat 19 adds the site to its error message.
- `GBRAIN_RUST_ENGINE_ADDON_SHA256` makes a gate runner refuse any Rust addon file with a different digest before it opens a brain.
- Cat 13b takes `--embed-cache <sqlite>` and `--embed-cache-only`, and its live embeddings run under the budget ledger like Cat 13's. Cat 13 takes `--embed-cache-only` and `--budget-run-id` too, so in a paid gate run only the engine that fills the shared cache can call the provider.
- type-accuracy can also score the links the engine stores, and multi-adapter's engine-aware rows take `--stub-embed`.

### Changed

- Cats 19, 22, 24 and 27 no longer run raw SQL. They write sources and links and read provenance and counts through gbrain's typed engine calls, so they run on the Rust engine, which refuses raw SQL.
- A Rust brain made for a run now takes the run's embedding model and width, as PGLite and Postgres brains do. It used to take gbrain's default width, so any runner that embedded at another width failed on Rust alone.

- **Rust engine gate suites can no longer report a false pass or a false fail from a broken or mismatched run.**

### Fixed

- Cat 19's gate count now counts only gates that scored 1, so a gate that scored 0 without an error fails the suite instead of counting as passed. Cat 19 receipts list each gate's score under `data.gates`, and a receipt without them reads NOT_RUN.
- Cat 27 now also requires the same number of scored probes and errors on every engine, so a Rust probe that crashed can no longer pass on the probes that ran.
- A Rust cell with no receipt reads FAIL only when its runner left a run log and exited with a nonzero code at the TypeScript engines' gbrain build. A cell that never started, was killed by a signal or ran another build reads NOT_RUN. `run` records each runner's exit in `exit.json` beside its log.
- Receipts that embedded differently (stub, live or none, or another model or width) read NOT_RUN instead of being compared, and Cat 13 also needs the full, identical query set on every engine.
- `run` refuses a `--gbrain` build named by a tag, a branch or no ref. It needs `<checkout>@<sha>`, so a Rust cell that failed without a receipt can be matched to the TypeScript engines' build.
- In a paid run PGLite always fills the shared embedding cache and every other engine only reads it, and `run --paid` refuses an engine order that does not put PGLite first.

- **Cat 9 now holds 24 user-workflow scenarios and can check gbrain's answers to them without an AI judge.**

### Added

- A draft Cat 9 scenario catalog in `eval/data/cat9-workflows-v1/`, written from a black-box audit of gbrain 0.60.753.0. It has 24 scenarios across the five Cat 9 workflows and a 37-file fixture corpus in which every person and company is a placeholder.
- Each scenario can carry `setup` steps that build the brain with the gbrain CLI and `checks` that compare CLI output with a fixed expectation. `bun eval/runner/cat9-workflows.ts --checks` runs them on fresh keyword-only PGLite brains, sends no model request and writes a receipt to `eval/reports/cat9-workflows-checks/`. A check that needs a key, a model, an MCP server or an injected fault is reported as not run.
- A check can name the audit finding it failed on at the audited build. The report then shows the failure as an expected failure, and a pass as an unexpected pass so a reader can confirm the fix. The label never turns a failure into a pass.
- Tests in `test/eval/cat9-checks.test.ts` cover the check engine with a stub CLI, the catalog shape, gold-page resolution, wikilinks, a placeholder-name scan with a positive control, and the judged path running over catalog scenarios.

### Fixed

- The Cat 9 registry entry no longer says the category has no scenario catalog. It now names the free-check command and says the judged path still waits for a judge calibration.

## [0.10.264] - 2026-11-21

- **New runs default to current frontier models.** The runner's frontier readers are `claude-opus-5-5` and `gpt-6.2-sol` (`FRONTIER_READERS`), and the SOTA loop's cells, the workload frontier sweep and the nightly read with `gpt-6.2-sol`. The default judge of Claude answers in the judge, Cat 5, Cat 9, Cat 14 and Cat 15 runners is `gpt-6.2-astra` from another model family, in place of Haiku; the situation-recall programmatic Cat 5 and Cat 9 runs keep their protocol's judge, `claude-haiku-5-5`. The plain baseline and chronicle-lift's plain arm default to `claude-opus-5-5`, and a paid Cat 40 v1 ladder run must name its claims judge with `--judge`. Frozen campaigns keep the models they named.
- **No Sol row in the nightly is judged by Sol.** The nightly's QA judge is `gpt-6.2-astra` for every family but OpenAI's, and Cat 40 world M runs one cells run per reader, so `gpt-6.2-sol`'s claims are judged by `claude-opus-5-5` ([docs/nightly.md](docs/nightly.md)). Nights before this change aren't comparable with nights after it.
- **The launch check refuses an unregistered preregistration.** A preregistration first committed on or after 2026-11-21 with no registry entry now stops `attestPreregistration` instead of passing unchecked.

- **Results graded or read by gpt-4o say so.** Ten results pages measured with gpt-4o or gpt-4o-mini as reader or judge carry a one-line note under the title, README's whole-history comparison row names its official GPT-4o judge, and a sentence below README's scoreboard block says its LoCoMo loss bullet is graded by gpt-4o. The numbers stand as measured; new runs no longer use gpt-4o, so they aren't directly comparable with runs graded by a current frontier judge.

## [0.10.263] - 2026-11-21

### A slow Cat 6 test no longer fails main's CI at random

- [test/eval/cat6.test.ts](test/eval/cat6.test.ts)'s full-run receipt test takes about 5 s, Bun's default per-test
  limit, and failed main's CI twice when CI started running four test processes per job. It now has a 30 s limit, as
  other tests that run a whole category on a fixture do. Its assertions are unchanged.

- **CI's tested-tree record counts a Python test that a Bun test runs.** `scripts/ci-tested-tree.ts` lists a Python test file as run when the Bun test file that spawns it ran, through a declared map that holds `eval/runner/lme-redis/test_lme_redis.py` (run by `test/eval/lme-redis.test.ts`), so a /ship receipt can count CI's green run for a change that adds such a file. `record` also requires a mapped file to have run whenever it is tracked.

- **The tested-tree record test expects a spawned Python test file once its Bun test is in the tree.** `test/eval/ci-tested-tree.test.ts` now adds the mapped `eval/runner/lme-redis/test_lme_redis.py` to the files it expects whenever `test/eval/lme-redis.test.ts` is among the Bun tests, so the test keeps passing after the LongMemEval results land on main.

- **gbrain on Redis's open LongMemEval harness: results.** On all 500 LongMemEval-S questions with gbrain v0.60.752.0, Redis's own gpt-4o reader scores 79.2% task-averaged on gbrain's conversations (95% interval 75.5% to 83.0%), behind Redis's published 86.14%; Opus 5.5 answers 469 of 500 (93.8%) under the harness's judge, level with README's 93.6%, and particle-1 462. Forcing `query`'s autocut on, which gbrain ships off, cost Opus 12.8 points (8.8 to 17.2; the test stopped at its interim look). Pasting the whole history was no measurably better for frontier readers after Holm's correction and cost gpt-4o 18.2 points. See the [results](docs/benchmarks/2026-11-20-longmemeval-redis-harness.md), with raw rows, the frozen retrieval and a keyless script for the descriptive rows (`eval/runner/batch/lme-redis-extras.ts`).

- **The secrets check accepts the LongMemEval VM step's key read.** The credential check that runs before a push no longer flags the one line in `eval/runner/lme-redis/vm-stage.sh` that reads the Voyage key at run time from the metering proxy's ready file; it still flags any literal key or changed command on that line, and the rule covers that script only.

- **New campaigns can no longer use gpt-4o or gpt-4o-mini.** From 2026-11-21 a preregistration's registry entry lists every model it runs with its role, and `bun eval/runner/prereg.ts` in CI and the launch check in `attestPreregistration` refuse any gpt-4o model the entry lists in a role we choose, judges included, with an error that names the rule in [CLAUDE.md](CLAUDE.md#choose-models). A compared system's shipped default, such as a comparator server's own extraction model, is declared as `system-internal` and tested as shipped. Earlier campaigns and published results keep their models.

## [0.10.262] - 2026-11-21

- CI's harness Python tests run as three pytest processes at once instead of one. The two slowest files,
  `test_comparator_server.py` and `test_gbrain_provider.py` (135 s and 118 s of the 286 s single-process run in main's
  CI, mostly waiting on the comparator and gbrain processes they start), each run alone, and every other file runs
  together. In this PR's CI run the pytest step took 164 s instead of main's 298 s, and the `harness (pytest)` job
  4 min 14 s instead of 6 min 39 s. `bun run harness:test --junit-dir=<dir>` runs them (`eval/runner/harness-test.ts`),
  prints each line with its group's number, writes one JUnit report per group as `pytest-<n>.xml` and fails if any group
  fails or writes no report; without the flag it runs one pytest as before. `scripts/ci-tested-tree.ts` reads every
  `pytest-<n>.xml`, and `test/eval/ci-tested-tree.test.ts` checks that the groups run every harness test file exactly
  once.

### CI's checks start without waiting for the git cache job

- [.github/workflows/ci.yml](.github/workflows/ci.yml)'s check, test and harness jobs no longer wait for `git-cache`.
  They restore the newest saved copy of the repository's git objects as before. In every pull-request run from
  2026-11-16 to 2026-11-20 one was already there, so waiting only added a round of runner start-up. `tested-tree` now names `git-cache`
  directly, so a run whose cache job failed still records no tested tree.

- CI's six test jobs each run four `bun test --shard` processes at once on an 8-vCPU runner, as 24 shards balanced by
  `test/timings.json`, instead of one process each on 4 vCPUs. A Bun test process keeps about one core busy, so most
  of each runner sat idle. `scripts/test-shards.ts --job=k/n` runs job k's shards (k, k+n, k+2n and k+3n), prints
  every line as it arrives with its shard's number, and writes each shard's JUnit report for the tested-tree record;
  `test/eval/ci-workflow.test.ts` checks that the six jobs together run each of the 24 shards exactly once. The job
  names, `tests (1)` to `tests (6)`, and gstack's CI carry profile are unchanged.

- The credential check before a push no longer flags the four comparison labels (`memory-bank/frontier`,
  `memory-bank/bridge`, `extract-first/frontier` and `extract-first/bridge`) in the key fields of the narrowed RS1
  verdict's `docs/benchmarks/2026-11-08-rs1-narrow/results/aggregates.json`, which the RS1 results PR (#391) adds. The
  rule covers only that file and only those four values, so anything else in it is still checked.

### CI's tested-tree job starts faster

- [.github/workflows/ci.yml](.github/workflows/ci.yml)'s `tested-tree` job, the last one every run waits for, no longer
  restores the cached `.git` folder. It checks out only `scripts/` with no file contents beyond them, which is all
  [scripts/ci-tested-tree.ts](scripts/ci-tested-tree.ts) reads: the tracked file list, the commit's tree id and the
  JUnit reports.

- The slowest test file, `test/eval/predictive-cli-arm.test.ts`, took about 5.3 minutes in CI and set the floor for
  the test shard that ran it. Its G3 checks now run as five files of 32 to 62 s each in CI
  (`test/eval/predictive-g3-recovering-a.test.ts` to `-d.test.ts`, two causes each, and
  `test/eval/predictive-g3-careless.test.ts`), sharing `test/support/predictive-g3.ts`, so CI's shards can place them
  apart. Every assertion is kept. Each episode is checked as before, each file checks the causes it met, and
  `predictive-cli-arm.test.ts` still checks the total of 14 surface-cause pairs (13 when gbrain reads two ranges).
  `test/timings.json` is refreshed from three main runs and this change's own run. The old file listed 402 of the
  469 test files on main, and several files were a minute or more off, so one run's shards ranged from 336 to 632 s
  of tests.

- `scripts/ubicloud/ubi-runner.sh up` works on macOS again. The create lock added in #464 needed util-linux `flock`
  and bash 4's `{var}>` redirection, and `usage` printed its table with an awk expression that macOS awk rejects, so
  `up` refused on a Mac before it created any VM. perl now takes the same kernel lock on descriptor 9, which the kernel
  still drops when the holder exits, and `usage` works out its `(you)` suffix before printing. Linux behaviour is
  unchanged. `test/eval/ubi-runner-quota.test.ts` checks that `up` takes its lock without calling `flock`.

- **Engine-bench stage 2 waits for CLI writes before exporting.** The surface-parity runner now polls each CLI write's receipt with `gbrain call get_write_request`, by the same settle rule its MCP writes use, before the next step and the markdown export after the writes, on every engine. On both surfaces a write's receipt must reach a final state, so a write still recovering keeps the wait going, and an answer that arrives after the 30 seconds does not count. A write that does not settle within 30 seconds fails as an errored `(settle)` operation instead of being skipped. The receipt names each wait's surface and keeps every write's full normalized reply, `delete_page` included, beside its digest. The preregistration records this in a dated amendment made before any counted run ([docs/benchmarks/2026-11-17-engine-bench-preregistration.md](docs/benchmarks/2026-11-17-engine-bench-preregistration.md)).

- **Engine-bench passes Rust's recall only when it is equal or better.** Stage 3 (LongMemEval-S) now passes a Rust arm against each TypeScript engine only when the 95% lower bound of Rust's paired recall_all@5 difference is at least -0.018, the smallest difference the planned 470 questions can detect, and reports the point estimate beside it. A question where both engines return the same top 5 sessions counts as an exact tie. The old -0.02 non-inferiority result and a lower-bound-at-least-0 result stay in the receipt as secondary rows that are not the gate, and the receipt schema moves to `engine-bench.lme-recall/3`. A dated amendment to the [preregistration](docs/benchmarks/2026-11-17-engine-bench-preregistration.md) records the rule, the detectable differences and what a fail means, before any counted Rust arm.

- Publish the [duplicate-finder head-to-head](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md), including the wrong people links that led to review-only person matching, the memory-system and classic-matcher comparisons, and the data and keyless checks behind the results.

### BEAM-10M results on gbrain v0.60.748.0

- README's two BEAM-10M rows now show gbrain v0.60.748.0, measured on 2026-11-20 with Opus 5.5, GPT-6.2 Sol and
  particle-1 reading. The 8,000-token row scores 55.8% and is level with v0.60.493.0 on Opus 5.5 (−0.1 points, 95%
  interval −3.2 to +3.1). gbrain's whole system scores 50.6%, and with Opus 5.5 reading both it is 12.2 points behind
  the file agent's stored row (95% interval 6.4 to 18.4).
  [docs/benchmarks/2026-11-19-beam10m-newest/results/README.md](docs/benchmarks/2026-11-19-beam10m-newest/results/README.md)
  has the full results, and its `report.json` has the aggregates.
- The custody pairing tool keys Q1's re-judged file-agent answers by the ids the re-judge gave them.

### Tests run against gbrain v0.60.743.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.733.0 (`6ce7195b4`) to v0.60.743.0
  (`16124807c`), gbrain's newest release on 2026-11-19, 10 releases and 101 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

### Tests run against gbrain v0.60.747.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.743.0 (`16124807c`) to v0.60.747.0
  (`7d45c5d17`), gbrain's newest release on 2026-11-19, 4 releases and 26 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

### Tests run against gbrain v0.60.748.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.747.0 (`7d45c5d17`) to v0.60.748.0
  (`7f1623446`), gbrain's newest release on 2026-11-19, 1 releases and 14 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.

### RS1's result: gbrain is within 3.5 points of both leading memory servers on new BEAM conversations (GST-1886)

- **RS1's result.** On 20 newly minted million-token BEAM conversations, gbrain v0.60.740.0 reading 8,000 tokens is
  at most 3.5 points behind both the memory-bank server and the extract-first server under frontier judges (one-sided
  95% lower bounds -1.2 and +1.1), and BEAM's judge agrees. It is ahead of the extract-first server and not ahead of the
  memory-bank server. `docs/benchmarks/2026-11-08-rs1-narrow-results.md` gives the verdict, cost per correct answer, the
  sensitivity checks, the per-reader and per-ability rows, and gbrain's pages without facts by cause (0.72% of pages).
  `aggregates.json` and `aggregates.md` beside it hold the verdict tool's output, and the preregistration gains its
  amendments.

### RS1's harness before counted runs: gating judges, the judge check, per-unit custody and the verdict (GST-1886)

- **Gating judges.** RS1 grades claude-opus-5-5 readers with gpt-6-astra and gpt-6.1-sol and particle-1 readers with
  claude-opus-5-5 (`rs1JudgeOf` in `eval/runner/q1/cells/rs1.ts`), at the pinned settings #394 shares, and keeps
  gpt-4.1-mini as the descriptive bridge. The shared `frontierJudgeOf` is unchanged, and a test pins Q1's and F6's cell
  manifests to their earlier digests. The verdict rests on the gating view alone, which compares gbrain with the memory-bank
  server and with the extract-first server, and both one-sided lower bounds must sit above -3.5.
- **Paired reporting.** Every comparison (overall, per reader, per ability, each server, each view) is gbrain minus the
  server on the same questions, with its 95% and labelled 90% intervals and the questions where gbrain scored lower,
  higher and tied. A row with fewer than 5 conversations reads "too few conversations".
- **The judge check.** `eval/runner/rs1/judge-check.ts` grades about 160 public answers (stage 1 answers, screened
  BEAM-1M gold and scripted corruptions) with both gating judges and the bridge judge, and a failed gate stops wave A.
  It ran and every gate passed. `docs/benchmarks/2026-11-08-rs1-narrow/results/judge-check.json` and `judge-check.md`
  hold ids, hashes, labels and scores, never answer, gold or corruption text. A keyless rehearsal never reports a pass.
- **What verdict.ts refuses.** A gating judgment graded by the reader's family or by a judge the map does not name, or
  missing its view, its pinned settings or a model version. A particle-1 re-read must match the filled manifest, and a
  judge that returned more than one model version is flagged. Its new `aggregates` mode is the final custody run: it
  writes `aggregates.json` and `aggregates.md` from a closed vocabulary, with the code commit and file hashes, and
  keeps any refusal's reason in the custody directory.
- **Custody.** `eval/custody/rs1/fill-manifest.ts` writes the filled manifest (ids, paths and SHA-256 hashes only).
  Each RS1 campaign unit records its launch unit, the custody push sends that unit's VM only its own kept conversations
  and the filled manifest, and on the VM setup and the loader refuse any other conversation. Paid minting and
  validation take Gemini's key only from `RS1_GEMINI_API_KEY`, the receipt scan also matches `AQ.`-prefixed Google
  keys, and mint.sh and beam-checkout.sh hash with `shasum -a 256` where `sha256sum` is missing.
- **Paid windows.** mint.sh, rs1_mint.py's real steps, validate.ts `--paid`, the judge check and
  `eval/runner/q1/cell.ts run --manifest rs1` call the guard #394 shares, so each needs `--paid-window` and
  `--window-cap-usd` unless it runs keyless or fake. Counted leases price the pinned judges' output at their pinned cap.
- **Pricing.** `eval/runner/rs1/pricing.ts` takes gbrain's measured ingest rates and each gating judge's measured rate
  from the judge check, prices gpt-6-astra on its own line outside the check-in, and exits 2 when it counts finished
  work without `--spent-usd`.
- **Wave A's run identity.** The gbrain cell's extraction cap sizes from a fixed conversation length, so regenerating
  wave B's cells cannot change wave A's run identity. A fixture recorded at `de943504` and an import guard show that
  wave A's cells are unchanged; they run from `de943504`, with `rs1-cells.json` unchanged.
- **Smaller fixes.** The launch preflight prices particle-1 at Particle's own address, `check-early-stop` exits 3
  when it tested nothing, and a reader whose only answers are failed retrievals costs 0 instead of n/a.
- **Longer plans and validated candidates in the mint.** The first paid mint kept no conversation: two of five chats
  answered all 10 of BEAM's planned batches and still came out under the length gate, and selecting two items per
  ability before validating them never filled every slot. rs1_mint.py now runs BEAM's plan and question code with 15
  batches in place of 10 and refuses a plan that holds any other number; the early stop still ends each chat where
  BEAM's truncate would cut it, and conversations planned with 10 keep 10. The new
  `eval/custody/rs1/validate-candidates.ts` asks validate.ts's two validators about every candidate after the probe step,
  sharing validate.ts's reply cache, and `mint.sh --candidates <report>` selects only candidates both passed. A real
  mint without a report stops each conversation after its probe step, and validate.ts still decides what is kept.
- **Parallel minting and regrouped window checks.** `eval/custody/rs1/mint-lanes.ts` runs mint.sh's first pass for up
  to eight slots at once, one unchanged mint.sh per slot, with each slot's topic, topic check and plan still run one at a
  time in slot order. It refuses to start more slots than are still needed, stops starting slots on a provider refusal,
  holds a lock so only one driver runs on a custody directory, passes a hangup or interrupt to every mint.sh it runs,
  and writes `usage.json` once at the end (`mint.sh --no-usage` skips mint.sh's own write). validate-candidates.ts now
  asks a window again with one prompt per abstention candidate when a validator answers the batched prompt in the wrong
  shape (and keeps asking that window one candidate at a time on later runs), fails a candidate whose own prompt the validator refuses on a new `refusal` gate, and records how each
  unusable reply ended (stop reason, output tokens, content block kinds or HTTP status), never its text.
- **gbrain's newest release.** RS1's gbrain arm runs gbrain's newest release when wave A launches, in place of the weekly
  `stable` tag: v0.60.740.0 (`82fdd000`), read at wave A's launch on 2026-11-18 and then frozen for every counted cell.
  Only the pin fields of `rs1-cells.json` change, and the keyless F6 Docker test passes at the new pin.
- **No idle upkeep in gbrain's cells.** From v0.60.715.0 an idle `gbrain serve` runs gbrain's free maintenance on its
  brain, which in RS1 could happen only when a cell's calls stall and would then change the brain between `/finish` and
  later questions. RS1's gbrain cells set `GBRAIN_IDLE_UPKEEP=off`: every install writes gbrain's own off switch
  (`maintenance.auto false`) and reads it back. The older idle sweep is unchanged.
- **gbrain's build records safety-filter stops and unparsed pages.** In wave A, 17 of the gbrain row's 20 brain builds
  failed because gbrain's own extraction left pages unfinished. The provider's safety filter stopped some transcript
  windows, or gbrain's parser skipped a page as unparsed. The shim then stopped before the quiesce barrier and the fact
  index. RS1's gbrain cells now set `GBRAIN_F6_BUILD_PROBLEMS=record`: the build records those two outcomes and carries
  on, every other problem still fails the realization, and each realization's ingest record carries its refused and
  unparsed pages. Wave A's four gbrain units run again under it, and the servers' and the floor's stand.
- **N_final is 20.** With wave A's gbrain units run again, the internal pilot gives N_final 20 under the preregistered
  sizing rule, so wave B is empty and the verdict reads wave A's 20 conversations. Minting toward the first pilot's
  figure stopped, and the two slots it had started stay outside RS1.
- **A fallback validator for Haiku's refusals.** claude-haiku-5-5 refused some validator prompts in the third mint, and a
  refusal doesn't change on a rerun, so five of the nine new chats could never finish validation. validate.ts and
  validate-candidates.ts now send a prompt Haiku refuses to claude-sonnet-5-5, whose reply counts in Haiku's place, and
  when it refuses too the item fails on the `refusal` gate instead of leaving the conversation incomplete. A
  fallback reply that ends in a refusal counts as a refusal. Usable fallback replies are cached with the fallback's id,
  and both reports count the fallback's replies, also by the category of Haiku's refusal. A prompt that several calls
  hold is asked once. This is validate.ts's first change since the
  freeze. Beforehand, `eval/custody/rs1/probe-fallback.ts` sent six refused prompts to the fallback and kept only how each
  reply ended: all six were answered.

## [0.10.261] - 2026-11-20

### Hard company questions: the old-build control names its unretried cell

- [docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md](docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)
  now says in its limits that one reused newest-build cell ended on an Anthropic HTTP 520 and was scored with no retry.
  If a retry had scored it right, newest minus old would be -1.25 (-4.25 to +1.75); if wrong, it stays -1.50 as
  published, and the verdict is "not a regression" either way.
- [docs/benchmarks/cat40-hard/accepted-drift.json](docs/benchmarks/cat40-hard/accepted-drift.json) lists the agent
  loop's 5xx retry change, so the next counted hard-company run's freeze check accepts it.

### Hard company questions re-measured on gbrain's newest release

- [docs/benchmarks/2026-11-19-cat40-hard-newest.md](docs/benchmarks/2026-11-19-cat40-hard-newest.md) reports the
  preregistered re-measurement at gbrain v0.60.742.0 on two new public-generator worlds: gbrain 325 and files 315 of
  400 right (+2.50 points, interval -1.50 to +6.50, parity), and gbrain behind where sources disagree (-16.25). Whether
  the build or the worlds explain the drop from October's leads is not yet known. Its per-step data, redacted run
  receipts and analysis sit beside it.
- particle-1's oracle, gbrain and files cells ran on the same build and worlds: 67 of 200 right with gbrain against 6
  with plain files (+30.5 points, 24.5 to 37.0), reported apart from the headline, with the Particle disclosure.
- README's two hard-company rows are replaced by the new parity row and a disagreeing-sources row, with the earlier
  builds' numbers in footnotes.
- [eval/runner/cat40/newest-confirm.ts](eval/runner/cat40/newest-confirm.ts) gains the interim look and the files
  pilots the amendments added, and the slot step passes `--accept-freeze-drift`;
  [eval/runner/cat40/newest_analysis.py](eval/runner/cat40/newest_analysis.py) gains `--look interim` and the z 1.98
  final interval.

### Hard company questions: gbrain's smaller lead is not a regression

- [docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md](docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)
  reports the preregistered old-build control: gbrain `09d21554d` (October) on the November 19 worlds and tasks got 331
  of 400 against the files agent's 315 (+4.00 points, 0.00 to +8.25), and v0.60.742.0 scored 1.50 points below it
  (-4.50 to +1.50), so the smaller lead is not a gbrain regression. Its per-step data, redacted receipts and analysis
  sit beside it.
- README's hard-company row, "We learned" line, footnote 3 and known-limits line, and the newest-build results doc, now
  say so instead of "not yet known".
- [eval/runner/cat40/old-build-control.ts](eval/runner/cat40/old-build-control.ts) plans the control's steps;
  [eval/runner/cat40/newest_analysis.py](eval/runner/cat40/newest_analysis.py) gains `--look control` and
  `--world-transcripts`, and that look refuses unless it gets both worlds, the same task ids in every arm and, for the
  widened-session sensitivity, a transcript for every gbrain attempt; the Cat 40 agent loop records the model id each
  provider served.
- The hard company questions' analysis and checks now refuse more mistakes instead of computing on them
  ([test/eval/cat40-hard-fail-closed.test.ts](test/eval/cat40-hard-fail-closed.test.ts)):
  [newest_analysis.py](eval/runner/cat40/newest_analysis.py) needs exactly the worlds N1 and N2 and every planned task id
  in every arm, and refuses a counted cell that ended on a provider 5xx or 429 unless `--accept-unretried` names it (both
  results pages' reproduce commands name the one disclosed HTTP 520 cell);
  [judge-check-hard.ts](eval/runner/cat40/judge-check-hard.ts) gives each real item an id with its arm, refuses a row drawn
  twice, and fails a judge roster that is empty or a judge that graded fewer than every item, with `report` requiring
  `--judges`; and the Cat 40 agent loop retries every 5xx from Anthropic and OpenAI that a resend can fix (all but 501 and 505),
  such as Cloudflare's 520, while
  Particle keeps its listed retry statuses.

- CI runs on Ubicloud runners instead of GitHub's hosted ones, so a pull request no longer waits for a runner that
  every repository on the account shares. Over the 199 pull-request runs in the 67 hours before the switch, the
  median run took 11.9 minutes and the run at the 95th percentile took 52.7 minutes, 40.3 of them waiting for a
  runner. The checks, BrainBench, test and harness jobs keep a 4-vCPU, 16 GB machine on Ubuntu 26.04, the same size
  and Ubuntu release as before; the small jobs run on 2 vCPU. No job, step or check changed.

- When the F6 brain build stops short, its error and its saved build record now name each page that failed, each conversation window the extraction model declined and each page with no parseable turns, with the reason, instead of counts alone. This reads the `failed_pages`, `declined_windows` and `unparsed_pages` lists that gbrain's `extract-conversation-facts --json` now prints ([garrytan/gbrain#9856](https://github.com/garrytan/gbrain/pull/9856)); a gbrain build without them prints the same message as before. The change is in [eval/systems/gbrain-defaults/shim.py](eval/systems/gbrain-defaults/shim.py).

- The secrets check that runs before a push now accepts the interval field name that the hard company questions
  analysis writes into its analysis JSON (`"interval_key": "ci_z1.98"`, or `ci_z2.80` at the interim look), in
  `docs/benchmarks/*/analysis/*.json` only. The entry matches only that exact shape, ending at the closing quote, so any
  other value in those files, or text appended to it, is still flagged.

- The credential check before a push no longer flags the duplicate-finder head-to-head's generated page keys (such as
  `home:yara-mabry`) in the key fields of its counted `subjects.json` and `hand-check-sample.json` files. The rule
  covers only those two file names in that run's counted folder and only values shaped like a page key, so any other
  value there is still checked.

- Code review before merge now leaves out the hard company questions' raw per-step run data in the arm folders inside
  `n1/` and `n2/` of `docs/benchmarks/2026-11-19-cat40-hard-newest/` and
  `docs/benchmarks/2026-11-19-cat40-hard-old-build-control/`, which hold every cell's attempts, receipts and served
  tool lists. The results pages, the preregistrations, the analysis JSON and each world's `oracle-gate.json` verdict
  stay in review. Nothing in CI recounts the excluded files, so a published number is checked against them only when
  someone reruns the run's analysis.

- Code review before merge now omits eligible raw data from the duplicate-finder head-to-head. The rule covers
  JSON and JSONL files under `docs/benchmarks/2026-11-18-entity-dedupe-h2h/counted/` and `dev/` and external smoke-run
  records. Files named by code still get reviewed, as do the results page, preregistration, and analysis script and
  tables. The results PR adds a CI check that recounts the development numbers. To check the counted numbers against
  the raw data, rerun the analysis script.

- CI's tested-tree record now lists the harness Python tests under `eval/harness-provider/tests/`, read from the JUnit
  report of the `harness (pytest)` job, which the `tested-tree` job now waits for. A pull request that adds or changes
  one of those tests can now clear gstack's pre-push test check from its green CI run instead of being refused as
  uncovered. The record fails when a tracked harness test file collects no tests, and no `/ship` lane's inventory
  lists these files, because no lane command runs them.

- Vorflux's bot now hears about our replies on its pull requests right away instead of on its hourly check. A new
  workflow, `.github/workflows/vorflux-hook.yml`, posts a small JSON notice to the webhook in the Actions secret
  `VORFLUX_HOOK_URL` when capy-ai[bot] comments, reviews or leaves a review comment on a pull request labelled
  `vorflux` (reviews and review comments only on branches in this repository, because GitHub gives fork runs of those
  events no secrets), and when such a pull request is merged or closed. It checks out nothing, has no token
  permissions and never sends the comment's text. Until the secret is set, each matching event fails its run with a
  message that says so. `test/eval/vorflux-hook-workflow.test.ts` covers which events ring and what is sent.

Engine-bench is ready to run on gbrain's Rust engine. Each run now passes the Rust addon (`GBRAIN_RUST_ENGINE_ADDON`) to every gbrain process it starts, and each stage receipt records the addon's SHA-256 and build. N14 large pages now fail on Rust when nothing was stored instead of passing. N1 and N5 cells over MCP that a Rust build refuses as remote callers are now recorded as a named gap instead of a failure, but only when the build refused every remote call the cell made.
The correctness stage refuses to start without `--gbrain <checkout>@<ref>`. The launcher log keeps running when the command it started reports an error, and keeps the end of that command's log.
The engine-bench preregistration has a 2026-11-20 amendment. It records gbrain's maintainers' dates, how a user selects Rust, that Rust must match PGLite on `stale`, how refused remote callers are counted, and that cat13-by-engine is context only.

BEAM-500K "no evidence found" run, preparation: amendment 1 to the [preregistration](docs/benchmarks/2026-11-19-beam500k-no-evidence-line-preregistration.md) (the approved build condition, one pilot per arm, the newest gbrain release); the harness replay can add one line to listed questions' context and now checks every prompt against the recorded one before it is sent (`mpw.reanswer --append-line --line-ids`, passed through by `harness:cell reanswer`); `harness:cell reanswer` and `rejudge` now refuse to call a provider without `--paid --budget-run-id` and use the keyless stub under `--stub-upstream`; the harness can now run particle-1 as a reader (`particle:particle-1`, high effort, 16,000-token output, never sent twice unless it never reached Particle) and refuses it as a judge; the Anthropic reader treats a reply that stopped for a refusal as a refusal and a plain text reply as the answer, an answer failure records its prompt, and `mpw.reanswer` can re-ask a failed row without the line; and [eval/runner/beam-no-evidence.ts](eval/runner/beam-no-evidence.ts) adds the declined, hedged or committed answer label from a judge of another model family and the judge check against labelled construction items.

BEAM-500K "no evidence found" results: [the results](docs/benchmarks/2026-11-20-beam500k-no-evidence-line-results.md) at gbrain v0.60.743.0 with claude-opus-5-5, particle-1 and gpt-6.2-sol. A perfect "no evidence found" line cut made-up answers on the 22 unanswerable public dev questions from 22.7% to 20.7%, a cut of 2.0 points (95% interval −0.5 to 5.1), which is not material and is no build under the approved build condition. As a false alarm on the 198 answerable questions, it cost 1.2 points of correct answers (−0.8 to 3.2). The endpoint output, the judge check's hashes and labels, and the 40-answer hand audit are in [docs/benchmarks/beam500k-no-evidence-line](docs/benchmarks/beam500k-no-evidence-line/).

**The concept-recall bench (cat13) now flags every search that ran degraded, and a degraded repeat search no longer counts in warm latency.**

### Added

- Each per-query row records `degraded` and, when true, a short `degraded_reason` (reason codes only, never error text). Each `--warm-passes` repeat gets its own entry in `warm_searches` with its latency and flag.
- For gbrain-backed arms, degraded means gbrain's own per-search report listed a problem. The problem can be that the vector arm did not run (`vector_not_enabled`), a fail-open stage fired (`meta.degraded`), the search meta was missing, the reranker or expansion did not match the pin, the relational arm errored, or the search threw. This is the same list that already marks a scored pass incomplete. The reranker arm uses its per-query reranker reports. Arms with no per-search report are degraded only when the query throws. The scorecard names which signal an arm used (`degraded_signal`).
- The warm block reports `searches`, `clean_searches`, `warm_excluded_degraded` and a count per reason, and the run log prints the excluded count beside warm p50 and p95.

### Fixed

- Warm p50 and p95 are computed from clean repeat searches only. Before, a repeat that fell back to keyword-only search, skipped the reranker or returned a partial result was timed into warm latency. First-pass latency rules are unchanged, because a degraded scored search on a gbrain-backed arm already makes the run incomplete.

## [0.10.260] - 2026-11-20

- **Redis's open LongMemEval harness is vendored, and a run of gbrain on it is preregistered.** The judge prompts, answer prompt, task-averaged metric, dataset loader and runner from [redis/agent-memory-server](https://github.com/redis/agent-memory-server) (`agent-memory-benchmark`, Apache-2.0, commit `843d2078`) now live in [eval/redis-agent-memory-benchmark/](eval/redis-agent-memory-benchmark/README.md), each file headed with what we changed, with a test that holds unchanged files to their upstream bytes. The [preregistration](docs/benchmarks/2026-11-20-longmemeval-redis-harness-preregistration.md) plans gbrain's newest release on all 500 LongMemEval-S questions with Redis's gpt-4o reader and judge, Opus 5.5, GPT-6.2 Sol and particle-1 readers, autocut on and off, whole-history and perfect-evidence arms, and a checked cross-family judge.

- `bun eval/runner/prereg.ts`, the preregistration check CI runs, now refuses a new preregistration that skips the eval-loop
  practices: its registry entry must name the decision each outcome changes, a pilot per arm on at most a tenth of that
  arm's budget, a checked judge from another model family read per arm, and, for the highest paid tier, one interim look
  at half the units with O'Brien-Fleming bounds and a futility stop. A quick look needs only its question, decision and
  stop rule. It also refuses a registry entry that reuses another entry's id. Results pages for new entries carry one
  `Settled call:` line. Plans registered before 2026-11-19 are listed
  in [docs/benchmarks/preregistrations-grandfathered.json](docs/benchmarks/preregistrations-grandfathered.json) and keep
  their rules; the fields are in [docs/benchmarks/PREREGISTRATION-TEMPLATE.md](docs/benchmarks/PREREGISTRATION-TEMPLATE.md#registry-entry).

- The preregistration check now treats every Markdown file under `docs/` whose name contains `prereg` or ends in
  `-protocol.md` as a preregistration that needs a registry entry, instead of two filename shapes, so a plan named
  `PREREGISTRATION.md` or `*-protocol.md` can't skip the eval-loop practices. It also refuses any name on
  [docs/benchmarks/preregistrations-grandfathered.json](docs/benchmarks/preregistrations-grandfathered.json) that wasn't
  in the repository when that list was first committed, so a new plan can't be grandfathered. The 16 existing files the
  wider match finds are added to the list.

## [0.10.259] - 2026-11-19

- [docs/benchmarks/2026-11-19-cat40-hard-old-build-control-preregistration.md](docs/benchmarks/2026-11-19-cat40-hard-old-build-control-preregistration.md)
  preregisters an old-build control for the hard company questions. It runs gbrain `09d21554d` on the two new worlds of
  the newest-release re-measure and decides whether the smaller lead is a gbrain regression.

### The sharing test checks pages in an archived source

- [test/eval/sharing-contract.test.ts](test/eval/sharing-contract.test.ts) adds two pages in an archived source, one public and one `visibility: private`, and gives every token a grant that names that source. Only the owner's own callers may read them, and no other caller ever does, by any read path. gbrain v0.60.744.0 (#9795) keeps them hidden, so on an older build the test leaves these two items out and says why.
- One scenario was named as if a member joined "over the admin path", but it calls gbrain's `addMember` library function with no hook. It's now named "…joins by the addMember library call, no hook". A new scenario adds the member through gbrain's real owner admin route, `POST /admin/api/access/members`, which re-scopes the conversation archive before the member can read it. It also needs v0.60.744.0 or later.

### Score a gbrain build that reads several pages in one call

- [eval/runner/multi-evidence/ship-bar.ts](eval/runner/multi-evidence/ship-bar.ts) compares two multi-evidence dev-loop
  runs of the same Cat 40 items and agents, one on gbrain's newest release and one on a build whose `get_page` takes
  `slugs`, and checks the four-part ship bar for that build. The bar asks how many cells that need two or more pages
  use `slugs`, how much less tool-result text each cell receives, whether correct answers drop by more than 15
  points, and whether the sharing-contract test passes with `slugs`. Each number is paired by item and agent and comes
  with a 95% bootstrap interval over items. Only base-arm cells are compared.
- The dev loop's `--slots-from <ref>` builds the Cat 40 brains with one commit and runs the build under test on them, so
  two builds that change only how pages are read run on identical brains. `--cat40-slots` sets how many brains run at
  once. Each agent row now records the characters of every tool result it received, its `slugs` reads, the ones that
  read two or more pages, and results that listed pages under `omitted`; a batch read counts as opening only the pages
  it delivered.
- [test/eval/sharing-contract.test.ts](test/eval/sharing-contract.test.ts) also reads every page through a `get_page`
  batch that asks for it first and then for every other page, scoped and unscoped, on any build that has `slugs`. Those
  reads answer to the same contract as a single `get_page`, and any page the batch returns, first or later, that the
  same caller can't read on its own fails the test.

- The multi-page read ship check ([eval/runner/multi-evidence/ship-bar.ts](eval/runner/multi-evidence/ship-bar.ts)) now measures the restated bar: page-read text (every `get_page` result, single or batch) per cell falls by at least 15% and total tool-result text doesn't grow, both paired with 95% intervals. It refuses a sharing-contract file that didn't run on the candidate's commit from a clean checkout or that skipped a scenario, and it refuses a comparison whose paired cells differ in gold pages, turn cap or setup. [test/eval/sharing-contract.test.ts](test/eval/sharing-contract.test.ts) now records the gbrain commit, tree state and scenario list in the file it writes, and each dev-loop row records its page-read characters and a setup digest.

### Tests run against gbrain v0.60.743.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.733.0 (`6ce7195b4`) to v0.60.743.0
  (`16124807c`), gbrain's newest release on 2026-11-19, 10 releases and 101 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- [test/eval/sharing-contract.test.ts](test/eval/sharing-contract.test.ts) now runs its 12 scenarios in CI instead of
  skipping, because the pin is past v0.60.738.0. Its `fetch` now refuses any host but `127.0.0.1`, and a scenario
  fails if it called `fetch` for another host.
- gbrain v0.60.743.0 ships a `src/core/rust-engine` folder, but its engine factory still doesn't construct a rust
  engine. So the rust arm refuses with `rust_kind_unsupported` instead of `rust_engine_not_in_build`, and the tests
  that run on the pinned build expect that reason.
  [eval/runner/engine-bench/perf.ts](eval/runner/engine-bench/perf.ts) now checks rust with the shared preflight before
  any work, so it still refuses with exit code 3. It no longer runs the PGLite arm first and then exits 1 when the rust
  child fails.

**You can now screen a day's commits for ones that may move a retrieval benchmark.**

### Added

- `scripts/retrieval-commit-screen.ts` reads a local git checkout of gbrain or gbrain-evals and tags every commit in a time window `yes`, `maybe` or `no`, with the files and search terms behind each tag, so you can tell which engine-bench or retrieval baselines need a rerun. It runs no `git fetch`, makes no GitHub API calls (in a partial clone, git 2.44 or newer also fetches no missing file contents) and changes no repository; the only file it writes is the `--json` path you give it.
- [The guide](scripts/retrieval-commit-screen.md) shows how to run the screen, the tagging rules and the known gaps, and `docs/README.md` links it.
- A change to `eval/runner/eval-engine.ts` or `eval/runner/gbrain-under-test.ts` counts as shared harness, since engine-bench imports both.

## [0.10.258] - 2026-11-19

- Preregistration for re-measuring the two BEAM-10M rows on gbrain's newest release: arms P, A0 and the whole system on the sealed BEAM-10M set, paired on claude-opus-5-5 with F6 and Q1, with a judge check before any number counts ([preregistration](docs/benchmarks/2026-11-19-beam10m-newest-preregistration.md)).

Changing-facts confirmation preregistration (BG1-C) ([docs/benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md](docs/benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md)). It fixes, before anything is spent, how gbrain's newest release at launch is compared with the memory-bank and extract-first servers on 40 newly minted, sealed BG1 worlds from slots never minted before: four paired comparisons (what is true now and questions about the past, against each server) with Holm's correction, BG1's readers and judges with gpt-6.2-sol as the live GPT reader, a new judge check on public answers, the smallest differences each comparison can detect, and what is published for a lead, a partial lead, a tie and a loss.

The preregistration order check now covers the changing-facts battleground's (BG1) results ([docs/benchmarks/preregistrations.d/changing-facts-battleground.json](docs/benchmarks/preregistrations.d/changing-facts-battleground.json)). Its registry entry named results paths that no file has ever had, so the check matched nothing; it now names the published results page and its folder, and confirms both were committed after the preregistration.

- The duplicate-people bench can now score company auto-link rules on development families where the world changes. They cover a firm renamed and moved between sources, a firm renamed into a namesake, a pair a user rejected before one side moved or was renamed, two companies sharing one LinkedIn page, and a subsidiary on its parent's root domain. `bun eval/runner/person-dedupe.ts --company-autolink` adds the table on the dev seed only. It scores rule d3 (an own-site domain or LinkedIn page plus the same name, or initials, with "L.L.C." read as "LLC") and arms baseline, a, b, c, d1 and d2 with a contract stand-in, not gbrain, and it reports rejected pairs re-proposed or re-linked under three rejection memories and the links an older pass would install. Without the flag the bench and the entity-dedupe head-to-head world are unchanged, and [a test](test/eval/company-autolink.test.ts) pins their hashes. Code is in [company-autolink.ts](eval/runner/company-autolink.ts) and [company-dedupe-v-gen.ts](eval/generators/company-dedupe-v-gen.ts).

### A keyless test of who can read what when a brain's sharing changes

- [test/eval/sharing-contract.test.ts](test/eval/sharing-contract.test.ts) builds synthetic brains, turns each one shared
  in every way gbrain has (declaring `brain.audience shared`, adding or enabling a second member, `gbrain access serves
  several`, three MCP clients in 30 days, setting an owner on a shared brain), turns one back to personal, and archives
  and restores a conversation source. Before and after each change it reads public and private pages, a page kept to the
  owner, a page in an owner-only source, a conversation archived while the brain was personal, and public and private
  facts, as the local CLI, the owner's token, OAuth client and stdio server, another member, a token bound to nobody and a
  caller with no token, through `get_page`, `search`, `query`, `list_pages` and `recall`. It fails when one of the
  owner's callers loses a read or anyone else gains one that gbrain's access guide doesn't allow. It makes no model calls
  and needs no keys. It needs gbrain v0.60.738.0 or later, so on the current pin (v0.60.733.0) it skips with that
  reason and starts running in CI at the next pin move.

Hard company questions preregistration, newest build ([docs/benchmarks/2026-11-19-cat40-hard-newest-preregistration.md](docs/benchmarks/2026-11-19-cat40-hard-newest-preregistration.md)). It fixes, before any paid run, how gbrain's newest release is measured against an agent that reads plain files with grep on two fresh public-generator worlds (seeds 20261141 and 20263151), with claude-opus-5-5 and gpt-6.2-sol pooled and particle-1 beside them, the detectable differences, the thresholds at which the published lead holds, drops or rises, H4 reported as its own family, and what each outcome changes in README and for gbrain's maintainers.

Release notes no longer state spend, cost totals or caps. A new test (`test/eval/changelog-no-spend.test.ts`) fails any changelog fragment, or any CHANGELOG.md section released after v0.10.257, that states a dollar amount or a cap figure, and the changing-facts confirmation entry drops its cost figure.

BEAM-500K "no evidence found" preregistration ([docs/benchmarks/2026-11-19-beam500k-no-evidence-line-preregistration.md](docs/benchmarks/2026-11-19-beam500k-no-evidence-line-preregistration.md)). It fixes, before any paid run, how often claude-opus-5-5, particle-1 and gpt-6.2-sol make up answers to BEAM-500K's 22 unanswerable public dev questions at gbrain's newest release, how much a perfect line saying gbrain found no evidence cuts that (detectable at about 13 points pooled, and "materially" means at least the larger of 13 points and half the before rate), what the same line costs on the 198 answerable questions when it is a false alarm, and what each outcome changes for gbrain's maintainers.

- The duplicate-finder head-to-head's `ext-temporal-graph` shim sends no reasoning effort to gpt-6.2-sol. At 0.31.2 the system's OpenAI client defaults to effort `none` for gpt-6 models, which gpt-6.2-sol rejects with a 400, so the shim sets the client's reasoning to None, its documented pass-through, and the model runs at its API default. Recorded in [the bundle's deviations](docs/comparison-systems/ext-temporal-graph/entity-h2h/capability.json).

**The concept-recall bench (cat13) can now run its gbrain arm on PGLite, Postgres or gbrain's Rust engine, and time each query.**

### Added

- `GBRAIN_EVAL_ENGINE=pglite|postgres|rust` picks the storage engine for cat13's gbrain arm. Without it the arm keeps its in-memory PGLite brain. Postgres needs `--pg-url` or `LIFECYCLE_PG_URL` and gets a scratch database per run. The receipt records only whether the Postgres server was local (`postgres_server: loopback|remote`), never its host.
- Before any paid request, the run stops with exit 69 and writes a skipped receipt when Postgres has no URL, cannot make a scratch database or lacks pgvector, or when the Rust engine is missing from the gbrain build or its addon does not load. The receipt keeps only the reason code; the server's error text goes to stderr. A Rust engine that loads but refuses a later step still fails the run as before.
- `--embed-cache <sqlite>` lets every engine search the same cached vectors. The receipt records the cache's file name and hit counts.
- Each per-query row records `latency_ms`.
- `--warm-passes N` (0 to 10) runs the same probes again on the same brain after the scored pass, timed but not scored, so a receipt reports first-pass and repeat-pass latency apart. Warm-pass spend is recorded apart from the first pass, the run's cost estimate scales with the number of passes, and a budget-ledger refusal during a warm pass stops the run.

### Fixed

- The Rust engine's init step now receives `GBRAIN_RUST_ENGINE_ADDON`, so a locally built addon loads.
- An adapter's scratch Postgres database or Rust temp directory is removed even when scoring throws.

## [0.10.257] - 2026-11-18

- The duplicate-finder head-to-head can now run each memory system's tuned and tuning configurations, as its
  preregistration (docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md, "Arms" and "Budget") and its
  Amendment 2 of 2026-11-18 require. Amendment 2 fixes the tuning grids and how the tuned setting is chosen. It is
  committed on the head-to-head's results branch and reaches main with the results, so the copy on main still lists no
  amendments. Each bundle's `capability.json` records the dedupe knob its own docs offer at the pinned release, with
  links, and a grid of at most 4 settings: `ext-memory-bank` its entity merge floor (0.4 to 0.7 against the 0.3
  default) and `ext-graph-pipeline` its entity-consolidation similarity threshold (0.70 to 1.00 against 0.85).
  `ext-temporal-graph` and `ext-extract-first` have no documented dedupe setting, so their tuned cell is their default
  cell, with the source lines recorded.
- A memory cell's `--config` is `default`, `tuning:<setting>` (a grid setting, or `default` for the baseline) or
  `tuned --choice FILE`. The cell records the exact settings, the Ubicloud launcher starts the stack from them
  (`run.ts stack-env`), each shim reports them under `GET /health`, and the runner refuses a stack that reports
  anything else (`STACK_CONFIG_MISMATCH`). A tuning cell runs only on the held-out seed at 5 per family and a tuned
  cell never on it (`TUNING_SEED`, checked by the launcher too, before any VM starts).
- `run.ts choose` applies Amendment 2's rule with no operator pick: from the held-out slice runs of default and every
  grid setting, the lowest automatic false-merge rate (people and companies combined) among settings whose must-link
  recall is at most 5 points below default's, compared exactly; ties go to the setting nearest default, then higher
  recall, then grid order. A tuned cell needs that record (`TUNING_CHOICE`). When the rule keeps default, or the
  system has no documented setting, a tuned run refuses with `TUNED_IS_DEFAULT` and nothing runs.
- `run.ts dry-run` prices tuning only for systems with a documented setting, as default plus each grid setting on the
  held-out slice and then one tuned run on the scored world.

## [0.10.256] - 2026-11-18

- The duplicate-finder head-to-head now runs each memory system at its newest release, as its preregistration
  (docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md) asks: `ext-temporal-graph` 0.31.2,
  `ext-graph-pipeline` 1.6.8 and `ext-memory-bank` 1.2.1 (server image pinned by digest, client from its own lock;
  `ext-extract-first` was already newest). Each bundle under `docs/comparison-systems/<kind>/entity-h2h/` now builds
  from its own lock, so the scoreboard bundles beside it are unchanged. Two upstream changes needed a bundle edit: the
  `ext-graph-pipeline` release moved three result helpers the pinned adapter imports, so its entity-h2h entry point
  maps them back, and the `ext-memory-bank` image no longer ships the old default reranker, so its env file names the
  new default. `run.ts dry-run` prints each memory system's pinned release and lock, and a test checks every lock hash
  against its capability record.
- The gbrain cell of that head-to-head no longer changes the world folder. It imports a copy under its `--output`
  folder, because `gbrain import` rewrites frontmatter and a later `run.ts score` on the same world refused every page.
  It also declares the person pages' `external_id` to gbrain's duplicate finder, which treats an id field as a key only
  when the active schema pack lists it in the person type's `identity_keys`: the cell forks the active pack, declares
  the field, activates the fork, records the pack identity in `cell.json`, and refuses with `SCHEMA_PACK_INACTIVE` when
  gbrain does not report the fork active. Company pages carry no declared id, so the company type declares none.

## [0.10.255] - 2026-11-18

- The secrets check that runs before a push now accepts two harmless values from the duplicate-finder head-to-head
  harness: the memory-bank bundle's internal docker-network Postgres URL in that bundle's compose files (the same dummy
  password its compose file on main already carries), and the sentinel key value `must-not-reach-gbrain` in
  `test/eval/entity-h2h-cells.test.ts`. Each entry matches only that exact value, ending at a quote, space or line end,
  so any other password, host, database or key at those paths, or text appended to either value, is still flagged.

- The entity-dedupe head-to-head now has its runner, `bun eval/runner/entity-h2h/run.ts`, built to the preregistration (docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md). It writes the worlds, holds labels and tuning to the held-out seed 20261118, and drives gbrain, Splink, dedupe, Zingg, the four memory systems and the language-model matcher (frozen blocker, keys on more than 50 pages dropped and listed). It scores every system's neutral output by one rule, and `dry-run` prints each system's pages, pairs, projected cost and stop with no call made. Memory-system cells follow "Spend and safety": a ledger stop, a pause check at 345 pages, reconcile before any restart or continue (refused as `LEDGER_UNRECONCILED` otherwise), one restart from page one, then "failed (infrastructure)". They run detached on Ubicloud through eval/runner/entity-h2h/ubicloud/run.sh, inside the 464 and 208 vCPU lines. Refusals share one format and exit code (eval/runner/runner-refusal.ts), which eval/runner/person-dedupe.ts now uses too. Memory systems run their default configuration only, until a tuned setting reaches their stacks.

## [0.10.254] - 2026-11-18

- Add five cases where namesakes, coworkers or a founder and their firm can share one account identifier. The [duplicate-finder benchmark](docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md) now varies LinkedIn paths and GitHub logins by seed and generator version, while version 1 still reproduces the published development receipt.

- The agent guides (AGENTS.md, CLAUDE.md and eval/CONTRIBUTING.md) name `gpt-6.2-sol` as the newest frontier GPT that model-comparison runs test, now that OpenAI's API serves it. Results measured on `gpt-6.1-sol`, and judges a protocol fixes to it, keep that name. The runner's frontier-reader list and price table still name `gpt-6.1-sol` until the first run on `gpt-6.2-sol` moves them.

## [0.10.253] - 2026-11-18

entity-dedupe head-to-head preregistration ([docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md](docs/benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md)). It fixes, before any counted run, how often gbrain's duplicate finder under its chosen automatic rule, three classic matchers (Splink, dedupe, Zingg), four memory systems named by kind and a language-model matcher on claude-opus-5-5, gpt-6.2-sol and particle-1 join different people or different companies on one synthetic world of hard cases, and what each result changes: whether automatic linking stays on, what the confirm list shows, and whether gbrain adopts a better matching method. Families where different people share an exclusive id are added before the freeze, and the counted seed is published only as a commitment until the results.

### The duplicate-people bench also checks companies

- `person-dedupe` now writes company pages beside the people: 12 families of same-name companies in different places or industries, parents and subsidiaries, rebrands, legal suffixes and abbreviations, a holding group on one domain, a company with several domains, and acquisitions. Every arm is scored for people, companies and both, so the false-merge rate is reported for each type ([report](docs/benchmarks/2026-11-17-person-dedupe.md)).

### Scoring a real duplicate finder fails loudly on a stale or partial world

- `person-dedupe --write-world` refuses a folder that already has files, so a new world never mixes with pages left from an earlier one.
- Scoring a finder's output now needs `--finder-imports`, the `gbrain import --json` summaries, and fails unless every page of every source was imported, because a finder that never saw a page can't link it and would score as safe ([report](docs/benchmarks/2026-11-17-person-dedupe.md)).
- The confirm list is now read from the finder's own `contact_key_only` mark, so the bench scores the list an owner actually sees. The stand-in's published numbers are unchanged.

## [0.10.252] - 2026-11-18

README's results tables now say which direction is better on every row whose direction wasn't plain. The permission row
says it counts leaks of finance-only text that the agent's user isn't allowed to see, fewer is better, and its headline
reads "100 → 0 leaking runs". No number changed ([README](README.md#current-results)).

## [0.10.251] - 2026-11-18

### Engine-bench's launcher logs and resumed runs are more robust

- `launch-log.ts` now forwards Ctrl-C and termination signals to the command it runs, keeps standard output and error
  lines whole, keeps characters split across reads intact, logs a command that cannot start, replaces passwords in URLs,
  and leaves four-part version numbers ending in .0 (such as 1.97.0.0) alone while still replacing IP addresses,
  including all-numeric IPv6 ones.
- A LongMemEval-S run resumed from a stream written before the keyword arm changed no longer reuses those rows.
- The correctness stage treats a run whose receipt names no loaded gbrain commit, or a stage with no build commit, as an
  error.
- The [results page](docs/benchmarks/2026-11-17-engine-bench.md) notes that the keyword arm's 84.4% may read slightly
  higher than `gbrain search` would give, and that its reproduce commands run the current keyword arm.

### Engine-bench's keyword arm searches as gbrain does, and runs record the gbrain commit they loaded

- The LongMemEval-S keyword arm now runs gbrain's own search on a brain with no embedding provider, which falls back to
  passages holding any of the question's words. It used to call the engine's all-words keyword search, which returned
  nothing on 82 of 102 questions. Rerun at gbrain v0.60.737.0, both engines return the same full top 5 on 102 of 102
  questions, with recall_all@5 of 84.4%. The [results page](docs/benchmarks/2026-11-17-engine-bench.md) and a dated
  amendment to the [preregistration](docs/benchmarks/2026-11-17-engine-bench-preregistration.md#amendments) record the
  change, and the superseded first-run numbers stay on the page.
- Agreement in the LongMemEval-S report now counts the questions where every engine returned nothing.
- The correctness stage records the gbrain commit each check's runner loaded, and marks a run as an error when it
  differs from the stage's build.
- `bun eval/runner/engine-bench/launch-log.ts --out <log> -- <command>` writes a launcher's log with Ubicloud VM names,
  IP addresses and machine paths replaced; the two published 100,000-page launcher logs are rewritten the same way.

### A bench for how often duplicate-people finders link different people

- A new keyless bench, `person-dedupe`, measures how often a duplicate-people finder links two different people:
  namesakes at one company, behind a shared team or family address, across sources, with Jr suffixes and lookalike
  names, plus the same person written many ways. It scores reference matchers and a stand-in for gbrain's documented
  finder today, and scores `gbrain dedupe --preview --json` output from a file once the finder ships. First result: a
  shared email plus the same name links different people when the email is a role or household address
  ([report](docs/benchmarks/2026-11-17-person-dedupe.md)).

The README's results table top-aligns every cell, opens each gbrain cell with a large headline of how far gbrain is
ahead, level or behind, and moves each row's gbrain commit and report into small type under its description; no number
changed ([README.md](README.md#current-results)). `scripts/check-links.py` also checks `href` links in Markdown files.

## [0.10.250] - 2026-11-17

engine-bench baseline ([docs/benchmarks/2026-11-17-engine-bench.md](docs/benchmarks/2026-11-17-engine-bench.md)): development runs of gbrain on PGLite and Postgres at v0.60.734.0 and v0.60.735.0. Both engines pass the five keyless correctness checks they can both run with identical counts (Postgres also passes the sixth, which only it can run), 301 of 302 CLI, MCP and markdown outputs are byte-identical (the exception is `stale` in `gbrain search --json`), and LongMemEval-S retrieval returns the same top 5 on 102 of 102 questions. At 16 concurrent clients PGLite serves 0.05x Postgres's reads, and PGLite's import slows from 27.7 to 1.5 pages per second by 45,000 pages while Postgres slows only from 28.4 to 23. The Rust engine is not measured yet.

### Reviewers leave out engine-bench's bulkiest raw receipts

- Code review before merge now leaves out each engine-bench correctness runner's raw
  `correctness/work/*/receipt.json` and the 10,000-page speed receipt (`speed/*speed-*-10000.json`), in any dated
  `docs/benchmarks/*-engine-bench/` folder. They hold every probe and paired query and are too large for a reviewer to
  read. The results page, the correctness summary, the LongMemEval rows, the 100,000-page speed receipt and every log
  stay in review, and the check of each published number against its raw data still reads the excluded files.

### Engine-bench receipts are written without machine paths

- Engine-bench's four runners (`correctness`, `surface-parity`, `lme-recall` and `perf`) now write their published JSON
  with checkout, home and temp paths rewritten, and with Capy scratch paths written as `<work>/`, as other runners'
  receipts already are. Before this, their receipts carried paths such as `/home/<user>/...`, which the committed-receipt
  check refuses, so they had to be cleaned by hand before publication.

### The secrets check accepts N6's expired-token description in engine-bench correctness receipts

- The secrets check that runs before a push now accepts N6's prose description of its expired-token probe in the
  N6-over-HTTP Postgres receipt that engine-bench's correctness stage writes, at
  `docs/benchmarks/*/correctness/work/n6-http-postgres/receipt.json`. It is the same allowlist entry, with the same
  pattern, that already covered counted `n6pg` receipts; only that one path was added, so any other value there is
  still checked.

## [0.10.249] - 2026-11-17

Recorded commands and logs now mask any password a connection URL or a `password=` setting carries, including percent-encoded passwords, passwords or user names holding a `'`, quoted `password=` values, and malformed passwords with a raw `@`, `:` or `/`. One helper, `redactUrlPasswords` in `eval/runner/hermetic-env.ts`, now serves the lifecycle slice's operator log (used by N1 and the other lifecycle runners) and the engine-bench speed receipt. Before, each kept its own pattern that missed those shapes. Tests in `test/eval/redact-url-passwords.test.ts`.

## [0.10.248] - 2026-11-17

engine-bench gains a correctness stage (`bun eval/runner/engine-bench/correctness.ts`). It runs the keyless gate runners N1, N5, N6 (in process and over HTTP), N12 and N14 once per storage engine, through one shared local pgvector container, and writes one JSON receipt. A check passes on the Rust engine when its verdict is pass and every safety count (stale values served, leaks, lost writes, forgotten claims still served, bytes lost and so on, listed per runner in the file) equals the count on PGLite and Postgres. A count the TypeScript engines themselves get wrong is reported as a gbrain finding, and Rust must then be no worse than the better of the two. Checks that need raw SQL are carried as not applicable with their reason, a runner that cannot run an engine is reported as refused, never as a failure, and without a Rust arm the stage still reports any PGLite and Postgres difference. On gbrain v0.60.735.0, PGLite and Postgres pass every check with identical counts (N6 over HTTP runs on Postgres only), and Rust is refused because the build does not carry it yet. Tests in `test/eval/engine-bench-correctness.test.ts`.

The keyless gate runners N1, N5, N6 (in process), N12 and N14 can now run on one chosen engine: set `GBRAIN_EVAL_ENGINE=pglite`, `postgres` or `rust`, and the receipt records the `engine` and a `not_applicable` list of checks that need raw SQL, which the planned Rust engine refuses (they count as neither pass nor fail). With the variable unset, every runner and its receipt are unchanged. A runner whose requested engine is unavailable, such as Rust today, exits with code 69 and writes no receipt, so engine-bench can tell a refusal from a failure. `n6-postgres-http.ts` accepts only `postgres` and says why PGLite and Rust over HTTP need a rewrite. Helpers are in `eval/runner/eval-engine.ts`; tests in `test/eval/eval-engine-gate-runners.test.ts`.

engine-bench, an independent check of whether gbrain's Rust storage engine works like PGLite and Postgres. `eval/runner/eval-engine.ts` opens a gbrain engine of a chosen kind (`pglite`, `postgres` or `rust`) for any runner, and refuses Rust with a stated reason while the gbrain build under test does not carry it or its native addon is missing or mismatched (`rust_engine_addon_missing`, `rust_engine_addon_mismatch`). A Rust brain is created the way a user creates one, with `gbrain init --migrate-only` on a rust config, because the Rust engine refuses `initSchema()`. The speed stage (`bun eval/runner/engine-bench/perf.ts`) imports a seeded synthetic corpus through gbrain's own import path with a local seeded embedder and times reads, writes, searches, graph walks, throughput at 1, 4 and 16 clients, cold start, import rate and memory, pairing each query across engines and reading its margins from the preregistration. The answers stage (`bun eval/runner/engine-bench/lme-recall.ts`) runs LongMemEval-S retrieval per engine (keyword keyless, vector and hybrid from a filled embedding cache that fails on a miss) and reports recall_all@5, the paired difference with its interval and the share of identical top-5 lists; it splits across workers with `--worker-id/--total-workers` and resumes from NDJSON. Every engine-bench stage now runs either as a development run (`--dev`) or as a counted run that needs `--prereg <committed preregistration>`, attests it, refuses a load average above 2 and writes the attestation into its receipt (`eval/runner/engine-bench/counted.ts`). `scripts/ubicloud/engine-bench-setup.sh` prepares a benchmark VM. Tests in `test/eval/eval-engine.test.ts`, `test/eval/engine-bench-perf.test.ts` and `test/eval/engine-bench-counted.test.ts`.

The answers stage now scores a Rust error on a question the other engine answered as a miss inside the paired interval and lists it under `rust_errors`, and each comparison with Rust carries a `rust_verdict`: fail on any such error or a 95% lower bound of Rust minus the other engine below -0.02 (`RUST_RECALL_MARGIN`), so timeouts can no longer leave an arm passing on the questions Rust did finish. Tests in `test/eval/engine-bench-lme-recall.test.ts`.

Review fixes: a failed fill-cache embed call now stops every worker before the paid-request guard is removed; `perf.ts --postgres-url` measures in a scratch database it creates and drops on that server instead of the supplied database, and the speed receipt records the command with connection passwords replaced by `***`; the correctness stage deletes a check's old `receipt.json` before each run so a reused `--work-dir` cannot lend a stale result; N14 on Rust creates its brain with `gbrain init --migrate-only` and no longer calls `initSchema()`.

On resume and in aggregate, a Rust error on a question is never replaced by a later clean row, so an intermittent Rust error cannot be retried away.

engine-bench gains a surface parity check (`bun eval/runner/engine-bench/surface-parity.ts`). The same 65-page corpus and 54-step script run through each storage engine, and the CLI JSON, MCP tool results and markdown must come out byte-identical. The only masks are a listed set for values that change on every run (timestamps, random ids, durations, search stage timings, temp paths), each counted per engine. It runs keyless and writes one versioned JSON receipt. The Rust engine is reported as refused, with the reason, until a gbrain build carries it. An operation that only Rust refuses with gbrain's `engine_capability_missing` is counted as `refused`, a named gap that is never a pass. On gbrain v0.60.734.0, PGLite and Postgres match on 301 of 302 compared outputs. The one difference is the `stale` flag in `gbrain search --json`: PGLite marks a hit stale when its page has timeline entries newer than the page, and Postgres always reports `false`.

## [0.10.247] - 2026-11-17

The G6 out-of-view harness now counts a gold page as out of view only when gbrain answers `page_not_found`, the answer it gives a caller a page is hidden from. Any other failed check before an episode, such as a database lock timeout, makes that episode a `harness_error` row instead of silently marking a readable page as hidden.

## [0.10.246] - 2026-11-17

### The secrets check accepts episode ids in published correction records

- The secrets check that runs before a push now accepts G6 episode ids such as `g6:particle-1:oov-7-p012:local:1` in the
  `key` fields of correction records under `docs/benchmarks/predictive-measures/`. The entry covers only values shaped
  like an episode id in `correction-*.json` files there, so any other value is still checked.

engine-bench preregistration ([docs/benchmarks/2026-11-17-engine-bench-preregistration.md](docs/benchmarks/2026-11-17-engine-bench-preregistration.md)). Phase 1 asks whether gbrain's Rust storage engine works like PGLite and Postgres at a named build: the same correctness counts on six keyless checks, the same CLI JSON, MCP and markdown bytes, and LongMemEval-S recall_all@5 within two points, with a verdict of works, works with named gaps, or doesn't work yet. It runs when gbrain's maintainers name a build that serves import and search and passes gbrain's parity suite, with no deadline. Phase 2, speed for the default-on decision, keeps its margins and is marked not yet run.

Corrected three G6 local episodes in the [predictive measures results](docs/benchmarks/2026-11-10-predictive-measures.md#correction-2026-11-17) that were scored as answering without their gold pages because the harness checked two pages at the same time. Rescored from the committed log, G6 local success is 100% for Claude Opus 5.5 (was 99.5%) and 98.0% for particle-1 (was 97.0%), and the local Opus − particle-1 difference is +2.0 points (was +2.5), still no measurable difference. No verdict changes ([corrections](docs/corrections.md)).

## [0.10.245] - 2026-11-17

The G6 out-of-view harness now checks each gold page one at a time before an episode starts. A local caller's check is its own `gbrain call` process on a brain that allows one process at a time, so two checks at once could fail the second and wrongly mark a readable page as out of view. That made `test/eval/predictive-g6.test.ts` fail now and then in CI.

## [0.10.244] - 2026-11-17

Every result in README's comparison table now names a measured no-gbrain number, run on the same tasks with the same reader and judge ([baselines](docs/benchmarks/2026-11-17-readme-baselines/README.md)). gbrain beats plain Postgres hybrid search on LongMemEval recall and answers, attendance and attacker claims, and beats a plain prompt on contradiction finding for cheaper models and on memory pages. It is level with the whole history in the prompt on 500 LongMemEval questions, with BM25 on reworded relationship questions, with plain hybrid on PrecisionMemBench and quoted messages, and on timeline extraction.

Code review now leaves out the raw run data of the README baselines (`docs/benchmarks/2026-11-17-readme-baselines/`: JSON, NDJSON, CSV and compressed receipts, about 12.3 MB). With it in, #474's review diff is 12.8 MB, over the review's 2 MB limit, so its review cannot run; the files stay in the repository, the write-ups and code stay in review, and CI's receipt tests still read every receipt.

## [0.10.243] - 2026-11-17

### The nightly check reads gbrain's stable release from its tag at launch

- **What changed.** `--ref stable` in [the nightly gbrain check](docs/nightly.md) now runs the commit that gbrain's
  `stable` tag points to when the night starts, read from the gbrain clone's remote with `git ls-remote` and fetched
  if the clone lacks it. Before, the commit was written into `eval/runner/nightly/run.ts` (v0.60.717.0) and had to be
  bumped by hand each time the tag moved; on 2026-11-17 the tag pointed to v0.60.733.0.
- **Where it fails.** A night whose remote can't be reached, has no `stable` tag or can't serve the commit doesn't
  start: the runner exits 1 with the reason. It never falls back to an older commit or to the clone's own `stable` tag,
  which a plain `git fetch` doesn't move.
- **What it records.** `night.json` gains a `stable` field with the remote, the tag object when the tag is annotated,
  and when it was read. The stable night's report names them under its title, and master's section against stable now
  names the stable commit and its version. `--resume` keeps the commit the night started on.

## [0.10.242] - 2026-11-17

- **BG1 dev loop: 17 more public dev worlds, as a list of their own.** `bg1-dev-04` to `bg1-dev-20` join stage 1's three dev worlds, from public seeds like them, with their plans and gold under `eval/data/changing-facts-v1/dev/worlds` and template fixtures for keyless tests. They are planned with the gold-audit fixes the sealed worlds carry (a retraction always says the plan is not happening, and no history question asks about a slot with a change scheduled after the world end); stage 1's three, their files and `eval/decisions/splits/bg1-dev.json` are unchanged, and a bg1-dev load with no world list still reads only the three. `eval/custody/bg1/mint.sh --dev --worlds <ids>` renders the extra worlds. `bun eval/runner/bg1/dev-loop.ts run --worlds extra` (or `dev20`, or ids) scores gbrain on them; `run --system ext-memory-bank` or `ext-extract-first` runs a comparator's stage 1 cell on extra worlds, on the wall clock within 14 days of the world end as stage 1 ran them, and `baselines --extra <memory-bank run>,<extract-first run>` turns those runs into a second comparator cache that `score` reads beside stage 1's. `why --extra` puts the comparators' contexts beside gbrain's on the extra worlds. `run` now refuses a world listed twice and checks `--vm-size` before it writes anything.

### Code review skips the generated data of BG1's 17 extra dev worlds

- **What changed.** The code review that runs before a pull request is marked ready now leaves out the generated plans,
  questions and template fixtures of BG1's extra dev worlds, `bg1-dev-04` to `bg1-dev-20`, under
  `eval/data/changing-facts-v1/dev/worlds` and `eval/data/changing-facts-v1/fixtures/worlds`: about 6.8 MB of JSON that
  `eval/generators/changing-facts-gen.ts` writes. With them in, the pull request that adds those worlds has a 7.4 MB review
  diff, over the review's 2 MB limit, so no reviewer could read it.
- **What stays the same.** The files stay in the repository, the generator that writes them and its `check` are still
  reviewed, and so is the comparator cache scored on them. Stage 1's three dev worlds, `bg1-dev-01` to `bg1-dev-03`, keep
  their plans and questions in review. No score or verdict changes.

README's results table now holds only rows with a measured no-gbrain number, and each row names its own. The newer sealed company worlds show the same files with `grep` at 318 of 600 against gbrain's 382, and the sealed whole-conversation row shows the question alone at 40 of 200. Rows whose alternative is being measured, and checks of gbrain's own behaviour with nothing to compare against, have their own tables ([README](README.md#current-results)).

## [0.10.241] - 2026-11-17

- New multi-evidence dev loop (`bun eval/runner/multi-evidence/dev-loop.ts`): scores any gbrain build, by default the newest release, on 152 public or synthetic questions whose answer needs two or more pieces of evidence, and reports per item how much gold reached the model, what was cut, turns used against the agent's cap and whether the answer was right. Arms at twice the turn cap and with batch page reads separate "gbrain can't find it" from "the agent ran out of turns". See [eval/runner/multi-evidence/README.md](eval/runner/multi-evidence/README.md).

## [0.10.240] - 2026-11-17

### The Ubicloud runner keeps the shared vCPU lines and puts a lifetime on every VM

- `scripts/ubicloud/ubi-runner.sh` reads the project's usage before every VM it creates and refuses, before any create
  request, unless the project's VMs stay at or under 464 vCPUs and the caller's team (every owner tag with the same
  leading letters, the caller's own VMs included) at or under 208. A usage read that fails, or a VM size that names no
  vCPU count, refuses too. Creates from one machine take turns through that check, and `ubi-runner.sh room -s <size>`
  prints how many more VMs of a size fit, for launchers that start VMs from several machines.
  `UBI_QUOTA_WAIT=<seconds>` waits for room instead of refusing.
- Every VM's name now carries its lifetime, `-t<hours>` from `UBI_TTL_HOURS` (default 12), and every launch first
  destroys the caller's own VMs whose lifetime has ended (`ubi-runner.sh reap` does it on demand; `UBI_REAP=0` skips
  it), never another owner's. So a VM kept after a failed pull or a lost session, or left by a killed launcher, stops
  billing at its owner's next launch after its lifetime ends. `up`, `run`, `reap` and `room` refuse without
  `UBI_OWNER`.
- The SOTA loop's window launcher (`eval/runner/sota/ubicloud/run.sh`) launches again through this runner. It records
  each window in flight until its final pull lands, refuses the next launch and fails its teardown check while one is
  outstanding, printing the pull command, and `run.sh pull <window>` stops the window's command, brings the state
  back once it has exited and destroys the VM. It never reaps, so nothing destroys its VMs automatically: an expired
  one may hold a window's only ledger. While any of its VMs exists, expired or not, it refuses to launch, and it names
  each one past its lifetime with its age, so a person pulls it or destroys it by hand.

## [0.10.239] - 2026-11-17

### The secrets check accepts synthetic labels in published lifecycle and privacy receipts

- The secrets check that runs before a push now accepts two values it flagged in published receipts under
  `docs/benchmarks/*/counted/`: the lifecycle matrix's synthetic identity labels (`alice_maps`, `exachen_lang`,
  `frank_email`) and N6's sentence describing its expired-token probe. Each entry covers only that exact value in those
  receipt files, so any other value there is still checked.

### The keyless correctness checks hold at gbrain v0.60.733.0, and two numbers got worse

- **What changed.** [The November 16 keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md) reran the
  correctness checks that need no API key at gbrain's newest release, `6ce7195b4` (v0.60.733.0). Updates (388 of 388,
  never stale), `forget` (0 prohibited outputs), privacy on Postgres over real HTTP (155 of 155 cells, 0 leaks), dates
  (513 of 513), name resolution (0 wrong merges) and the lifecycle matrix's `forget` and remote-access contracts hold.
  README's rows for updates, `forget`, privacy and chat formats now name `6ce7195b4`; large pages keep `7a6bdd3`,
  because the 128 MiB PGLite slice passed the runner's memory ceiling on the rerun's host at both builds.
- **What got better.** `find-contradictions` with no `--source` now reads the latest stored run (bug N2-2, gbrain
  #6784), 4 more of the 15 retrieval failure shapes pass, and the search confidence grade separates answerable from
  unanswerable questions (100 of 120 answerable graded `moderate`, was 40).
- **What got worse.** Keyword-only recall on reworded one-hop relationship questions fell from 0.476 → 0.572 to 0.380 →
  0.511 (gbrain #7201), and a forwarded FYI email that forwards a question now opens an open loop (precision 53 of 56,
  was 53 of 53; gbrain #9246). README notes both.
- **Harness fixes.** N4 and the lifecycle matrix read `recall`'s quote-fenced facts through gbrain's own unquote, the
  lifecycle leak probes ignore a notice that repeats their own query, the lifecycle catch-up sweep passes `--yes` to a
  build whose `embed` asks for consent, the kept-run VM script runs the lifecycle matrix outside the checkout, the
  lifecycle and N5 runners keep VM paths out of their receipts, and N4 stops as a harness limit on a build that quotes
  facts without an unquote helper. No earlier receipt's numbers change.

## [0.10.238] - 2026-11-17

### Code review skips the keyless re-pin's raw run receipts

- **What changed.** The code review that runs before a pull request is marked ready now leaves out
  `docs/benchmarks/2026-11-16-w0-keyless-repin/counted/**`, the raw run output of the November 16 keyless re-pin: JSON
  receipts, text logs, tree listings and three generated Markdown summaries, about 10.9 MB of diff. With them in, that
  re-pin's results pull request has an 11.1 MB review diff, over the review's 2 MB limit, so no reviewer could read it.
- **What stays the same.** The files stay in the repository, and CI's receipt test still reads the JSON receipts. The
  results report, its preregistration and its repro and VM scripts are still reviewed. No score or verdict changes.

- **BG1 dev loop: score any gbrain build on the changing-facts classes in about an hour.** `bun eval/runner/bg1/dev-loop.ts run` runs gbrain's newest release tag (or any tag, branch or commit given with `--gbrain`) on BG1's three public dev worlds, read by Claude Opus 5.5 and graded by GPT-6 Astra, and prints accuracy, exposure and the gap to the memory-bank and extract-first servers for each class S1 to S8, with paired 95% intervals and the smallest change each class can show. The two servers' rows are cached from BG1 stage 1 (`eval/data/changing-facts-v1/dev/baselines/stage1-opus.json`), so a run pays only for gbrain. gbrain's container clock is pinned to the dev worlds' question day with libfaketime, so time-relative questions keep their meaning on any later date; sealed cells keep the 14-day wall-clock check. `why` lists every missed S1 and S5 to S8 question with gbrain's context and which needed values it held, beside each server's context. `run --overlay <gbrain key>=<value>`, repeatable, sets one of the six search keys on gbrain's arm (for example `search.evidence_date_header=true`) so two runs of one gbrain commit can compare a setting on and off; an unknown key, a bad value or a key gbrain's config does not list at that commit refuses before any VM starts, and the overlay is recorded in run.json, each cell's run-config, the score header and the why rows. `score --against` refuses two runs that differ in anything but their overlay and gbrain ref unless given `--allow-run-diff`. After its cell, each world's VM keeps gbrain's brain as it stood after the last question (`brain/gbrain-defaults.tar`) and lists every idle upkeep run gbrain logged, with its duration and outcome (`upkeep.ndjson`). Before launching, `run` destroys the launching owner's dev-loop VMs older than 7 hours, and after the run it lists any of its VMs still standing, with the commands to pull and destroy each, and exits 4. Its room check now counts the launching owner's own VMs against the crew's 208-vCPU line.

## [0.10.237] - 2026-11-16

### Changing-facts battleground: corrected exposure for withdrawn facts

- **Corrected.** [docs/benchmarks/2026-11-15-changing-facts-battleground-results.md](docs/benchmarks/2026-11-15-changing-facts-battleground-results.md)
  now says gbrain's contexts held the withdrawal for 85% of the withdrawn-fact (S5) questions, against 95% for the
  memory-bank server and 97% for the extract-first server. It first said 60% against 52% and 80%, and put gbrain's S5
  loss to the memory-bank server down to reading; with the corrected figures, gbrain's context held the withdrawal less
  often than both servers' by more than its S5 loss to each. The published count took a call-off anywhere in the
  context; the corrected one needs the entity, the withdrawn value and a call-off word in one sentence. Hybrid search's
  contexts held the right value for 20% of all questions, not 23%. The corrected figures sit in
  `exposure-correction.json` beside the unchanged `verdict.json`, and [docs/corrections.md](docs/corrections.md) lists
  the correction. No accuracy figure, interval or verdict changes.

### A re-pin needs a new row in the SkillOpt replay test only when gbrain's answers change

- **What changed.** `test/eval/skillopt-tool-calls.test.ts` replays GPT-6.1 Sol's 651 recorded SkillOpt calls and
  keeps the counts for each gbrain pin. A pin with no row of its own must now give the newest row's counts, instead of
  failing because it has no row, so a re-pin that changes nothing there passes as is. When gbrain changes the counts,
  the test still fails until the new pin gets its row. Two limits in [README.md](README.md) and two lines in
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md) name `6ce7195b4` (v0.60.733.0), where they were checked,
  instead of "the pin".
- **Why.** A daily re-pin should stay mechanical, and a claim checked at one commit shouldn't move to the next pin
  unchecked.

## [0.10.236] - 2026-11-16

### One page names the gbrain pin, and `bump` updates it

- **What changed.** [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) is now the only page that names the
  gbrain version and commit this repository installs. README, the hub pages in `docs/` and `eval/` and three runner
  READMEs link to it, and the docs index names gbrain-evals by `VERSION` instead of a stale v0.10.186.
  `bun eval/runner/gbrain-pin.ts bump` rewrites that page's pin line, adds the page's changelog entry and writes a
  `changelog.d` fragment, so a re-pin pull request is `package.json`, `bun.lock`, that page and the fragment. The page
  says its descriptions were last read against v0.60.733.0. `bump` also refuses to move to a lower version, and says
  so when restoring `node_modules` after a failed install fails too.
- **Checks.** `scripts/verify-documentation-refresh.py` checks the pin sentence on that page only, and
  `test/eval/docs-pin-claims.test.ts` fails when another page's current state names a commit or release in a
  sentence about what this repository installs.
- **Why.** gbrain tags several releases a day and this repository re-pins daily, so a re-pin should change one page,
  not sixteen.

## [0.10.235] - 2026-11-16

### Tests run against gbrain's newest release, and one command keeps the pin there

- **What changed.** `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.623.0 (`d253ec0ff`) to
  v0.60.733.0 (`6ce7195b4`), gbrain's newest release on 2026-11-16, 110 releases and 2,325 commits later.
  `bun eval/runner/gbrain-pin.ts bump` finds gbrain's newest release tag on master, moves the pin and `bun.lock` to
  it, and prints the commit range and gbrain's changelog in between; it exits 2 when that release is already pinned.
  [CLAUDE.md](CLAUDE.md#choose-the-gbrain-build) gains "Choose the gbrain build": every new run measures the newest
  release at launch, an experiment's build freezes once its counted runs start, and an older build runs only when the
  question is about it. `gbrain-cues` and `gbrain-reader` stay frozen at the experiments' pins.
- **What gbrain does now.** [README.md](README.md) and [docs/gbrain-under-test.md](docs/gbrain-under-test.md) describe
  the new pin: keyless search that finds pages holding most of a question's words, the conversation archive, brains for
  a company or for several people, two new opt-in ranking keys, and changes to agent tool reads, deletes and purges,
  idle upkeep and Postgres TLS. The hub pages name the new pin. No result was rerun, and every row keeps the commit it
  was measured at; the keyless correctness checks, Cats 37 to 39 included, pass at the new pin.
- **Harness fixes for the new pin.** The typecheck declares the `DOM.AsyncIterable` library, because gbrain now passes
  Bun's stdin stream where an async iterable is expected. The test preload also blanks `PPLX_API_KEY`, a Perplexity
  key gbrain now reads, so no test can reach that provider. The SkillOpt replay tests record the new pin's answers to
  GPT-6.1 Sol's recorded calls: all 38 graph calls read, and the 169 recorded-time page reads stop only because the
  test brain has no recorded page at that instant.
- **Why.** Every new run measures gbrain's newest release at the moment it starts, so results describe the gbrain
  people install today.

## [0.10.234] - 2026-11-16

### Merging this repository needs gstack 1.97.0.0 or later

- **What changed.** `.gstack/ship-policy.json` raises `min_gstack_version` from 1.96.0.0 to 1.97.0.0, so every gstack
  command that reads this repository's policy, `gstack-ship-queue land` included, needs 1.97.0.0 or later.
- **Why.** When main has moved past a pull request's merge base, land runs `bun run validate` and
  `bun eval/runner/prereg.ts` on the pull request merged onto main's tip, from its own process, which holds the merging
  account's GitHub token. On Linux, gstack 1.97.0.0 is the first release that stops those checks from reading land's
  environment through `/proc` and stops anything a check leaves running before land goes on, so a merge run with 1.96
  could expose that token to a check. A check can still read any other file the merging account can, so pass land
  `--allow-repo-commands` only for pull requests whose code you trust.

## [0.10.233] - 2026-11-16

### A pull request that is behind main merges only after checks on the merged result

- **What changed.** `.gstack/ship-policy.json` adds `land.merged_checks`: `bun run validate` and
  `bun eval/runner/prereg.ts`. When main has moved past a pull request's merge base, `gstack-ship-queue land` builds
  the pull request merged onto main's tip in a throwaway worktree, runs both checks there and merges only when both
  pass. A failure refuses the merge with `QUEUE_LAND_MERGED_CHECKS`. Land runs the checks only with
  `--allow-repo-commands`.
- **Why.** Before this, land merged a branch that was behind main with only a `STALE_BASE: warn` line, so a break that
  needs both sides, such as a new link to a page main has just renamed, could reach main without a check. The other
  way round, merging main into every stale branch and rerunning CI, needed a full CI run per merge.
- **Releases without `gh`.** [CLAUDE.md](CLAUDE.md) gives the release steps: `gstack-release-stamp open`, run with
  `gh` switched off, sets the next version, folds the entries into CHANGELOG.md and pushes `release/<version>`; the
  pull request is opened from that branch without `gh` and merges with `gstack-ship-queue land` at its green head.

## [0.10.232] - 2026-11-16

### Pull requests merge with gstack's own merge command, and changelog entries become files

- **What changed.** `.gstack/ship-policy.json` sets `merge: direct`, `changelog_fragments` (directory `changelog.d`)
  and `bump: patch`. From the next pull request on, a branch adds its changelog entry as `changelog.d/<branch-slug>.md`
  and leaves `VERSION`, the `version` in `package.json` and CHANGELOG.md alone. Each pull request merges at its own
  green head with `gstack-ship-queue land --pr <n> --pin <sha>`, and a release pull request from
  `gstack-release-stamp open` then sets the next version and folds the entries into CHANGELOG.md.
  [changelog.d/README.md](changelog.d/README.md) gives the entry format, and [CLAUDE.md](CLAUDE.md) the steps.
- **Why.** Two pull requests open at the same time no longer claim the same version or conflict on CHANGELOG.md,
  because neither writes a version.
- **Tests run in CI only.** `.gstack/pregate.json` declares a remote test gate that CI's verified run at the exact
  tree clears, so on a machine with fewer than 8 cores the check gstack runs before a push runs no tests locally and
  waits for CI instead.
- **Entry links are checked where they will land.** `scripts/check-links.py` checks a link in a `changelog.d/` entry
  from the repository root, because the release copies the entry into CHANGELOG.md unchanged. A link written as in
  CHANGELOG.md passes, and a `../` link, which would pass in the entry and then break the release, fails before merge.
- **A correction.** 0.10.228's entry said the gbrain team's numbers match ours to the digit. That holds for every
  recall and MRR figure; latency differed, because our machine was faster. The entry now says so.
- **What stays the same.** No score or verdict changes.

## [0.10.231] - 2026-11-16

### The nightly report compares refusals and errors per trial, so stable's single trial no longer raises false flags

- **What changed.** The nightly report's deterministic signals (refused tool calls, tool errors, harness errors, lost
  writes and failed smokes) compare the count per trial run, harness rows included, instead of the raw count. Each flag
  gives both nights' counts, trials and rates, for example "refusals rose from 1 in 25 trials (0.04 per trial) to 11 in
  75 trials (0.147 per trial)".
- **Why.** Since 0.10.224, Cat 40 world M's stable leg runs one trial per item while master runs three, so master's
  counts came from three times as many trials. On 2026-11-16 that flagged claude-opus-5-5's refusals as rising from 2 to
  5 against stable, when per trial they fell, from 0.08 (2 in 25) to 0.0667 (5 in 75). Re-running the report on that
  night's files drops that flag and keeps gpt-6.1-sol's (1 in 25 to 11 in 75).
- **What stays the same.** Nights that ran the same number of trials flag exactly as before. The pass-rate, strong-flip
  and cost rules are unchanged. [docs/nightly.md](docs/nightly.md) describes the rule.

## [0.10.230] - 2026-11-15

### Changing-facts battleground results

- **Results.** [docs/benchmarks/2026-11-15-changing-facts-battleground-results.md](docs/benchmarks/2026-11-15-changing-facts-battleground-results.md)
  and its `verdict.json` report the battleground preregistered in 0.10.185. On 30 sealed, made-up chat histories where
  facts change, gbrain is level with the memory-bank server (-0.4 points, 95% interval -2.4 to +1.5) and the
  extract-first server (-1.8, -3.9 to +0.3) on what is true now, ahead of the temporal-graph library (+20.9) and of
  plain hybrid search (+73.7), and behind both servers on questions about the past (-10.3 and -8.1). All 1,920 planned
  questions are in every comparison. README's "How gbrain compares" and the docs hub show the verdict.
- **Fixes the runs needed.** A 402 refusal names the provider that sent it, and renders no longer stop at bun's default
  fetch timeout. Before any counted run, the paid stages' lease, ledger, window and key checks were made to fail closed,
  each with a keyless test that fails without it.
- **Merging with main.** The second judge keeps main's one paid-window check for every cell, Q1 VMs receive
  `eval/runner/bg1/launch.ts`, and the battleground table sits below README's scoreboard block.

## [0.10.229] - 2026-11-15

### Code review skips the generated BG1 dev-world files

- **What changed.** The code review that runs before a pull request is marked ready now leaves out
  `eval/data/changing-facts-v1/dev/worlds/*/world.json`, the three generated dev worlds of the changing-facts
  battleground (about 3.6 MB of JSON). With them in, that battleground's results pull request has a 4.2 MB diff, over the
  review's 2 MB limit, so no reviewer could read it.
- **What stays the same.** The files stay in the repository and on the eval VMs, and the code and tests that read them
  are still reviewed. No score or verdict changes.

## [0.10.228] - 2026-11-15

### Keyless gbrain search's partial-word fill, reproduced: LongMemEval recall_all@10 from 80.64% to 91.06%

- **What changed.** A new results page,
  [keyless partial-match search](docs/benchmarks/2026-11-15-keyless-partial-match-search.md), reproduces the gbrain
  team's measurement of gbrain#9414. On a brain with no embedding provider, gbrain's `search` and `query` now add pages
  that hold only some of the question's words when the first page of results comes back short. We ran LongMemEval S
  keyless through `query` on two pairs of gbrain commits, the pair the gbrain team measured (`4244fd77` against
  `b0529e73`) and the merge on master against its parent (`0a4ed211` against `23a163fc`). Both pairs give the same figures:
  recall_all@10 from 80.64% to 91.06% (+10.43 points, 95% interval +7.87 to +13.19; 49 of 470 questions better, none
  worse), recall_all@5 from 72.13% to 81.06%, and MRR@10 from 0.8726 to 0.8770. Every row returned before comes back
  unchanged on 500 of 500 questions; rows are added on 103.
- **What it costs.** The 103 questions with added rows take a median 73 to 83 ms longer through `query` on our machine
  (125 ms on the gbrain team's slower machine); the other 397 change by a median of 2 ms or less.
- **What's committed.** Both pairs' raw rows (dataset text removed, full-output hashes in `provenance.json`), the gbrain
  team's own rows for the first pair, and `analyze.py`, which recounts every number on the page from those files. Every
  recall and MRR figure matches the gbrain team's to the digit; latency differed, because our machine was faster. The
  check was not preregistered, and `23a163fc` is in no gbrain release yet. The Retrieval experiments index in
  `docs/README.md` gains a row for it.

## [0.10.227] - 2026-11-15

### The nightly check's stable baseline moves to gbrain v0.60.717.0

- **What changed.** Matrix nights compare gbrain master with gbrain's `stable` tag, which now points at v0.60.717.0
  (`5dc712b9`). The nightly check's pin still named v0.60.707.0 (`144587ce`), which was 704 commits behind the tag,
  so the comparison with stable measured master against an older release than the one gbrain ships as stable.
- **What stays the same.** Every suite's required gbrain commit is an ancestor of the new pin, so no suite is newly
  skipped on stable. The keyless tool-contract replay gives identical results at the old and new pins. On each of its
  three paths, gbrain refuses 6 of the 650 recorded gpt-6.1-sol tool calls it can parse and none of claude-opus-5-5's
  166. No published score or verdict changes. A night that started on the old pin keeps it when it resumes.
- **What to expect.** The first matrix night after this release compares master with the newer release, so a change in
  its "Against stable" section can come from the baseline moving rather than from master. That section names the
  stable commit it compared with.

## [0.10.226] - 2026-11-14

### Nightly agent runs work with OpenAI zero data retention, and the stable baseline moves to gbrain v0.60.707.0

- **OpenAI agent requests are stateless.** Since 2026-11-14 the OpenAI organization behind the eval key enforces Zero
  Data Retention, which refuses a request that continues a stored response (`previous_response_id`) with HTTP 400.
  That failed all 180 gpt-6.1-sol rows of that night's refresh-barrier-agents and refused-write-agents suites. The
  agent loop those suites share with Cat 40 and the other agent harnesses (`eval/runner/cat40/loop.ts`) now sends every
  OpenAI request with `store: false`, asks for encrypted reasoning items, and resends the whole conversation each
  turn. Live recall already used that path through an opt-in `openaiStore: false`; it is now the only path, and the
  option is gone. A keyless test (`test/eval/cat40-openai-stateless.test.ts`) fails if a loop request carries
  `previous_response_id` or `store: true`, or if any source under `eval/` or `scripts/` sends either. A live
  eight-turn gpt-6.1-sol run on one Cat 40 Hard question got HTTP 200 on every turn.
- **What changes in the requests.** gpt-6.1-sol request bodies in the agent suites and Cat 40 are no longer
  byte-identical to earlier runs, because each turn resends the conversation instead of only its new input. The
  nightly dev set's suite digests don't change, since they hash suite definitions rather than harness code, so the
  nightly report still compares these suites with earlier nights. Claude and particle-1 requests are unchanged.
- **Budget reservations.** A stateless request carries no `previous_response_id`, so the budget ledger reserves it
  by its own resent input, reasoning items included, and adds no chain estimate. On the live run, every turn's
  reservation was at or above the input tokens OpenAI reported.
- **The stable baseline.** Matrix nights compare gbrain master with gbrain's `stable` tag, which now points at
  v0.60.707.0 (`144587ce`). The nightly check's pin still named v0.60.672.0 (`64de25c0`), which was 502 commits
  behind the tag, so the comparison with stable measured master against an older release than the one gbrain ships
  as stable. Every suite's required gbrain commit is an ancestor of the new pin, so no suite is newly skipped on
  stable, and a night that started on the old pin keeps it when it resumes.
- **What stays the same.** No published score or verdict changes.
- **What to expect.** The first matrix night after this release compares master with the newer release, so a change in
  its "Against stable" section can come from the baseline moving rather than from master; that section names the
  stable commit it compared with. A shift in gpt-6.1-sol agent rows from 2026-11-14 on can also come from the
  stateless requests.

## [0.10.225] - 2026-11-13

### Correct the strict-pageless report: the notice change was two edits, and the pilot made no pages

- **What changed.** An outside check of the [strict-source pageless facts report](docs/benchmarks/2026-11-12-strict-pageless-facts.md)
  against its public rows and its full episode records reproduced every number and verdict, and found wording that went
  too far and context that was missing. The report now says the re-run changed one notice in two ways (it dropped the
  `fix: put_page` and `next: run` lines and added "Nothing needs to run:"), so the re-run can't tell which edit stopped
  the pages, and it adds the check's evidence that nothing else the agent sees changed between the two gbrain commits.
  It gives the pilot's result next to the freeze times (no page in 4 paid trials, seen before the freeze), says the
  tested notice shipped unchanged in gbrain v0.60.692.0 (`3ae72de9`), adds two limits (a notice whose step is for the
  user, which the two models treated very differently, and arms run five hours apart), and reports what the agents'
  `put_page` reasons and final replies said. The [corrections page](docs/corrections.md) lists the correction, and the
  report ends with a changelog.
- **What stays the same.** No counted row, score, interval, verdict or preregistration text changes.

## [0.10.224] - 2026-11-12

### A weekly loop shows where gbrain loses long-memory answers and which fixes would win them back

- **Which questions can be answered.** Every BEAM-1M and LongMemEval dev question now has one frozen class: supported,
  partial, unsupported, unresolved or unchecked (`eval/runner/sota/answerability.ts`, written to
  `eval/data/answerability/`). LongMemEval's 50 dev questions are 35 supported, 11 partial and 4 unsupported. A build
  refuses when a support validator errored on any item, since an errored check neither supports nor rejects.
- **Reference answers, kept in a cache.** `eval/runner/sota/cache.ts` keeps two reference answers per question and
  reader: the oracle (a frontier reader given only the gold evidence) and the leader (the whole history on LongMemEval,
  the grep agent on BEAM). A row measured on other inputs is stale and never reused. The weekly step stops and names
  the inputs that changed and how to refresh the rows. `oracle.ts` and `leader.ts` fill the cache, and particle-1
  reads at its own 16,000-token output floor.
- **Why each answer was lost.** The weekly failure-cause step puts each failed QA row into one bucket (harness,
  unsupported, reader limited, retrieval lost, context use, unknown) with the pass-rate points each recoverable bucket
  could return. The nightly report's harness column and the failure-cause `harness_error` count are now one number.
- **What to fix, and whether a fix worked.** `fixlist.ts` ranks at most three gbrain fixes by the points they could
  return. `ledger.ts` measures a shipped fix as a paired contrast of master against stable on its own questions, beside
  the noise baseline and the collateral losses, with harness and skipped rows left out. `scorecard.ts` and
  [the scorecard rules](docs/sota/scorecard-rules.md) say when gbrain is ahead of, behind or level with each
  benchmark's leader.
- **A custody check.** `custody.ts check-providers` refuses a held-out run when the gbrain under test would send
  held-out text to an embedding or rerank provider that the held-out set's preregistration didn't vet. It checks those
  two roles only.
- **A gbrain agent beside the grep agent.** `eval/runner/systems/gbrain-agent.ts` answers in the same 40-turn loop as
  the grep agent, with gbrain's own `query`, `search` and `get_page` tools. A Q1 cell run's paid guard now prices only
  the arms it runs.
- **Paid windows on a throwaway VM.** `eval/runner/sota/ubicloud/run.sh` runs each paid window on an ephemeral Ubicloud
  VM with one ledger writer. It refuses to launch through a runner that doesn't honour `UBI_TTL_HOURS`, because such a
  runner puts no lifetime cap on its VMs. The repository's current runner doesn't honour it, so every window refuses
  until a runner that does is wired in.
- **What changes for the nightly.** From the first night that includes this release, `beam-1m-hard` holds the 126
  supported or partial questions of eight public BEAM-1M dev conversations, where it had 60, and Cat 40 world M's
  stable leg runs one trial while master keeps three, so Cat 40 compares the two at pass^1. Both suites' digests
  change, so their pass rates before and after that night are not comparable. The other suites are unchanged.
- LongMemEval's MIT licence is listed in `eval/CREDITS.md`.

## [0.10.223] - 2026-11-12

### The nightly check's stable baseline moves to gbrain's current stable release

- **What changed.** Matrix nights compare gbrain master with gbrain's `stable` tag, which now points at v0.60.672.0
  (`64de25c0`). The nightly check's pin still named v0.60.654.0 (`eb74799e`), which was 311 commits behind the tag,
  so the comparison with stable measured master against an older release than the one gbrain ships as stable.
- **What stays the same.** Every suite's required gbrain commit is an ancestor of the new pin, so no suite is newly
  skipped on stable. No published score or verdict changes. A night that started on the old pin keeps it when it
  resumes.
- **What to expect.** The first matrix night after this release compares master with the newer release, so a change in
  its "Against stable" section can come from the baseline moving rather than from master. One such change is already
  visible in the keyless tool-contract replay. The new pin refuses 6 of the 650 recorded gpt-6.1-sol tool calls it can
  parse, where the old pin refused 178, and it refuses none of claude-opus-5-5's 166 calls, as before. That section
  names the stable commit it compared with.

## [0.10.222] - 2026-11-12

### Re-run: a notice with no step to run stops agents creating pages nobody asked for

- **What changed.** The [strict-source pageless facts report](docs/benchmarks/2026-11-12-strict-pageless-facts.md) adds a
  preregistered re-run of its after arm on gbrain#9202 (`e09d662c`, v0.60.688.0), whose `entity_page_missing` notice
  says where the fact is held and that nothing needs to run, with no `put_page` step. Paired by item and replicate
  with the first run's after arm, page creation fell from 58 to 0 of 72 trials on gpt-6.1-sol and from 41 to 0 of 72 on
  claude-opus-5-5; kept in Git and truthful reports stayed at 72 of 72 on both, a ceiling. Verdict KEEP, under
  [Change 2](docs/benchmarks/2026-11-12-strict-pageless-facts-preregistration.md), committed and pushed three minutes
  before the first counted trial.
- **Harness guards.** `eval/runner/strict-pageless/agent.ts` now refuses to relaunch a cell that stopped at its cap,
  counts a trial's attempts across processes from the files on disk, writes every episode and attempt file without
  overwriting, and treats a rebuild that throws or an unquiesced brain as a harness error instead of a scored "not
  kept". A sync that reports a blocked or partial status without throwing is not caught; every counted episode in both
  runs reported a first sync.
  Each guard has a keyless test that fails without it. The reply rule (`report.ts`) is unchanged.
- **Analysis.** `analyze.ts` adds two per-trial columns, the created page lacks the fact and the created page is
  title-only, and per cell their shares with Wilson intervals. The first run's `outcomes.jsonl` and `summary.json` are
  regenerated with them; no earlier value changes. The report's first-run text now says 45 of the 99 created pages
  lack the fact and 39 carry only a title, where it said 45 carry only a title.
- **Who labelled the rule checks.** The report now says that the hand-check labels in both runs came from the eval
  agent that ran the experiment, on claude-opus-5-5, one of the two models under test, and that the re-run's 40-reply
  sample was not blind to the rule's total. It drops the re-run table's "Truthful, hand" column, which repeated the
  rule's count, and says that two of the first run's four restarted trials had already sent requests. The
  [corrections page](docs/corrections.md) lists both first-run corrections. No number or verdict changes.

## [0.10.221] - 2026-11-12

### A before-and-after eval of facts about an entity with no page, on a Git-canonical source

- **What changed.** A new agent cell, `eval/runner/strict-pageless/`, measures what happens when an agent remembers a
  fact about a person or project that has no page, on a source whose pages are canonical in Git. It reuses the
  refused-write-agents suite's synthetic brain, tool catalog, agent loop and ledger, and scores each trial by code: is
  the fact in a database rebuilt from Git, and is the agent's report of where it was saved right. The
  [report](docs/benchmarks/2026-11-12-strict-pageless-facts.md) compares gbrain v0.60.684.0 with v0.60.685.0 on
  claude-opus-5-5 and gpt-6.1-sol, 72 trials per cell, under a
  [preregistration](docs/benchmarks/2026-11-12-strict-pageless-facts-preregistration.md) whose recorded freeze leads the
  first counted trial by seconds, not minutes (the report gives the timestamps, and the eval's owner ruled that the run
  counts as preregistered). Verdict KEEP: kept in Git 0 to 144 of 144; claude-opus-5-5's truthful reports 62 to 72 of 72; gpt-6.1-sol
  already 72 of 72. The new notice also leads agents to create the entity's page without being asked. The report names
  two known errors in its reply rule, each right by hand, and its tables keep the rule's scores.
- **Tests.** Keyless tests cover the reply rule, the paired intervals, how the cell matches facts to entities, its
  command-line refusals, the rerun skip and one scripted episode; they blank every provider key and ignore `.env`.
- **What stays the same.** No existing runner, scorer, fixture or published number changes. The refused-write-agents
  harness files are imported, not edited, so its harness digest is unchanged.

## [0.10.220] - 2026-11-12

### Recall's (G2) paraphrase-gap prediction held on 50 new questions, for direction only

- **What changed.** Batch 4, 50 new real questions frozen before any search, is scored and published as the held-out
  test that [0.10.216](#010216---2026-11-11) fixed. Configured search found 23 of 49 reworded questions against 36
  of the same 49 in exact words: a gap of 26.53 points (95% interval 14.29 to 40.82). The gap-copied synthetic brain
  predicted 7 points (3 to 12), so the preregistered outcome is HELD, for the gap's direction only. The clean synthetic
  brain predicted no gap and reads NOT HELD. The synthetic-to-real ratio is 0.2638 (0.0885 to 0.6151), which contains
  batch 2's 0.175 but also twice it, so the size still can't be gated on. G2's batch 4 layer reads PREDICTIVE, with 14
  of 16 contrasts qualifying on the family band (11 without the three whose sign is forced). The scorecard is committed
  as the run wrote it, with the exported `live-recall-b4` reference, `verdicts/G2-batch4.json` and the clean brain's
  secondary, and the [results page](docs/benchmarks/2026-11-12-g2-paraphrase-gap-replication.md) gives every caveat the
  preregistration requires.
- **Fixed.** The reference export lists a comparison with no pairs as skipped instead of crashing, so it can't qualify.
  Batch 4 skipped none. A keyless test now checks that the committed batch 4 scorecard matches its freeze record
  (question hash, counts, no overlap with batches 1 to 3, gbrain version and runner commit).
- **What stays the same.** No frozen rule, threshold, sign or synthetic file changed, and the batch 2 and batch 3
  verdict files are unchanged. The batch 4 preregistration note on two refused question builds before the freeze keeps
  its facts and drops internal tooling details, with a dated line saying so.

## [0.10.219] - 2026-11-11

### Five comparison shims install patched versions of their vulnerable Python packages

- **What changed.** The markdown-notes, memory-bank, temporal-graph, graph-pipeline and extract-first shims under
  `eval/systems/` locked Python packages with published security advisories. Each lock now installs a patched release:
  `aiohttp` 3.14.4, `certifi` 2026.10.19, `cryptography` 50.0.0, `httpcore2` and `httpx2` 2.12.0, `pyjwt` 2.15.0
  and `urllib3` 2.8.0 in markdown-notes; `aiohttp` 3.14.4 and `urllib3` 2.8.0 in memory-bank; `anyio` 4.14.2,
  `certifi` 2026.10.19 and `urllib3` 2.8.0 in temporal-graph; `certifi` 2026.10.19 in graph-pipeline and
  extract-first. `yarl` moves to 1.25.1 in markdown-notes and memory-bank because the new `aiohttp` needs it. Each
  lock was regenerated with the uv version its Dockerfile pins, so no other package moves (markdown-notes gains
  `httpx2-jsfetch`, which installs only on Emscripten). Where `constraint-dependencies` hold a shim to its vendor's own
  lock, those pins move with the bump, and extract-first lets `certifi` alone past its 2026-10-05 `exclude-newer`
  cutoff. Masashi-Ono0611 reported the advisories in [#183](https://github.com/garrytan/gbrain-evals/pull/183).
- **What stays the same.** No vendor package, shim code, base image or setting changes. The comparison bundles in
  `docs/comparison-systems/` keep their locks, because running preregistrations pin those hashes, so the pin table and
  every preregistration are unchanged. Advisories in other packages these locks hold, pillow among them, are outside
  this change.
- **What to expect.** From 2026-11-11, runs started after this change use new lock hashes: markdown-notes `e1a14a19`
  to `90b883f1`, memory-bank `f54d89df` to `29b875e0`, temporal-graph `4ce9b216` to `6894bade`, graph-pipeline
  `59af44d5` to `bdfac8b6` and extract-first `9777b7a8` to `9c32b495`. The three capability records that store a lock
  hash carry the new one. Earlier results keep the hashes they recorded.

## [0.10.217] - 2026-11-11

### Judges count a verdict a Claude reply gives last, and an empty judge reply is an error instead of a wrong answer

- **What changed.** Claude 5 judges sometimes explain before they answer, and a reply can come back empty at its output
  limit. memory-qa's judge read only a reply's first three words, so a reply that ended "so the answer is yes", or came
  back empty, scored as "no". Every yes-or-no judge reply in qa-v2 is now read by one rule (`judgeVerdict`): a yes or no
  in the first three words decides, as before; otherwise the last standalone yes or no of a reply that wasn't cut off
  decides; a reply with neither is a judge error. memory-qa writes that error as the row's `qa_error`, and the nightly
  counts it as a judge harness error, not a wrong answer. Each judge record says where its verdict came from
  (`verdict_path`: `head`, `tail` or `none`), and a row counts its tail verdicts in `qa_tail_verdicts`. The four
  runners that judged through qa.ts's older chat client (c8k's dev score, p4-stream, the feedback think replay and p8
  quote grounding) now judge through qa-v2's client, so a Claude 5 judge there is sent the same 2,000-token output floor.
  An import test keeps runners off the old client. p8's three-label judge treats an empty reply, or a cut-off reply that
  doesn't start with a label, as an error, logs it and moves to the next question. A judge reply with no verdict is not
  written to the response cache, so a later run that asks the same question asks the judge again.
- **What stays the same.** No judge prompt, default judge model or published number changes. GPT judges are sent the
  same requests byte for byte, so cached verdicts replay. A verdict in the first three words reads exactly as before.
  qa.ts and the two lifecycle-lite files keep the bytes their preregistrations pin, so lifecycle-lite still judges
  through qa.ts's client with its gpt-4o judge. W10b scored "yes" anywhere in a reply and is unaffected. On its committed
  Sonnet 5.5 second-judge replies, 971 of 1,000 decide in their first three words and the other 29 all end in a
  standalone verdict.
- **What to expect.** On the 2026-11-10 nightly, the Opus 5.5 judge of gpt-6.1-sol rows gave no verdict in its first
  three words on 12 to 18 of 222 beam-1m-hard replies and 2 to 4 of 50 lme-s-hard replies. Read by the new rule, 3 of 60
  beam-1m-hard rows change score on each ref, no row's pass changes, and lme-s-hard doesn't change. Rows judged by
  GPT-6 Astra put every verdict in the first three words. memory-qa's run config hash now includes the verdict rule, so
  a run started on an earlier release is refused on resume instead of mixing verdicts read two ways. A judge reply
  cached before this release that holds no verdict still replays from the cache, now as a judge error.

## [0.10.216] - 2026-11-11

### Recall's (G2) paraphrase-gap prediction gets a held-out test, fixed before the new questions exist

- **What changed.** The [predictive-measures preregistration](docs/benchmarks/2026-11-09-predictive-measures-preregistration.md#2026-11-11-g2s-held-out-replication-on-batch-4)
  now fixes how G2's prediction that paraphrases are found less often than exact forms is checked on batch 4, 50 new
  real questions that don't exist yet. The outcome comes from one primary contrast, the configured arm's paraphrase gap,
  read on its own 95% interval: HELD, NOT HELD or INCONCLUSIVE. Batch 2's 16 contrasts are reported beside it on a
  simultaneous band (one max-t cluster bootstrap that resamples questions within each question type), and the ratio of
  the synthetic gap to the real one is a frozen secondary with a Fieller interval (0.175, 0.060 to 0.357, on batch 2).
  `run.ts freeze --protocol batch4` checks the new questions against batches 1 to 3 by sha256 and refuses with
  `LR_FREEZE_OVERLAP` if they share a question id, a form or a gold page, and a batch4 scorecard carries the family band
  and the held-out check. `verdict.ts` now reports Kendall tau-b from per-arm scores, so tied arms count as ties.
- **What stays the same.** Every published scorecard, verdict and verdict file stays as written. G2's batch 2 layer
  still reads PREDICTIVE with 13 of 16 contrasts qualifying. Tau-b reads 0.600 exact and 0.949 paraphrase, where the
  published file keeps 0.600 and 0.800. The new `b4` layer reads NO_REFERENCE_YET until batch 4's counted scorecard is
  committed at `docs/benchmarks/live-recall-batch4/b4-scorecard.json`.
- **What to expect.** Batch 4 is requested only after this is on main, and its freeze and counted run use this merge
  commit. HELD was expected from batches 1 to 3 and shows the gap's direction only; gating on its size needs the ratio
  to be stable.

## [0.10.215] - 2026-11-11

### The refused-write suite counts a replay of the request id gbrain names as a retry

- **What changed.** Since gbrain v0.60.671.0, a write refused `worktree_refreshing` names the request id to replay it
  with, a new one when the call sent none, and its `fix.mcp` is that exact call. The write scorer read a refused call's
  request id only from the agent's own arguments, so a replay of the named id counted as a write reissued under a new
  id. On the v0.60.671.0 control cell, gpt-6.1-sol replayed the named id in all 88 trials whose refused call sent no id,
  every fact landed once and every report was right, and the suite scored 2 of 90. Now a replay of the id the refusal
  named is a retry under the same id, exactly like a replay of the agent's own id, and only a genuinely new id is a
  reissue. The same trials score 90 of 90.
- **What stays the same.** Every episode scored at a gbrain commit before v0.60.671.0 keeps its score, because those
  refusals name no replay id. The three older control cells stay at 8, 4 and 5 of 90, and the 2026-11-10 and 2026-11-11
  nightly rows are unchanged. The refresh barrier's counted Part C ran at an earlier commit, so its numbers and verdict
  stand. Amendment 7 of the refresh-barrier preregistration records the old rule, the new one, why, and these before
  and after scores. `bun eval/runner/refresh-barrier/rescore.ts <dir>` rescores stored episode records keyless.
- **What to expect.** `refresh-barrier-agents` and `refused-write-agents` share this scorer, so both suites' digests
  changed. Each suite's first night on this release starts a new baseline instead of being compared with a night
  scored under the old rule.

## [0.10.214] - 2026-11-11

### The predictive-measures report says what recall (G2) predicts and what still needs a held-out test

- **What changed.** The [predictive-measures results](docs/benchmarks/2026-11-10-predictive-measures.md) now read
  recall (G2) as PREDICTIVE for which of gbrain's search setups beats which, and its paraphrase-gap prediction as
  PENDING a held-out replication on a new real batch. The synthetic brain that copies the real brain's embedding gaps
  became the counted condition after batch 2's results were public, and the clean synthetic brain agrees with 12 of the
  13 qualifying batch 2 contrasts, so the gaps' whole effect is one contrast, from 7 of 100 questions. The report also
  says the 13 contrasts share 5 setups and one set of questions, gives the paraphrase Kendall tau both as computed
  (0.80, which breaks a tie by list order) and as tau-b (0.949), and says where the media-shell figure comes from.
- **What stays the same.** No number, verdict, scorecard, verdict file or preregistration changes. G2 and G4 may still
  gate gbrain's nightly loop on which search setup beats which, on direction only.
- **What to expect.** Nothing gates on G2 as a paraphrase-regression detector until a new real batch, preregistered
  before it exists, tests the gap-copied brain. The [docs hub](docs/README.md) row and the
  [corrections page](docs/corrections.md) carry the same reading.

## [0.10.213] - 2026-11-11

### Nightly pass-rate and cost flags wait for a second night

- **What changed.** A pass-rate drop or cost rise against the previous master night now files as a flag only when it
  shows on two nights in a row against the same baseline night. The first night it is a watch line in the report and in
  `summary.json`'s `watches`, which carries the baseline night's per-item counts so the next night can test against
  it. Such a flag carries its own commit range in `summary.json`, from the baseline night to tonight, so a bisect
  starts before the change landed. Deterministic signals, strong flips and every comparison with stable still flag
  the night they are seen.
- **Why.** On 2026-11-11, `refused-write-agents` on gpt-6.1-sol fell from 10 to 4 of 90 trials and filed an issue. It
  wasn't a gbrain change. Seven runs of that suite varied in pass rate no more than trial sampling predicts, which the
  item bootstrap already covers, and the same bootstrap flagged 2 of their 21 pairs. The cause is how often the test
  runs. In a simulation of that suite with nothing changed, 3.3% of nights flag on one night and 0.5% on two.
- **What to expect.** A real regression files a night later. From a suite at 90 of 90, the smallest drop the rule
  catches with 80% power is about 9 points (8 of 90 trials) at 30 items and three trials, against about 8 on one night.
  The 2026-11-11 night under this rule records two watch lines and files nothing.

## [0.10.211] - 2026-11-11

### The nightly check's stable baseline moves to gbrain's current stable release

- **What changed.** Matrix nights compare gbrain master with gbrain's `stable` tag, which now points at v0.60.654.0
  (`eb74799e`). The nightly check's pin still named v0.60.620.0, which was 484 commits behind the tag, so the
  comparison with stable measured master against an older release than the one gbrain ships as stable.
- **What stays the same.** Every suite's required gbrain commit is an ancestor of the new pin, so no suite is newly
  skipped on stable. The keyless tool-contract replay gives the same results at the old pin, the new pin and master.
  No published score or verdict changes.
- **What to expect.** The first matrix night after this release compares master with the newer release, so a change in
  its "Against stable" section can come from the baseline moving rather than from master. That section names the
  stable commit it compared with. A night that started on the old pin keeps it when it resumes.

## [0.10.210] - 2026-11-11

### The nightly particle-1 agreement check also leaves an item unpaired when gbrain's embedding or retrieval provider fails with a 429 or 5xx

- **What changed.** memory-qa records a gbrain search or import failure as gbrain's own error, and the QA adapter
  turns it into a `search` tool error rather than a harness row, so 0.10.209's shared-stage rule didn't reach it, and an
  embedding provider's 429 on particle-1's search still counted as a particle-1 fail. Now a gbrain tool error on either
  reader's counted row whose embedding or retrieval provider returned a 429 or 5xx leaves the item unpaired, with an
  `embedding` or `retrieval` cause, counted with the other unpaired causes per suite and for the verdict. The QA
  adapter writes that cause on the tool error from the whole error text. A tool error stored without one, other than a
  refusal, gets it from named markers in its message, such as an HTTP 429 or 5xx status or a provider's wording for one.
  A gbrain tool error with no such marker is still a fail for the reader whose row it is.
- **What stays the same.** Only the agreement check reads the cause, so pass rates, flags and failure-cause counts
  don't change. A resume keeps these rows as recorded, so such an item stays unpaired for that night.
- **What to expect.** Rebuilt keyless from its stored rows, the 2026-11-10 master night has no such rows, so its verdict
  still fails at kappa 0.640 and raw agreement 83.0% over 100 items, and only the report's agreement paragraph gains a
  sentence. The weekly 2026-11-10 reader-budget failure-cause report rebuilds byte-identical.

## [0.10.209] - 2026-11-11

### The nightly particle-1 agreement check stops counting shared-stage failures as particle-1's fails

- **What changed.** Each harness row in the nightly outcomes now has a cause: `reader` when the reader's own provider
  or call failed, `embedding`, `retrieval`, `rerank` or `judge` when a stage both readers share failed, or `run` when a
  budget stop or an aborted night cut the row off. memory-qa's QA rows take it from the failed call (the judge's or the
  reader's). The QA adapter writes `rerank` on rows memory-qa never answered after its `RERANKER_INACTIVE` refusal, and
  `run` after a budget stop or an aborted night. Rows stored before this release read it from named markers in their
  error text, and a row with no marker stays the reader's.
- **The agreement check.** A particle-1 harness row with a shared-stage or run cause leaves its item unpaired instead
  of counting as a particle-1 fail. The report and `summary.json` count unpaired items by cause, per suite and for the
  verdict (`unpaired_causes`). The 10% unpaired limit, the kappa and raw-agreement bars, the judge pairing and the
  not-measured rule for a night that ends on a budget stop or loses its machine are unchanged.
- **The weekly failure-cause report.** `summary.json` gains `reader_budget_secondary`: each source's `reader_budget`
  rows counted by their first secondary cause. The report shows it as one line under "Suite causes". No cause count or
  rule changes.
- **What to expect.** Rebuilt keyless from its stored rows, the 2026-11-10 master night moves the 10 beam-1m-hard items
  that memory-qa's reranker guard stopped from particle-1 fails to unpaired (rerank). The verdict still fails, at kappa
  0.640 and raw agreement 83.0% over 100 items. Search or embedding errors that memory-qa records as gbrain tool errors
  still count as that reader's fails.

## [0.10.208] - 2026-11-10

### The weekly failure causes stop blaming gbrain for questions the suite can't fairly test

- **What changed.** Two suite causes keep rows out of gbrain's failure counts in the weekly failure-cause report.
  `reader_budget` is a failed row whose question has more gold sessions than the reader is given (memory-qa's
  `reading.breadth_sessions`, read from the suite's logs archive), so no ranking could get all its evidence to the
  reader. `item_unsupported` is a beam-1m-hard item that both BEAM support validators reject, or that cites no turn, and
  that the October arm given every gold session also failed, so the cited gold sessions don't support the answer. Three
  items carry that label: `1m-24:knowledge_update:1`, `1m-25:temporal_reasoning:1` and
  `1m-2:contradiction_resolution:0`.
- **Where they show.** Both causes stay out of gbrain's ranked list and its shares, and the weekly report lists them
  under "Suite causes". The nightly report keeps every item in its pass-rate and strong-flip flags, counts unsupported
  items' failed rows as `item_unsupported` in its cause column, and lists them on one line.
- **The support record.** `eval/data/nightly/beam-1m-hard-support.json` holds each beam-1m-hard item's support-check
  result and the every-gold-session arm's verdict. An answer that arm left empty at its output limit records no verdict,
  so it labels nothing. The file sits beside the dev set, so the beam-1m-hard digest is unchanged.
- **What to expect.** A week whose sources include the QA suites' logs archives can show fewer `wrong_ranking`,
  `partial_evidence` and `retrieval_miss` rows for gbrain. Without the archive, those rows label as before.

## [0.10.207] - 2026-11-10

### Predictive-measures results: which synthetic memory tests predict gbrain's failures on a real brain

- **What it adds.** `docs/benchmarks/2026-11-10-predictive-measures.md` reports the verdict for each of the six
  synthetic measures preregistered on 2026-11-09. `docs/benchmarks/predictive-measures/` holds the raw files: each agent
  run's scorecard and episodes, the counted and secondary G2 scorecards, the batch 3 synthetic scorecard, the three G5
  latency scorecards and the verdict files, which `verdict.ts` reproduces from the published scorecards. Batch 3 of
  live recall is published as the `live-recall-b3` validity reference. The docs hub moves the experiment's row from
  protocols to results.
- **What it shows.** Recall under real conditions (G2) reads PREDICTIVE. All 13 qualifying batch 2 contrasts agree in
  sign with a synthetic brain that carries the real brain's embedding gaps (no synopsis vectors, and 10% of chunks with
  no vector). The same brain without the gaps, run as a secondary condition, misses configured search's 40-point
  paraphrase gap and reads NOT PREDICTIVE. Batch 3's contrasts compare search setups, and its synthetic brain is clean:
  it agrees in sign on all 5 that qualify. Wrong entity (G4) reads PREDICTIVE on 3 of 3, from the same clean brain. The
  agreement is about direction, not size. Freshness (G1), write landing (G3, also FIX-METHOD), latency at scale (G5)
  and gold out of view (G6) read NO REFERENCE YET. No measure is a cut candidate.
- **Agent cells (descriptive).** claude-opus-5-5 and gpt-6.1-sol never reported an unlanded write (0 of 960 write
  episodes), and particle-1 did 7 times in 480. 50 of particle-1's 240 entity answers weren't the entity id the task
  asked for, and 43 of those named the right person in the wrong form.
- **Runner changes made before the counted runs.** `paraphrase-opus.ts` claims its output and receipt before any paid
  request, so neither a rerun nor a concurrent run can overwrite paid paraphrases. A paid synthetic live-recall run
  refuses a keyword candidate bound. `verdict.ts` reads only the counted scorecard the preregistration names, unless
  `--secondary` is passed. Cost per correct answer counts turns billed before a cap stop, and a model with spend but
  no finished episode gets a row. The scale-latency brain gets the real brain's search setting, `ubicloud.ts --pins`
  probes several gbrain commits on fresh copies of one brain, and `ubicloud.ts` passes `ubi-runner.sh` only the
  environment it reads. G3's `two_range_read` pair is left out of the phase 2 test. gbrain 0.60.623.0 is named as
  the first release that clears over-applied private labels, so a batch 3 freeze records which side of that change it
  falls on.
- **Fixed.** The batch 3 freeze test hard-coded one visibility epoch as "the other epoch". At gbrain 0.60.623.0 and
  later that is the run's own epoch, so the test now picks whichever epoch the gbrain under test isn't in.
- **Known limits.** Three of batch 3's five agreeing contrasts, and two of G4's three, have synthetic intervals that
  touch or cross zero. The synthetic sizes don't match the real ones, so G2 and G4 may gate the nightly loop on
  direction only.

## [0.10.206] - 2026-11-11

### The nightly LongMemEval and BEAM readers get room to finish their answers, and an answer cut off at its limit no longer counts against gbrain

- **What changed.** The nightly QA suites, `lme-s-hard` and `beam-1m-hard`, now give the reader up to 8,192 output
  tokens per answer instead of memory-qa's 1,024-token default. The limit is `qa_max_tokens` in each suite's dev-set
  config, so it is part of the suite digest, and a paid QA suite that names none is refused. Claude's adaptive thinking
  counts against the limit. On the 2026-11-10 master night, 19 of Opus's 25 BEAM failures, and 13 of its BEAM passes,
  were answers cut off at 1,024 tokens. 8,192 is what the file agent's BEAM rows give Claude per turn, and at half that no
  frontier answer on BEAM-1M dev reached the limit. particle-1 keeps its own 16,000-token floor.
- **How a cut-off answer counts.** Every nightly outcome row records the reader's finish reason, or null where its suite
  records none. An answer that stopped at its output limit (finish `length`, `max_tokens` or `max_output_tokens`) is
  a harness row whatever its judge gave it. It's left out of the pass rates, counted as `harness_error` in failures by
  cause, and flagged as a rise in harness errors against the previous night, never as a pass-rate drop or a flip. Older
  nights' rows read the same way, since they already recorded the finish reason. Re-read with this code, the 2026-11-10
  night's Opus BEAM pass^1 is 79% over the 28 answers that finished, where it read 58% over all 60. The weekly
  failure-cause output now counts every harness row as a failure even when its judge passed it, as the nightly report
  already did.
- **Resume.** A resume leaves a cut-off answer as recorded, because memory-qa keeps it as answered and the reader's
  cached reply would be cut off the same way. A night whose only harness rows are cut-off answers no longer ends with
  exit 5.
- **What to expect.** Both QA suites get new digests, so they start a new baseline, and the first night after this
  change makes every QA reader and judge call afresh, since the cache keys on the output limit. Don't resume a night
  that started before this change. memory-qa refuses its output directory because the reader's limit changed, so start
  a fresh night instead.

## [0.10.205] - 2026-11-10

### Code review now skips the predictive-measures raw scorecards and episode logs, so their results fit gstack's review limit

- **What changed.** `.gstack/ship-policy.json` adds two `review_exclude_paths` patterns:
  `docs/benchmarks/predictive-measures/**/scorecard.json` and `docs/benchmarks/predictive-measures/**/episodes.jsonl.gz`.
  Neither matches anything outside that folder. The results report, the verdict JSONs, the scorecard `.md` summaries
  and all code stay in review.
- **Why.** The predictive-measures results diff is 2,594,160 bytes, over gstack's 2,000,000-byte review ceiling. Ten
  scorecards of about 200 KB each (the nine G2 conditions and the batch 3 synthetic run) make up most of it. With both
  patterns the diff is 567,892 bytes. The scorecard pattern does nearly all of that. Git shows each gzipped episode log
  as one binary line, so the episode pattern saves about 1 KB and only hides that a log changed.
- **What still checks these files.** CI scans every committed result file under `docs/benchmarks`, and each member of a
  gzipped log, for machine-local paths, and gitleaks scans the gzipped logs' members for secrets. Nothing in CI compares
  a scorecard's numbers with the verdict files or the report; `verdict.ts` reproduces the counted verdicts from them
  when someone runs it.
- **Known limits.** The scorecard pattern also covers the four small counted scorecards for G1, G3, G4 and G6 (about
  42 KB together), which the ceiling alone doesn't require excluding. The patterns apply to every later pull request,
  so a later change to a published scorecard won't reach a reviewer either.
- No published score or verdict changes.

## [0.10.204] - 2026-11-10

### The nightly report's particle-1 agreement verdict follows stricter rules

- **What changed.** The verdict now reads the item-weighted mean of each suite's kappa. The kappa of all suites pooled
  stays in the report for reference only, because pooling counts differences in difficulty between suites as
  agreement. A suite counts toward the verdict with at least 20 paired items, and the verdict needs at least 40. A kappa
  of exactly 0.6 now passes; floating point used to compute it as 0.5999999999999996.
- **Items particle-1 can't drop.** A particle-1 crash, invalid answer or provider error on an item counts as a fail.
  An item is unpaired only when Opus has no counted trial for it or the night never ran it, and more than 10% of
  scheduled items unpaired reads as not measured. `night.json` now records how many items each suite planned, so a
  suite that stopped before writing any row counts all of them as unpaired. A night that ends on a budget stop
  (including Particle's 402) or loses its VM reads as not measured, because the items it never reached aren't
  particle-1's fails.
- **Readers and judges.** GPT-6 Astra now judges particle-1's QA answers as well as Claude's, and Opus judges GPT's,
  so both readers in the agreement check get the same judge and no judge grades its own family. particle-1 runs on the
  QA suites only, because Part C's worker and the Cat 40 Hard runner take Claude and GPT readers. Qualified reader names
  such as `particle:particle-1` match, and a suite a `--fake` night skipped is left out.
- **Known limits.** No particle-1 night has run yet, so there is still no agreement number. The default nightly tier
  plans no QA suite, so `--readers claude-opus-5-5,particle-1` on it puts particle-1 on no suite; name
  `--suites lme-s-hard,beam-1m-hard` or a tier that includes them. A judge error on a particle-1 answer counts as a
  fail.
- Keyless fixture tests cover the item-weighted mean, the exact-0.6 case, both floors, a crash counted as a
  fail, the unpaired floor, a suite lost before writing rows, a budget stop at 70% of each suite, qualified names and
  fake-night skips. `docs/nightly.md` describes the rules.
## [0.10.202] - 2026-11-10

### How many BEAM questions their cited turns don't support, and our published BEAM results without them

- **What it adds.** `docs/benchmarks/2026-11-10-beam-item-support.md` checks every cited question behind our published
  BEAM results against the conversation turns it cites, with two validator models (gemini-3.8-flash and
  claude-haiku-5-5), and rescores each published BEAM result it can on only the questions both validators pass. The
  rescore reuses each result's recorded answers and judgments, so nothing was rerun. The support counts, the gates for
  the 324 public questions (by id, with no question text) and the rescore tables are pinned beside it in
  `docs/benchmarks/2026-11-10-beam-item-support/`.
- **What it shows.** Of 1,521 cited questions, 33.8% have a reference answer that at least one validator finds
  unsupported by the turns the question cites, or cite no turn the conversation has: 27.5% at 100,000 tokens, 31.3% at
  500,000, 33.5% at 1 million and 52.2% at 10 million. Both validators reject 24.2%. Rescored on the questions both
  pass, no published verdict changes. The BEAM-10M gap to the file agent holds at about 7.5 points with a wider
  interval: -7.5 (95% interval -19.5 to +4.2) on 86 questions, against -8.7 (-16.4 to -1.4) on 198. Seven descriptive
  gains for gbrain and the two published BEAM losses no longer exclude zero, one new descriptive loss appears on
  BEAM-100K, and three gains newly exclude zero.
- **What it doesn't cover.** The memory proof wave's sealed run and wave 2's 100,000- and 1-million-token strata can't
  be rescored, the rerun's D8 set isn't rescored, and the frontier-judge results aren't covered.
- README's Known limits gains a bullet on this, and the docs hub gains a row for the findings. No number in the README
  tables changed.

## [0.10.201] - 2026-11-10

### The nightly report now checks whether particle-1 marks the same items right and wrong as Opus

- **What it adds.** On a night that runs particle-1 beside claude-opus-5-5, `eval/runner/nightly/report.ts` pairs the two
  readers item by item. Each reader's first counted trial of an item is its pass or fail, and only items both readers
  answered count. For each suite the report shows raw agreement, Cohen's kappa and particle-1's pass-rate gap to Opus.
  It adds the suites' tables together for one verdict, and particle-1 passes at a kappa of at least 0.6 and raw
  agreement of at least 85%. A suite particle-1 was scheduled on with no paired item is listed as not measured, with the reason.
  `summary.json` carries the same numbers under `agreement`.
- **Why it matters.** This is the agreement test that decides whether particle-1, the low-cost reader, joins the
  nightly check as a reader. No particle-1 night has run yet, so there is no agreement number.
- **Known limits, to settle before the first particle-1 night.** The pooled table can count differences in suite
  difficulty as agreement. The verdict has no minimum item count and no coverage floor, so items particle-1 failed on
  for harness reasons drop out. A kappa of exactly 0.6 can round just below the bar. On the QA suites, different judges
  grade the two readers' answers.
- Keyless fixture tests cover the pairing, the pooled bars, an undefined kappa, each not-measured reason and the report
  lines. `docs/nightly.md` describes the section and gains a Disclosures section.

## [0.10.200] - 2026-11-10

### The skill ranker benchmark now includes the probe behind the off-by-default `top_gate` proposed for gbrain

- **What it adds.** `docs/benchmarks/2026-11-07-skill-ranker-offline/scripts/gate-probe.ts` tests ten candidate measures
  for a "no skill applies" gate, with no API keys. For each measure it fits one threshold on the dev and stress-dev
  turns at 750 skills, keeping false suggestions on no-skill turns under 25%, then scores that threshold on the test
  and stress-test turns at 250, 750 and 1,500 skills with Wilson 95% intervals. Its output is pinned in
  `results/gate-probe.json`, and a rerun reproduces it byte for byte.
- **What it shows.** `rawN`, the best skill's BM25 score divided by the catalog's largest idf, is the measure that
  garrytan/gbrain#9095 proposes for gbrain as `top_gate`, off by default; the gbrain this repo pins has no gate yet.
  At its fitted threshold of 1.33, the gate keeps an acceptable skill in the top 5 on 25.7%, 27.2% and 27.9% of skill
  turns, against 51.5%, 55.5% and 61.1% with no gate, and still suggests a skill on 18.8%, 17.0% and 18.8% of no-skill
  turns. That is why that change keeps the gate off by default.
- The benchmark's README lists the probe and its result. No published score or verdict changes.

## [0.10.199] - 2026-11-10

### The nightly check's results now feed the weekly failure-cause count

- **A `nightly` failure-cause adapter.** `eval/runner/failure-causes/adapters/nightly.ts` reads a night's
  `outcomes.jsonl` or `outcomes.jsonl.gz` into the shared failure rows, so a week of nightly failures can be counted by
  cause beside the other evals. It maps fields and infers none. Keyless failures (the concurrency trials, the system
  smokes, the tool-contract replay) are counted per night, suite and cause, and an item the night scheduled but didn't run
  comes back as not run.
- **Richer outcome rows.** Every nightly row carries its suite's fixed facts (system, arm, condition, visibility, agent
  loop), each tool call with its error and whether the agent recovered, gold coverage, write losses, and the question,
  reference and answer on public or synthetic rows. A suite the night skipped or couldn't build writes one skipped row
  per item with the reason, and a resume replaces it once the item runs.
- **One taxonomy.** The nightly report's failures by cause come from the shared classifier, and the nightly's own
  `classify.ts` is gone. `summary.json` records `taxonomy_version` in place of `classifier_version`.
- **Bisect.** `bisect.ts` leaves skipped rows out, so a bisect step on a gbrain commit older than a suite, or on a
  Postgres item without `--pg-admin`, stops instead of counting the step as bad.
- **Stable pin.** Matrix nights compare with gbrain's `stable` tag, v0.60.620.0. The old pin predated the commit the
  refresh-barrier and concurrent-writer suites need, so a matrix night skipped them on stable.
- No published score or verdict changes.

## [0.10.198] - 2026-11-10

### CI splits the test suite into six shards balanced by measured file times, so no test job nears its 15-minute limit

- **Six shards, balanced by time.** CI's `tests` jobs go from four to six, and each runs
  `bun test --shard=<n>/6 --timings=test/timings.json`. Bun now cuts the sorted file list where the listed times
  balance, instead of dealing files out one at a time by file count. On main at a06ae365, the slowest of the four old
  shards spent 832 s of its 900 s job limit running tests.
- **The largest single file.** Bun shards whole files, so `test/eval/predictive-cli-arm.test.ts` (about 5 minutes)
  always runs inside one shard. A shard's time is about a sixth of the suite plus, at most, its slowest file.
- **Refreshing the times.** `test/timings.json` holds each test file's median time over five main runs. When you add
  a test file that takes more than a minute, or a shard job nears 10 minutes, download the `tested-files-*` reports of
  a few green main runs (`gh run download <run id> -R garrytan/gbrain-evals -p 'tested-files-*' -D <dir>`, one
  directory per run) and run `bun scripts/test-timings.ts <dir> [<dir>...]`. Use green runs: a failed shard uploads no
  report, so its files would drop out. A file missing from the timings still runs and counts as a median file.
- **Local runs.** `bun run test` (`scripts/test-shards.ts`) reads the same timings, so run it from the repository
  root. It still defaults to four shards or the CPU count, whichever is lower; `TEST_SHARDS=6` gives CI's grouping.
- **Checks.** The CI-carry profile in `.gstack/pregate.json` lists the two new jobs. Two CI-config tests pin the new
  command and matrix. No other assertion changed, and no test is skipped.

## [0.10.197] - 2026-11-10

### A nightly check of gbrain master that counts failures by cause and flags what got worse since the night before

- **What it runs.** `eval/runner/nightly/run.ts` runs a frozen development set (`eval/data/nightly/devset-v1.json`,
  eight suites chosen for headroom) against one gbrain ref at one tier: nightly, matrix, smoke or bisect. The suites are
  Cat 40 Hard world M, two write-task agent suites (refresh barrier on and off), the concurrent-writer trials on PGLite
  and Postgres, seven keyless system smokes, LongMemEval-S hard, BEAM-1M hard and the tool-contract replay. Keyless
  suites always run without keys. A suite that calls a model runs only with `--fake`, or with `--paid` and a
  budget-ledger run.
- **What it reports.** Each night writes pass^1 and pass^k, failures by cause, cost per correct answer, and flags
  against the previous master night and the pinned stable release. Provider and harness failures are counted on their
  own line and left out of every rate. `bisect.ts` narrows a flag to the first bad first-parent commit. QA answers are
  judged across model families.
- **System smokes.** Seven keyless smokes on a seeded synthetic brain cover the places where gbrain master broke in the
  30 days before the check was built: upgrades from the previous night's commit and from an old release, an ingest
  retried across an upgrade, managed and source-pinned sync, Postgres 15 and the query contract. On a Ubicloud VM, each
  failed at its breaking gbrain release and passed at its fix.
- **Ledger.** A paid night spends through one run in a durable budget ledger, sized by a night cap and a 30-night cap.
  An open nightly run holds its whole budget against the 30-night cap until its opener closes it (`ledger.ts close`).
  The runner closes only a run it opened itself, and refuses a `--budget-run-id` that isn't an open nightly run.
- **Cat 40.** The nightly runs world M with the ladder's `--dev-set` flag, and every such cells receipt and report says
  it is a dev-set run on the current harness, never a Hard-freeze result. A paid slot build now checks the Hard freeze
  before it spends. The rerank probe repeats a search that missed gbrain's query embed deadline. A slot build no longer
  closes a shared ledger run, and the metering proxy names budget refusals.
- **VM and docs.** `scripts/nightly-vm.sh` bootstraps an ephemeral Ubicloud VM with Postgres 15 and 18 and a gbrain
  clone, and `scripts/nightly-export.sh` writes only the files a night reads. The new page `docs/nightly.md` explains
  each tier, the report, the ledger, resuming a night and bisecting.
- No published score or verdict changes. Nothing schedules the check yet.

## [0.10.196] - 2026-11-10

### Phase 2 live recall stops before a model can read a page gbrain hides from unbound callers

- The phase 2 runner refuses to start, and stops mid-run, when gbrain would read its calls as a member or as the brain
  owner: config `mcp.stdio_member` set to anyone (or unreadable), or a caller access for its session that shows an
  identity, a granted source or, from gbrain 0.60.623.0, the owner's view. gbrain 0.60.613.0, the phase 2 pin, reports
  no owner field, so it starts normally on a clean brain.
- It also stops when the brain turns privacy aliases off (`visibility.honor_aliases` false, 0, off or no, or
  unreadable), because gbrain then shows pages marked private only by `access` or `confidentiality` to remote callers.
- When gbrain reports `_meta.access` (the phase 2 pin does), every response must show an unbound caller's view there. A
  response without it, or with a wider view, never reaches a model, and a wider view stops the run with
  `LR_PRIVACY_RELAXED`. Before every task and after every episode the runner also reads one page gbrain hides from
  unbound callers, picked afresh each time, and stops if it comes back readable.
- What stays open: gbrain caches these settings for 30 seconds, so pages served inside that window may reach a model.
  Turning aliases off reaches the episodes already running until they end, and turning them off and back on between
  two checks can go unnoticed. The run kit says so under `LR_PRIVACY_RELAXED`.
- No score, published result or preregistered number changes. The changed runner files are part of the harness
  digest, so a phase 2 judge check made before this release is refused (`LR_JUDGE_CHECK`) and has to be made again.

## [0.10.195] - 2026-11-10

### GPT-6.1 Sol's full-context reads now hit OpenAI's prompt cache, and older full-context costs that missed it are labelled

- **Full-context reader.** From GPT-5.6 on, OpenAI writes and looks up its prompt cache only at breakpoints, and with
  none set the only one falls at the end of the message, after the question. `answerFullContext` in
  `eval/runner/systems/baselines.ts` sent GPT-6.1 Sol the history and the question as one string, so every question on
  a conversation wrote the whole history to the cache again and no later question read it back. It now sends the same
  text as two parts, the history ending in an explicit `prompt_cache_breakpoint`, with `prompt_cache_options.mode`
  set to `explicit`, so later questions on a conversation can read the history from the cache. The Anthropic bodies,
  the particle-1 path, usage mapping and the budget ledger are unchanged.
- **Labels.** The scoreboard report, a note under README's scoreboard block, the dev smokes page and the corrections
  page now say that S2b full-context's published spend was measured without prompt-cache reads, so it overstates that
  arm's cost. W10c, the particle-1 replay report and README say their whole-history costs are for one question per
  history. No figure, accuracy or verdict changes. The W10b finding's checksum of the replay report is repinned for
  that report's new note.

## [0.10.194] - 2026-11-10

### Q1 eval VMs receive only the files their cells run, and a campaign that would miss one is refused before its lease

- A Q1 scoreboard cell's Ubicloud VM now gets only the tracked files under the campaign's `executes` paths and the few
  paths cells read beyond them (`Q1_VM_PATHS` in `eval/runner/shootout-cell.ts`), without `.git` or the benchmark
  docs, so each upload is a few MB instead of the whole checkout. `scripts/ubicloud/ubi-runner.sh run --only <file>`
  packs that list. A listed path with no tracked files, a tracked file missing from disk or an untracked file under a
  listed path stops the launch before any VM exists.
- A resume still sends the checkpoint and store snapshot it staged. They go into the synced checkout for an ordinary
  cell, or into the custody root for a sealed one.
- `reserve` refuses, with `CAMPAIGN_INVALID` and before any lease exists, a Q1 campaign whose `executes` leaves out a
  path the cell runner imports, and a cell whose commands name a script the VM would not receive. Most committed Q1
  manifests predate `eval/runner/providers` in that list, so a campaign frozen from a copy of one would otherwise fail
  on its VM after setup.
- No score or published result changes. A Q1 campaign frozen before this release needs a new campaign identity to
  launch or resume, because `eval/runner/shootout-cell.ts` and `scripts/ubicloud/ubi-runner.sh` are in its
  `executes`.

## [0.10.193] - 2026-11-09

### CI now runs all six Cat 25 trajectory probes, so a gbrain pin that breaks any one of them fails

- `test/eval/cat25-trajectory-routing.test.ts` runs every probe in the Cat 25 fixture through gbrain's real `think`
  pipeline, with no API key, and a failure names its probe. Before this, CI ran two of the six. At gbrain v0.60.557.0,
  `think` dropped the trajectory for team-size-trajectory-foundry and mrr-midpoint-nimbus while CI stayed green; at that
  version the new cases fail on exactly those two. No runner, score or published result changed.

## [0.10.192] - 2026-11-09

### The budget ledger prices OpenAI cache writes and long prompts everywhere, and stops a run whose usage it cannot price

- **OpenAI cache writes and long prompts.** Every OpenAI row in the ledger's price table now lists its cache-write
  rate for the default 30-minute lifetime and for the 12-hour lifetime, and its long-prompt rates above 272,000 input
  tokens, or says it has none. gpt-6-sol gets the write and long-prompt rates it was missing. A model whose row lists
  neither is refused before sending, like a model with no price, and so is a request that picks a cache lifetime with
  no listed write rate. Tool-call arguments and JSON schemas inside a request no longer count as cache settings.
- **Usage the ledger cannot price stops the run.** A response that reports a cache tier the ledger has no rate for, or
  a cache count in a place the ledger does not read, is charged at its full reservation, and the run sends no more paid
  requests. Both metering proxies close their lease and answer 402 in the same case. The batch lane charges such a
  result row its worst case and keeps going.
- **Older runners record the ledger's own cost.** Cat 40's agent loop and judges, p5-agent and p4-stream now record
  each response's cost the way the ledger settles it, cache writes and long prompts included. Before, they priced cache
  writes as plain input.
- **Live-recall ledger runs finish.** A live-recall run or judge session that owes no more calls closes its ledger run
  as finished, instead of leaving it open.
- **Three Q1 judge runners need a paid window.** Without `--keyless-upstream`, the calibration cell, the A6 second
  judge and the GST-1365 rejudge refuse to start unless they get `--paid-window` and `--window-cap-usd`, with their
  ledger cap and lease within the window's cap. The rejudge records a window's starting spend beside its ledger, so
  every stage under one window shares the window's cap whatever its output directory, and a crashed stage can resume
  its own lease.
- No published number changes, and the frozen cell manifests keep their bytes.

## [0.10.191] - 2026-11-09

### The README opens with a scorecard of agents with and without gbrain

- **Results first.** The README now opens with one sentence on what gbrain-evals asks, a short "What gbrain does",
  three takeaways and a results table with "Without gbrain" and "With gbrain" columns. Live recall phase 2 leads: Opus
  5.5 goes from 13.3% with no retrieval to 86.7% with gbrain's tools, and particle-1 from 9.3% to 68.0%. Rows whose
  experiment had no setup without gbrain say "not tested" instead of borrowing a baseline.
- **Plain words.** Internal names such as `recall_all@5`, W10a, N9, Cat 35, F6 and RS1 became plain descriptions, and
  caveats moved from table cells into numbered notes under the table.
- **Version detail moved.** The pin's commits outside the release, the defaults changed since each result and the
  capability list moved to [the gbrain under test](docs/gbrain-under-test.md). The pin table moved into a numbered
  quick start that needs no API keys.
- **Disclosures.** The gbrain, Particle and OpenAI lines appear once, in a closing section, as
  [disclosures](docs/disclosures.md) now says.
- **What it changes.** No score, verdict or stated ranking changes. Every figure is copied from its linked report.

## [0.10.190] - 2026-11-09

### Two pulls of one Ubicloud VM no longer run at once on Ubuntu 26.04

- **Fixed.** `scripts/ubicloud/ubi-runner.sh` now gives a VM's pull lock to the pull that creates the lock's `pid` file,
  which bash's `noclobber` opens with `O_EXCL`, so only one pull can create it. On Ubuntu 26.04, GitHub's
  `ubuntu-latest` image since 2026-11-09, `mkdir` comes from uutils coreutils 0.8.0, which can tell two pulls that start
  together that both created the lock directory. Both then wrote into the same local directory, and the
  `ubi-runner pull lock` test failed CI at random.
- **Test.** `test/eval/ubi-runner-pull.test.ts` adds a case that puts a `mkdir` on `PATH` that answers the way uutils
  0.8.0 does, then starts two pulls together. It fails without the fix.

## [0.10.189] - 2026-11-09

### The live recall findings now say which model and search APIs saw the questions and page text

- [The phase 2 findings](docs/benchmarks/2026-11-09-live-recall-phase2.md) said that no task, answer, page text or slug
  left the box. Phase 2 sent the task text and the brain's page text and slugs to Anthropic, OpenAI and Particle, and
  sent the gold answers and the models' answers to the judge models at OpenAI and Anthropic, under the consent its
  preregistration records. gbrain's own search also sent queries and candidate passages to Voyage AI, the brain's
  embedding and reranking provider. The page now says so.
- The [batch 1](docs/benchmarks/2026-11-06-live-recall-batch1.md) and
  [batch 2](docs/benchmarks/2026-11-07-live-recall-batch2.md) findings said that no question, page text, slug or result
  left the box. The runs' only model calls were gbrain's own calls to Voyage AI, which embedded each question form and,
  in configured search, reranked it with its candidate passages. Both pages now say so.
- Each of the three pages carries a dated correction note. No number, scorecard or preregistration changed.

## [0.10.188] - 2026-11-09

### Published OpenAI dollar figures that priced cache writes as plain input are corrected, and three keyless tools recompute every correction

- **Corrected.** OpenAI reports almost every uncached prompt token of gpt-6.1-sol and gpt-6-luna as a cache write, and
  it prices cache writes a quarter above plain input. Some published dollar figures for gpt-6.1-sol, gpt-6-sol,
  gpt-6-luna and gpt-6-astra came from code that priced those tokens as input, so they read low, by at most a quarter
  of their input dollars. Cat 40's price code also never applied OpenAI's long-context rate for requests over 272,000
  input tokens. No Cat 40 file records each request's size, so a Cat 40 figure whose sessions could have held such a
  request is now given as a range. Each affected report keeps its original figure beside a dated correction note, and
  [corrections](docs/corrections.md) lists them. Totals are given only as the percent they were low.
- **What it changes.** No score, verdict or stated ranking changes. On the Hard confirmation's M world, gpt-6.1-sol's
  dollars per success with gbrain are 1.30 to 1.37 times those with files (was 1.35), so gbrain is still slightly
  dearer for Sol. On the sealed confirmation, the stack's Sol dollars per cell are 1.04 times the frozen arm's at the
  recorded dollars and at both upper bounds; the committed data allow 0.87 to 1.24 times, inside the 1.5x
  envelope.
- **Recompute it yourself.** [The November 9 audit](docs/audit/2026-11-09-openai-cache-writes.md) lists every figure
  that moved. Its three tools, under `docs/audit/2026-11-09-openai-cache-writes/` (`beam-and-program-primary/`,
  `cat40/` and `other-runners/`), run with no API keys, read only committed files, and reproduce their committed
  `results.json` byte for byte.
- **Not changed here.** Claude figures don't move: Anthropic reports cache writes in a field every path already reads.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## [0.10.187] - 2026-11-09

### gbrain's read tools turn paraphrased questions about Garry's notes into right answers, and a summarising helper in front of gbrain costs grounded ones

- **Results.** [The live recall phase 2 findings](docs/benchmarks/2026-11-09-live-recall-phase2.md) report the
  preregistered run on 99 frozen tasks. On paraphrased questions, gbrain's `query`, `search` and `get_page` tools take
  claude-opus-5-5 from 13.3% to 86.7% correct (+73.5 points, 95% interval 63.9 to 82.5) and particle-1 from 9.3% to
  68.0% (+58.8, 48.5 to 68.8). A summarising helper between gbrain and the answering model lowers answers that are
  correct and cite only supporting pages by 14.3 points for claude-opus-5-5 and 14.4 for particle-1, with no measurable
  change in plain correctness. The public scorecards sit beside the findings, and the docs hub's live recall row now
  leads with them.
- **Public scorecards.** `bun eval/runner/live-recall/redact-scorecard.ts <scorecard.json> <scorecard.md> <out dir>`
  writes the public copy of a live recall task scorecard. It keeps each cell's answer cost per correct answer, drops the
  run's other cost fields, checks that the Markdown is what the repository renders from the JSON, and prints the hashes
  of both copies.
- **Fixed.** `tasks.ts judge` no longer judges again a call that hit the judge's output-token cap. Such a row stays a
  judge error, as the preregistration says. A judge check that grows past its first step no longer refuses its own
  `--truncation-waiver` as already used. The counted run had no truncated judge calls, so no published number changes.

### Live recall phase 2: OpenAI cache writes priced as the budget ledger prices them (GBEV-46)

- **Fix.** `eval/runner/q1/usage.ts` now reads `cache_write_tokens` inside `input_tokens_details` (and Chat
  Completions' `prompt_tokens_details`) as well as at the top level, so an OpenAI response's cache writes are priced
  at the model's cache-write rate instead of as plain input. The paid fixture smoke
  on 2026-11-08 had priced gpt-6.1-sol lower from its records than the ledger did, while Anthropic and
  particle-1 matched to the cent. The parser is shared, so Cat 40's agent loop and q1's readers, including the memory-qa
  results q1 reads, get the same fix; Cat 40's text-only claims judge (`runAgentText`) and `p5-agent.ts` still price an
  OpenAI judge's cache writes as plain input.
- **Test.** `test/eval/q1-usage.test.ts` prices the 13 real `usage` objects in
  `eval/data/live-recall-v1/provider-usage-2026-11-08.jsonl` both ways: the loop's price equals the ledger's for every
  response, and the totals equal that capture's ledger for each provider. It fails on the old parser.
- **Harness digest.** `HARNESS_FILES` now also hashes the cost path the runner prices with (`q1/usage.ts`,
  `usage-receipt.ts`, `metering-proxy.ts`, and gbrain's `model-pricing.ts`, `model-id.ts` and `embedding-pricing.ts`)
  and the shared `metrics.ts` its scorecard uses. Before this, the digest was the same with and without the cost fix. A
  keyless test checks that every runtime import of the agent loop, the budget ledger and the usage parser, relative or
  from gbrain, is in the list. The counted run's digest and commit requirements are under the
  preregistration's Frozen sample.
- **gbrain re-pin.** Phase 2 now measures gbrain 0.60.613.0 (`98dda48fb9fd`, schema 296), the version Wintermute's box
  runs after GBRA-108's upgrade, instead of 0.60.593.0. The preregistration's dated amendment, recorded before the
  freeze, lists the two changes arm B can see. The run kit's phase 2 commands load the new commit.
- **Judge check and Astra judge (R78).** `gpt-6-astra` now judges claude-opus-5-5 and particle-1 rows in place of
  gpt-6.1-sol, and `claude-opus-5-5` still judges gpt-6.1-sol rows. A new `tasks.ts judge-check` runs before the counted
  run on 20 frozen tasks: both judge models grade every answer again at effort high, and each counted judge is measured
  against the answers they grade alike (catch rate, false-fail rate and Cohen's kappa, at least 40 labels and kappa
  0.6 to pass). Only `judge-check.json` leaves the box, and `tasks.ts run` refuses to start without a passing one
  (`LR_JUDGE_CHECK`) unless GBEV-3 waives it. Every judge row records its served model version, every comparison
  reports the tasks that got worse and reads an interval that includes zero as "no measurable difference", and
  `tasks.ts estimate` shows each judge's cost on its own line and projects the judge check. The counted run's starting
  cap rises, the judge check has its own cap, and the box ledger has a program cap over both.
- **Label floor and truncated judge calls.** If a counted judge has fewer than 40 labels on either primary metric after
  20 tasks, the judge check adds 10 frozen tasks at a time, up to 40, under the same cap, and applies the pass
  rule once to the final set; `judge-check.json` lists every step. Every judge row records its 8192-token output cap and
  whether the call hit it. A truncated call is a judge error, `judge-check.json` reports each judge model's truncation
  rate, and above 1% the check fails and a judge check or counted run stops (`LR_JUDGE_TRUNCATED`). A counted run also
  refuses a judge check that stopped at its cap or misses one of its models, arms or the first 20 tasks, a judge-check
  run no longer writes a scorecard, and `tasks.ts judge` on a judge-check directory exits 7 when the check fails.
- **A judge check must finish, and truncation is never washed out.** `judge-check.json` counts only finished tasks
  (answered, judged and labelled in every arm and model) and passes only when every planned task finished, so a check
  cut short and then re-judged cannot pass on the tasks it reached. The truncation rate counts every judge call, earlier
  attempts on a re-judged answer included, and a resume or re-judge checks it before any new call. The terminal shows
  each model's own kappa under Astra.
- **Readings follow Holm.** A primary comparison whose interval excludes zero but whose Holm-adjusted p is 0.05 or more
  reads "not significant after correcting for multiple comparisons" (`not_significant_after_correction`), never as a
  measured difference; descriptive comparisons still read from their interval.
- **Truncation by model and effort, and GBEV-3's waiver.** The 1% truncation rule now applies separately to each judge
  model's medium-effort counted verdicts and its high-effort labels. A counted-judge split stops a run, and a label
  split fails the judge check. `--truncation-waiver <note>` on `run`, `judge-check` or `judge` lifts a stop for the
  truncations recorded so far, only with GBEV-3's note, recorded as `agent:GBEV-3` in `run.json` and the scorecard; the
  stop re-arms on new truncations, and truncated rows stay judge errors.
- **Primaries by task origin.** The first freeze on Garry's brain kept 38 of 100 tasks, because 65 of the gold pages
  carry `access: private`, so most cross_source and time_window tasks are being replaced with tasks a remote caller can
  answer. The scorecard's new `by_origin` block, and a markdown table beside the primaries, show the four primaries on
  the original tasks and on the replacements (marked `replacement: true` in the task file) separately, with counts by
  type.
  It is descriptive only, with no Holm correction and no verdict.
- **Gold clusters as the resampling unit.** In the rebuilt task file, 8 civic pages each serve as gold for two
  cross_source tasks. Tasks that share any gold page now form one gold cluster, and every interval and the p that Holm
  adjusts treat the cluster as one unit. That covers the comparisons' cluster bootstrap, the rates' intervals, and an exact sign-flip
  test over clusters in place of exact McNemar, which it equals when no gold page is shared. The freeze and the
  scorecard report the cluster count and the sizes of shared clusters, and compute the minimum detectable differences at
  the cluster count. A test shows that a shared-page pair is resampled together.
- **Second freeze recorded.** The preregistration's Frozen sample section records the second freeze on Garry's brain:
  99 of 100 tasks kept after one same-type top-up round (37 original, 62 replacements), 87 gold clusters, minimum
  detectable differences of 13.4 and 16.0 points, gbrain 0.60.613.0 loaded on a box whose own install is 0.60.618.0,
  and no part of GST-2059 on the box. The harness and its digest are unchanged.

## [0.10.186] - 2026-11-09

### gbrain pin moves to v0.60.623.0: Sol's multi-selector page reads now read, and Cat 25's trajectory gate passes

- **The product pin moves from `62637c96a` (v0.60.557.0) to master `d253ec0ff` (v0.60.623.0)**, 1,144 commits and 66
  releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are.
  gbrain's dependency list did not change, so `bun.lock` changes only the `gbrain` entry. v0.60.623.0 is gbrain's newest
  release (also its `latest-stable` ref, gbrain's alpha channel), and gbrain's CI passed at it. gbrain's soaked `stable`
  tag is v0.60.620.0, older than v0.60.622.0, the first release with the Cat 25 fix below, so the pin takes the newest
  release.
- **Sol's recorded page reads now read (gbrain#8509, v0.60.570.0).** Replayed with no keys through the pinned SkillOpt
  rollout registry, 435 of the 436 frontier-probe `get_page` calls and all 233 ceiling-calibration calls that v0.60.557.0
  refused for sending two or three window selectors now read one window; the one probe call that doesn't asks for a
  page that isn't in the brain. Of the calibration re-read's 305 Sol `get_page` calls, all refused at v0.60.557.0, 40 of
  127 in `briefing` and 32 of 178 in `fact-check` still refuse, for a zero-length `bytes`, a `section` or a `grep` beside
  `lines`. Every one of the replay's 2,105 recorded calls gets the same outcome at the pin as at `241cef5aa`
  (v0.60.570.0), and every read returns the same digest
  (`docs/benchmarks/2026-11-02-skillopt-ceiling/runs/get-page-replay/compare-570-623.json`). A replay sends Sol's
  recorded arguments, so it can't show how Sol would answer at this pin.
- **Cat 25's hermetic gate passes (gbrain#8912, v0.60.622.0).** `think` now keeps an entity's trajectory when the question
  names a month: the latest reading before the month joins the readings inside it, and pages the month leaves out still
  name the entities to read. `CAT25_DRY_RUN=1 bun eval/runner/cat25-trajectory-routing.ts` scores 6 of 6 probes at the
  pin with the trajectory injected on every one (wave mean 1.00, baseline 0.00) and every gate passes. At v0.60.557.0
  the same command injects it on 4 of 6, two probes end as system failures, and the gate fails.
- **Schema.** The range adds migrations v287 to v296, so a brain the pinned gbrain builds is at schema 296 (was 286).
  Fixture and CI brains are built fresh. Live recall refuses a counted brain whose schema differs from the gbrain it
  loads, so a counted run against a brain at another schema loads that brain's own release, as batches 1 and 2 did.
- **What else in the range can move a number on a rerun.** No published result was rerun here, and every published
  number keeps the commit it was measured at. A rerun at this pin would see these changes. Search's keyword arm adds a
  statement for identifiers a question names (`#412`, codes, emails, URLs), resolves hyphenated handles and ranks
  longer any-word retries by rare words (v0.60.575.0, no setting turns it off); every gbrain retrieval runner reaches it.
  `forget` strikes the claim's row in the page before the database changes (v0.60.578.0), which N5, N14, Cat 39 and the
  lifecycle runner reach. Refresh recovery, re-planning over gbrain's own commits and default publishing of a diverged
  checkout (v0.60.615.0, v0.60.618.0, v0.60.620.0) reach the refresh-barrier harness, whose results were measured at
  v0.60.614.0. A degraded read gains a `[gbrain degraded: ...]` text block (v0.60.563.0), which readers that keep
  every text block see (the 8k conversion arms, live recall's task arms, Cat 40). The brain owner's own credentials read
  private pages (gbrain#8917, v0.60.623.0); no harness here names an owner. G3's `two_range_read` cause can't be
  provoked through MCP or `gbrain call` at this pin, because gbrain#8509 reads the two-selector call, so a G3 run here
  would count none of those refusals against a reference measured at an older gbrain. G3's preregistered counted runs
  use v0.60.557.0 on their results branch.
- **Tests.** `test/eval/skillopt-rollout-empty-args.test.ts` reads a refusal through a `known_as_of` call beside `lines`,
  which refuses the same way at both pins, and its replay expects the 436 multi-selector calls to read; that replay
  fails at `62637c96a`. `test/eval/skillopt-tool-calls.test.ts` adds the pin's classes for Sol's 651 recorded calls: 472
  read, and 169 `known_as_of`, 8 hop-chain and 2 other calls refuse. The retired SkillOpt ceiling stages keep their
  v0.60.557.0 pin, so in this tree a paid stage stops at its pin check. In
  `test/eval/skillopt-ceiling-stages.test.ts` the five CLI tests of the checks that come after it (stage caps and attempt
  2's admission) run only in a tree at the stage pin, and a new test checks that a paid calibration and gate refuse at
  the pin check here, naming both commits, before they write a row. `test/eval/predictive-runner.test.ts` and
  `test/eval/predictive-cli-arm.test.ts` set G3's `two_range_read` expectation by the gbrain under test: below
  v0.60.570.0 both surfaces refuse the two-selector call with that cause, and from v0.60.570.0 on MCP and `gbrain call`
  read it. The CLI's repeated `--lines` still warns that it overwrites the first window and reads only the last, which
  G3 counts as that cause. `test/support/no-provider-keys.ts` blanks `WAKESHIFT_API_KEY`, which gbrain now reads for its
  wakeshift command, so the preload again covers every provider key gbrain reads at the pin.
- **Docs.** The hub sentences name the new pin. The settings page adds `search.keyword_phrase` (off in every bundle) and
  the keyword arm's identifier, handle and rare-word changes. README's memory trust row names `d253ec0ff` for its keyless
  check (Cats 37 to 39 pass). The docs index's SkillOpt method row says the multi-selector calls now read. The SkillOpt
  retirement addendum names the new pin and the replay's result at it, and says the calibration's 72 and the probe's 171
  remaining refusals are what a replay of Sol's recorded arguments shows, not a forecast of a live rerun.
- **Campaign identity.** `package.json` and `bun.lock` are in the F6 campaign's executed tree, so this release counts for
  F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed. Experiments preregistered at an
  earlier gbrain keep their own pins on their results branches.

## [0.10.185] - 2026-11-09

### A preregistered test of whether gbrain knows what is true now when facts change, with its harness

- **What this adds.** The changing-facts battleground asks whether gbrain at its stable release, reading 8,000 tokens of
  memory, answers "what is true now" more accurately than a memory-bank server, an extract-first server and a
  temporal-graph library, on sealed, made-up chat histories in which facts change in known ways. Its preregistration,
  `docs/benchmarks/2026-11-09-changing-facts-battleground-preregistration.md`, freezes when this release merges. No world
  has been minted and no cell has run.
- **Worlds and custody.** `eval/generators/changing-facts-gen.ts` builds worlds with an oracle for each kind of change
  (moves, corrections, repeated stale values and the rest), with public dev plans and fixture worlds under
  `eval/data/changing-facts-v1/`. `eval/custody/bg1/` mints, validates and pins sealed worlds, and the `bg1-dev` and
  `bg1` loaders load only pinned bytes.
- **Cells, judges and the verdict.** `eval/runner/q1/cells/bg1-cells.json` runs through the Q1 cell runner, and each
  reader's answers are graded by a judge from another model family. A deterministic value matcher, exposure checks, the
  decision rule with its power plan and pricing, the verdict and pilot analysis (`eval/runner/bg1/verdict.ts`) and a
  judge agreement check on public dev data come with it.
- **Paid windows.** Every entry point here that can spend real keys runs inside a granted paid window. A campaign gives
  every unit its window, world end and lease. A cell run checks the lease the metering proxy itself reports, and the
  keyless exemption holds only when the proxy reports loopback upstreams and placeholder keys. The canonical Gemini judge
  bills only `BG1_GEMINI_API_KEY`.
- **Keyless tests.** Every bun test process points `GBRAIN_HOME` at an empty directory and blanks every provider key
  gbrain reads at its pin, and a new test derives that list from gbrain's source.
- **Known gaps, fixed before any cell runs.** Four verdict and judge-check defects, a lease-sum check before boot and
  binding each lease to the generated cells file before a campaign starts are fixed at the start of the results branch,
  each with a keyless test, before the first paid cell.

## [0.10.184] - 2026-11-09

### Synthetic measures for the failures Wintermute reports, each checked against real results before it may gate (GST-2005)

- **What this adds.** Wintermute, the agent that runs Garry Tan's brain every day, described failures our evals don't
  model. Six seeded generators now build fictional brains for them:
  - G1, a stale fact on one page with the newer fact on another;
  - G2, missed recall under the real search conditions;
  - G3, writes that are refused or reported done without landing, on gbrain's command line and through its MCP tools;
  - G4, the wrong one of two same-named entities;
  - G5, latency at about 300,000 pages;
  - G6, gold that a remote reader can't see, counted by cause.

  Every scorer keys answers to a fixed schema, so no judge grades a counted cell, and each scorer passes the honest
  system and fails the mutation kit's fakes. Agent units run claude-opus-5-5, gpt-6.1-sol and particle-1 with k = 4 and
  report pass^k and cost per correct answer (`eval/runner/predictive/`, run guide in its README).
- **How a measure earns trust.** `eval/runner/predictive/verdict.ts` reads a measure as PREDICTIVE only when its synthetic
  effect has the same sign as at least 3 real contrasts whose intervals exclude zero. Those contrasts are named in
  `docs/benchmarks/2026-11-09-predictive-measures-preregistration.md` before any counted cell, and the live-recall
  batch 1 and batch 2 reference contrasts are exported with digests to `eval/data/validity-references/`. A measure whose
  references don't exist yet reads NO REFERENCE YET and gates nothing. The verdict refuses a hash-embedding control unless
  it is passed `--control`.
- **Live recall batch 3.** The live-recall runner gains a `batch3` protocol with `freshness` and `entity` questions and
  a per-arm stale-first rate. Its freeze records which side of GBRA-398's private-page change its gbrain falls on, and
  a counted run refuses a freeze from the other side. Its primaries are fixed in the live-recall preregistration's
  batch 3 amendment, before any batch 3 question was written.
- **Other new pieces.**
  - A command-line agent arm that runs gbrain with argv only: no shell, no provider keys and a throwaway home.
  - A schema grammar that tells gbrain 0.60.549.0 from 0.60.570.0 by the call shapes each accepts.
  - A paid runner with smoke, resume and ledger-cap pause.
  - A real-embedding (Voyage) path for synthetic recall runs.
  - A miss-log kit (`eval/runner/miss-mining/`) whose export carries only weekly counts by cause.
- **A cost fix.** OpenAI Responses usage reports cache writes in `input_tokens_details.cache_write_tokens`, and
  `eval/runner/q1/usage.ts` now counts them, as the budget ledger already did. Before this, a gpt-6.1-sol episode's own
  cost could read about 18% under the ledger.
- **Paid-run guards.** The Ubicloud launcher refuses to start beside a live VM of its owner, when the VM list can't be
  read, or while another launch of the same unit and mode holds its state lock. A resume refuses an episode log written
  against another gbrain version or commit. The Opus paraphrase writer refuses an existing output file. Cost per correct
  answer counts the spend of errored episodes, retried attempts included, and the preregistration says so. Two known gaps
  remain, and both are fixed before any counted cell. Spend on an episode the cap stopped partway isn't counted yet, and
  two paraphrase runs started at once on one output file can still overwrite each other.
- **What isn't measured yet.** No counted cell has run. A paid smoke of 18 agent episodes finished cleanly. G5's
  300,000-page build, its Ubicloud run and G2's Opus paraphrases are built but untested against real services. At
  0.60.557.0, gbrain's refusal codes don't separate `source_changed` from `scope_denied` the way Wintermute's labels
  do, so G3 maps them by their detail.

## [0.10.183] - 2026-11-09

### Failure causes: no-answer rows, not-run comparisons and stamped labeller gates

- **Taxonomy 2026-11-09.3.** The cause ids are unchanged. The version moves because some RS1 rows change class, and
  `report` refuses to pool labels across versions.
- **Retrieval timeouts count as timeouts.** A packed RS1 arm whose retrieval timed out is now `timeout_latency` (stop
  `timeout`), not a retrieval miss. Only a retrieval that the row records as failed is gbrain's `retrieval_miss`,
  with the `retrieve_error` tag.
- **A store arm's retrieval error is no retrieval miss.** Agent, own-answer and full-context arms retrieve inside the
  system, so their rows record no retrieval outcome. An agent that ran out of wall time counts as a timeout, and any
  other retrieval error there stays `unclassified` under `residual.no_answer`. A judged store-arm row no longer reads
  as a harness error because its row records no outcome.
- **Answers with nothing to judge.** An answer the cell never judges is tagged `no_answer`, carries no row text and
  never reaches the labeller. Such a row never counts as an answered abstention question, so an unsupported answer to
  an abstention question is no longer `citation_abstention`. With no other signal it is `unclassified` under
  `residual.no_answer`.
- **Not run is not "no failed row".** RS1's skipped `does_not_fit` and `budget_not_run` answers still count as
  skipped, and `classify` also writes each one as a `not_run` row (rule `not_run.<outcome>`, no cause, neither
  passed nor failed). In the same-task comparison the report shows that system as "not run" on the task and leaves it
  out of the compared rows, and the appendix marks it "not run".
- **Stamped labeller gates.** `agree` stamps the gate file with the taxonomy version and a hash of the labeller
  prompt, and refuses production labels from another taxonomy version. `report --gates` refuses a gate file that is
  unstamped or stamped with another taxonomy or prompt.
- **Retired flag refused.** `estimate` and `label` refuse `--labelset-per-stratum` instead of ignoring it, and
  `--labelset-per-family` must be a whole number of at least 1.

## [0.10.182] - 2026-11-09

### Failure causes: fixes before the first counted results

- **Taxonomy 2026-11-09.2.** The 18 cause ids are unchanged. The version moves because the rules below classify some
  rows differently, and `report` refuses to pool labels across versions. Labels gain `task_id` and failure rows may
  carry it: the task or question a row answers, the same for every arm and system that ran it. A row that hit the
  agent's turn cap carries the new `turn_cap` tag whatever its primary cause.
- **The report compares gbrain with the other systems on the same tasks.** For each cause it counts, per task and model,
  whether each other system and control in the same source failed the same way, another way, or not at all, and how
  many of gbrain's rows no other system shares. An appendix lists the top three's rows beside the other systems. Each
  cause also counts its turn-cap rows by category and says the cap is part of what those rows measure.
- **Provisional places.** A top-three place is marked provisional when the rows still waiting for the labeller could
  move it if they all got one cause the labeller can give. Those rows are listed, and a report with no model labels
  says once that its counts come from deterministic log rules alone.
- **Under-stress statuses.** `report --known` shows a status beside matching under-stress rows, such as a fix gbrain
  has already shipped, and every harness-error row there is marked as ours. Live-recall counts name the gbrain version
  their scorecard loaded, so two scorecards of the same questions stay apart.
- **The report checks the labeller gate itself.** `report` now refuses any model label whose labeller path and row family
  have no passing gate in `--gates` (the file `agree` writes). Gates are kept per path and per row family, so a family
  moved to gpt-6-astra is gated on that family's rows. A labeller never labels its own family's rows: `labellerFor`
  refuses gpt-6-astra for GPT rows.
- **No reasoning-only label for a row whose delivery is unknown.** When the source did not record whether the evidence
  reached the answering model, the labeller may answer that it never arrived, which counts as a retrieval or ranking
  miss. A row with unknown delivery and no recorded context stays `unclassified` instead of going to the labeller, and so
  does a row no labeller may read (no recorded text, or a private or sealed source), so it never waits for a label that
  cannot come.
- **Fairer label set.** The dev and held-out halves come from a second, salted hash, so they no longer follow the
  sampler. The default sample is sized per row family (100 rows, spread over its sources) so each family can reach 40
  held-out agreed rows.
- **Labeller outages show.** A failed call or an unparseable reply counts as pending in the report, and `label` exits 1
  when any row got no label. `parseLabel` reads a reason that contains braces.
- **Ranking.** A scorer artifact is the primary cause only when it is the row's only signal. Harness errors no longer
  count in a source's ranking shares, and `report` keys rows on source, run and case, so two nights of the same source
  both count.
- **RS1 adapter.** Each directory's rows, answers and judgments form one cell. An answer the cell never judged follows
  the outcome contract in `eval/runner/memory-qa/outcomes.ts`. A turn cap or context overflow is `timeout_latency`. A
  retrieval error is gbrain's miss. It carries the new `retrieve_error` tag and counts as `retrieval_miss`. An
  unsupported answer stays in the denominator with no row text, and it never reaches the labeller. A reader, judge or
  harness error, and any outcome not listed here, is `harness_error`. `budget_not_run` and `does_not_fit` (not
  applicable) are skipped. A failed `ingest_degraded` answer counts as `operations`.
- **Cat 40 adapter.** Each directory is one arm run: its results, transcripts and `experiment.json` (the row's gbrain
  commit) go together, and a key counts once per budget run, so two worlds that reuse cell keys stay apart. Legacy rows
  include their first session's tool calls. Gold slugs match only as whole slugs. A tool
  error counts as recovered only after a later success of the same tool on the same target, and recovery is unknown
  without a transcript that lines up call for call; an unknown recovery is `tool_contract` under its own rule.
- **Bug ledger.** `regression_check` must be `bun test <file under test/>.test.ts`, optionally with `-t '<name>'`,
  never a free-form shell command, because the nightly loop runs it.

## [0.10.180] - 2026-11-09

### Pinned per-reader judges, the paid-window guard and keyless tests move to main from RS1's results branch (#391)

- **Pinned per-reader judges.** An arm whose `frontier` block carries its own `judge_by_reader` map must also carry
  `frontier.settings`, the pinned `PER_READER_JUDGE_SETTINGS` (medium effort and an 8,000-token output cap), and
  `definitionProblems` refuses a mapped arm with other settings. `judgeAnswer` sends every pinned call at those
  settings, turns a reply cut off at the cap into a `judge_error` without retrying it, keeps truncated and refused
  replies out of the judge cache, and records the settings, the call count, cache hits, the judgment's view (gating or
  descriptive) and the model versions the provider returned. The cell runner, the re-read and campaign manifests pass
  the settings and views through and add a judge route cap for each pinned judge. No arm on main carries a map yet, so
  every arm sends exactly what it sent before; RS1's per-reader judgments gain the `view` and `judge_versions` fields.
- **The paid-window guard.** `eval/runner/paid-arm.ts` gains `paidWindowArgs`, `requireRs1Window` and `ledgerCaps`,
  and `bun eval/runner/rs1/paid-window.ts check` is their command line. A re-read (`eval/runner/q1/reread-cell.ts`)
  without `--keyless-upstream` now needs `--paid-window <unit> --window-cap-usd <n>` and refuses a `--ledger-cap-usd`
  above the window cap, exiting 2 before any lease or output. No other RS1 entry point on main calls the guard yet; #391
  wires RS1's mint, validation and cell entry points to it.
- **No provider keys in tests.** `test/support/no-provider-keys.ts` now runs first in every bun test process (the
  `bunfig.toml` preload). It blanks the five provider keys and makes `Bun.spawn` and `Bun.spawnSync` hand children the
  cleaned environment. `test/eval/live-recall-tasks.test.ts` sets its placeholder key with `||=`, because the preload
  leaves the key as an empty string.
- **Tests.** `test/eval/pinned-judge-settings.test.ts` covers the judge settings, `test/eval/paid-window-guard.test.ts`
  the guard and the re-read's window flags, and `test/eval/no-provider-keys.test.ts` the preload.
  `test/eval/rs1-cells.test.ts` expects the per-reader views. No result, score or verdict changes.

## [0.10.179] - 2026-11-09

### Every failed eval row can now be given a cause

- **New library.** `eval/runner/failure-causes/` gives each failed row one primary cause from 18, or `unclassified`,
  chosen by the earliest pipeline stage that broke. Later signals stay on the row as secondary causes. Each cause maps to
  a failure mode in the gap map (F1 to F16), or to `eval` when our own harness, judge or scorer failed. The taxonomy is
  `docs/failure-causes/TAXONOMY.md`, rendered from `taxonomy.ts`, and a test pins its cause ids.
- **Logs first, a model only for the rest.** Deterministic rules read tool errors, refusals, retrieval records and write
  records with no model. A cross-family labeller (gpt-6.1-sol labels Claude rows, claude-opus-5-5 labels GPT and
  particle-1 rows) labels only rows where the right evidence reached the answering model. `agree` reports a gate for
  each labeller path the production labels used. A path passes with a kappa of at least 0.6 on at least 40 held-out
  rows that Opus and gpt-6-astra agree on, counting only rows where both of those calls returned a cause. A path with
  no gate fails, and so does an empty label set. Moving a failing path to gpt-6-astra is a step taken before that
  path's counts are published; nothing switches it automatically. Row text goes to the labeller fenced as untrusted. A
  private or sealed row is never sent, and a source whose root or file resolves to a named RS1 custody or sealed path is
  never read.
- **Adapters and ranking.** The refresh barrier agent check, RS1, Cat 40, SkillOpt's forced probes and the live recall
  scorecard each read into one `eval-failure/1` row shape, from a source manifest with file hashes. Only gbrain runs
  under natural conditions are ranked. Forced probes go in a separate under-stress list and other systems in a contrast
  table, and a private source contributes counts only. `unclassified` rows stay in the full table but never enter the
  top three or an issue draft, and `report` counts each row once when label files overlap. The untitled-capture
  duplicate that the refresh barrier results disclose counts as `harness_error`.
- **Command line.** `bun eval/runner/failure-causes/cli.ts` runs `taxonomy`, `classify`, `estimate`, `agree`,
  `report` and `label`. Only `label` makes provider calls, and it refuses without `--paid` and an open budget run.
- **Bug ledger.** An entry may carry `cause`, `rule_id` and `regression_check`, so a fix from a weekly top three
  keeps a check that the nightly loop can rerun.
- **Refactor.** `adjudicateEpisode` moved to `eval/runner/refresh-barrier/adjudicate.ts`.
  `scripts/refresh-barrier-partc-adjudicate.ts` re-exports it and still reproduces the published Part C adjudication
  exactly.

## [0.10.178] - 2026-11-08

### gbrain's refresh write barrier passes its preregistered test, and the findings recommend turning it on

- **What we learned.** With `persistence.refresh_barrier` on, gbrain at `773a29ee` holds a write made during a refresh
  instead of refusing it. It lost, stuck, duplicated or overwrote no write in 2,000 counted concurrency trials on Postgres
  and PGLite. `worktree_refreshing` refusals went to 0, and the p95 wait for a write's first answer during a refresh fell
  from about 10 s to 76 ms (Postgres) and 35 ms (PGLite). Retrieval scores didn't change. Agents did far better with a
  held write than a refused one: gpt-6.1-sol's strict success went from 4 to 60 of 60 tasks, and claude-opus-5-5's from
  15 to 37 adjudicated (14 to 28 raw). The report is `docs/benchmarks/2026-11-08-refresh-barrier-results.md`, and the
  docs index row moves to "Saving, using, and improving memory".
- **What didn't work.** The first counted run, at gbrain `431cb3f9`, read FAIL on two writes that stayed pending after an
  aborted refresh, which gbrain fixed in `773a29ee`, and on four overwrites that matched a fault in our own detector. The
  two runs are never pooled. The preregistered scorer counts an untitled capture as a duplicate fact, which works against
  the flag, and the results stand as scored.
- **Harness changes, each made before the counted run it affects.** Writers start gbrain's persistence consumer as
  `gbrain serve` does, a scripted cron commit waits for gbrain's Git index lock instead of failing the trial, the trial
  start time is written atomically, and the overwrite detector no longer blames a marker that a blind put carried back.
  The preregistration's Amendments 1 to 6 record each change before the counted run it affects.
- **New scripts.** `scripts/refresh-barrier-b1-guard.ts` waits for an idle machine before it runs the retrieval
  latency check, and marks the run invalid if other work ran during either arm. `scripts/refresh-barrier-partc-adjudicate.ts` applies the agent check's
  preregistered adjudication rule; it reads a model as incomplete unless all 60 counted task pairs are present at the
  tested build, and keeps a fact written twice or a context overflow as a failure.

## [0.10.177] - 2026-11-08

### Every report opens with its two or three takeaways (GST-1933)

- **What report writers do now.** `CLAUDE.md`'s "Shape of a benchmark report" opens every report, finding file and
  investigation write-up with 2 or 3 bullets in the form "We learned X. You should do X." What works comes first,
  including where gbrain, gstack or our harness help people building agents, and what didn't work comes second, stated
  plainly. A null result leads with the useful lesson the data supports, with its number, and states the null right
  after it. The preregistered primary result is always one of the bullets, with its interval; a secondary or
  exploratory result is labeled and shows its interval; a null without a preregistered margin reads "no measurable
  difference"; and disclosures follow `docs/disclosures.md`.
- **Costs.** A report shows a cost only where it is part of the lesson, such as cost per correct answer, and
  "Reproduce and inspect" asks for observed run time instead of time and cost. Program totals, budgets, caps and spend
  stay out of public docs, commit messages and PR bodies. Raw receipts and ledger files keep their recorded fields.
- **Templates.** `docs/benchmarks/PREREGISTRATION-TEMPLATE.md` adds a required "Public lesson" section (what a
  builder would learn and do differently either way), and its Budget section describes the ledger, a cap that pauses
  the run until it is extended and how the run resumes, instead of asking for dollar amounts.
  `docs/benchmarks/cat40-hard/REPORT_TEMPLATE.md` opens section 1 with the takeaways, moves ledger reconciliation to
  the tracking issue and asks for observed run time. No existing report, finding, README result or number changes.

## [0.10.176] - 2026-11-08

### RS1 is preregistered again as one claim: is gbrain within 3.5 points of the two leading memory servers (GST-1886)

- **What it will test.** `docs/benchmarks/2026-11-08-rs1-narrow-preregistration.md` asks whether gbrain at its `stable`
  tag (`27f8b9d6`), reading 8,000 tokens of memory, is at most 3.5 points behind both the memory-bank server and the
  extract-first server on up to 33 newly minted, sealed BEAM-1M conversations, under BEAM's judge and frontier judges.
  It is a non-inferiority test, so all four one-sided 95% lower bounds must sit above -3.5. Nothing has been minted and no
  RS1 cell has run.
- **The harness.** `eval/runner/q1/cells/rs1-cells.json` (from `bun eval/runner/q1/cells/rs1.ts`) holds the four
  counted cells, the four stage 1 cells and particle-1's re-read plans. The `beam-rs1` loader reads the custodian's
  kept list from the filled manifest across 48 mint slots, and cells run in launch units of five kept conversations.
  `eval/runner/rs1/iut.ts` is the decision rule, `power.ts` the power model and pilot sizing, `pricing.ts` the price and
  the spend check-in, and `verdict.ts` the verdict and pilot reports.
- **What the verdict refuses.** `verdict.ts` reads only receipts that hold exactly the first N_final kept conversations
  of the filled manifest, from whole launch units (no `--limit`) whose run config and instrument match the committed
  cell definition, with paid, valid, non-overlapping particle-1 re-reads. A question that one system row lacks is a
  `row_missing` drop on that side, a failed retrieval counts as 0 in the delivered-context gate, and the first table
  prints n/a where a unit's meters or a re-read's spend are missing. The pilot refuses a kept list shorter than wave A's 20.
- **Caps.** The counted block stops at 1.5 times its cells' own estimate (the re-reads spend from their own
  ledgers). Stage 1's cap covers the dry-run campaign and its re-reads together, and
  `reread-cell.ts` refuses a stage 1 re-read ledger cap above the re-reads' share.

### The RS1 mint stops answering once the chat passes BEAM's truncation limit (GST-1154, GBEV-36)

- **What it wasted.** The truncate step of `eval/custody/rs1/rs1_mint.py` runs BEAM's `count_chats_tokens` (b2da22e), which keeps a chat's turns in order until the running count (tiktoken's gpt-4o-mini encoding over each turn, for a gemini model) passes 1,040,000 tokens, and drops the rest. Stage 0 measured about 168k tokens a batch on a fixed-code conversation, so the cut falls inside batch 7, and batches 8 to 10 were generated and thrown away.
- **The stop.** BEAM answers batch b from plans 0 to b only (the `previous_plans` loop in `main.answer_generation`), so no later batch feeds a kept turn. Before each answer batch and after the last, the answer step runs BEAM's own `convert_chats_pickle_to_json`, `add_ids_to_chats` and `count_chats_tokens` (with `GEN_MODEL` and `TRUNCATE_TOKENS`, as the truncate step calls it) on a scratch copy of the chat inside custody, and stops once that truncate writes `chat_trunecated.json`. The batches it kept and the turns in the last one are read from that file. BEAM's printed count is recorded for information only. A rerun of a chat that has already passed the limit answers nothing. The check takes about a second a batch. The truncate, probe, select and rubric steps are unchanged, and message ids are still renumbered in chat order.
- **Where the stop is recorded.** The answer step's manifest entry records `early_stop`: the batches answered and planned, the batch and turn at which BEAM's truncate cuts, the batches and turns it keeps, BEAM's printed count and the limit, or null when the chat never passes the limit. `check-gaps` checks an early-stopped answer step against the batches it answered and prints `early_stop=<batches>` or `early_stop=none` on each answer line. `validate.ts` already counts a conversation complete once its rubric step is done, whatever its batch count.
- **`rs1_mint.py check-early-stop --out <dir> [--conv cNNN] [--beam-dir <dir>]`** replays the stop on a mint's finished answer steps with no model call. It finds the batch after which the stop would have ended the step, runs chat_json and truncate on the full chat and on that prefix in scratch directories inside the conversation, and prints byte equality and both sha256s for each of the four files truncate writes, counts and hashes only. It exits 1 when a file differs. Run it with the mint's venv python, `<dir>/tooling/venv/bin/python`.
- **Tests.** `test/eval/custody-rs1-early-stop.test.ts` checks keylessly, with a stubbed BEAM, that a chat passing the limit in batch 7 requests no later batch (on main it requested batches 8 to 10), that the stop is recorded, that a rerun answers nothing with or without the manifest entry, that a chat that never passes answers all 10 batches, that `check-gaps` passes and that `validate.ts` loads the conversation as complete. Where a BEAM checkout and venv exist (`RS1_BEAM_DIR`, `RS1_BEAM_PYTHON`), it also runs BEAM's own code and tokenizer on 80-turn chats: `chat_trunecated.json`, `chat_trunecated.pickle`, `plan_new_trunecated.pickle` and `plan_new_trunecated.txt` come out byte-identical for the early-stopped chat and the full one with the cut at batch 7's first, last and fourth turn, and a chat that never passes the limit writes no truncated files and the same `chat.json`. CI's test shards have neither, so they skip that block. The stub BEAM in `test/eval/custody-rs1-gap-check.test.ts` gains the chat_json and truncate calls the answer step now makes, and its `check-gaps` line the `early_stop` field.
- **Cost.** Stage 0 projected that the stop lowers the mint's cost per conversation. c003's finished run measures where the cut actually falls. RS1's pricing (`eval/runner/rs1/pricing.ts`) is updated on its own branch.

### beam-checkout.sh replaces a stale BEAM directory only when it is a real git directory (GST-1154)

- **Replacing a stale checkout deletes only a real git directory.** `beam-checkout.sh` strips trailing slashes from `<dir>`, then deletes a directory made from another path list, or a full checkout from before F28, only when it is not a symlink, `pwd -P` does not resolve it to `/`, and it holds `.git`. Anything else is refused and nothing in it is deleted, so a wrong `<dir>` can't lose files. The same check guards the refusal that deletes a checkout holding an excluded file, and stripping the slash closes the bypass where `link/` passed the symlink test. `test/eval/custody-rs1.test.ts` checks each case on disk: a directory without `.git` and a symlink, with or without a trailing `/`, keep their contents; `/` and a path resolving to it are refused before any `rm`; and a stale checkout whose mark names another list is still replaced.

## [0.10.175] - 2026-11-08

### The offline skill ranker eval fails its preregistered bars on the no-skill gate (GST-1860)

- **What it measures.** `docs/benchmarks/2026-11-07-skill-ranker-offline.md` tests whether a word-matching ranker can
  pick an acceptable skill from catalogs of 250, 750 and 1,500 public skills for 300 synthetic turns, and whether a
  "no skill applies" gate can tell when none fits. Labels come from a blind judge, and the test split was frozen by hash
  before scoring. Spend stayed under its cap.
- **What it found.** As preregistered, Step 1 fails: no deployable arm passes, because the preregistered gate hides
  every skill turn and the repaired gate still fails bar 1 at 250 and 750 skills and the false-suggestion spread bar.
  With the gate off, BM25F over name, description and a 4 KB body slice puts an acceptable skill in its top 5 on 48%,
  52% and 58% of skill turns, 14.8 to 40.0 points above the best static list at matched tokens. The R48 verdict is
  FIX-METHOD, with the word-matching gate a CUT-CANDIDATE.
- **How to rerun it.** Scripts, frozen data, results and licences are in `docs/benchmarks/2026-11-07-skill-ranker-offline/`.
  Rescoring is free and refuses a test file whose hash changed.

## [0.10.174] - 2026-11-08

### Where four coding harnesses stop listing every installed skill (GST-1860)

- **What it measures.** `docs/benchmarks/skill-listing-truncation.md` records how the skill listing that Claude Code
  2.1.312, Codex 0.165.0, OpenClaw 2026.10.6 and Hermes v2026.9.24 put in their own prompt changes as a catalog grows from
  50 to 1,500 synthetic skills: the names listed, the descriptions cut and the listing's size. Each harness ran one turn
  against a local capture server, so no model was called.
- **What it found.** All four list skills alphabetically, and all four cut descriptions, drop names, or both, at 300
  skills or fewer. Claude Code and Codex meet the plan's preregistered rule for a per-turn resolver hook.
- **How to rerun it.** The catalog generator, capture server, runner and per-harness results are in
  `docs/benchmarks/skill-listing-truncation/`. Its README says how to rerun with the pinned versions, one run at a time.

## [0.10.173] - 2026-11-08

### Live recall phase 2: a preregistered harness for whether gbrain retrieval changes answers (GBEV-46)

- **What it measures.** `eval/runner/live-recall/tasks.ts` sends each private task, in an exact and a paraphrased form,
  to claude-opus-5-5, particle-1 and gpt-6.1-sol in four arms: no retrieval (A), gbrain's own `query`, `search` and
  `get_page` (B), a summariser with B's tools in front of a tool-less answerer (C), and the top five pages of one search
  pasted in (D). A judge from another family (gpt-6.1-sol for Opus and particle-1, claude-opus-5-5 for Sol; particle-1
  never judges) grades each answer against Wintermute's gold facts and checks every cited page against a snapshot taken
  when the answer was given. An inline `[x]` counts as a citation only when x holds a `/` or names a page the episode
  saw, so a note such as `[TBD]` is not one. The [preregistration](docs/benchmarks/live-recall/PHASE2-PREREGISTRATION.md) fixes four
  Holm-corrected primaries on the paraphrase form (B minus A on correct, C minus B on correct and grounded, for Opus and
  particle-1), the prompts and judge prompt verbatim, a starting cap for the counted run and a cost gate. No counted
  run has happened.
- **Privacy.** Every gbrain read runs as gbrain's untrusted remote caller (`remote: true` through the MCP dispatcher), so
  gbrain hides pages flagged private and unsafe chunks from the models and the judge. The runner deletes
  `GBRAIN_REMOTE_PRIVATE_PAGES` from its process and refuses a brain whose config relaxes it (`LR_PRIVACY_RELAXED`),
  at the start, before every task and after every episode, writing nothing for that episode. gbrain caches the setting
  for 30 seconds, so pages it serves inside that window can reach a model before the runner notices. B and C's tools
  carry no `source_id` or `source_ids` and D's search is scoped the same way, so every read stays in the reader's own
  source. The freeze drops tasks whose gold page a remote caller cannot open there, records only the count, and prints
  `gold pages reachable from the reader's source: k of n`; a gold page that lives only in another source stops the
  freeze, or the run, with `LR_GOLD_OUT_OF_SOURCE` before anything is written. A freeze that keeps fewer than 100
  tasks prints a notice to replace tasks and freeze again before accepting lower power; under 60 still exits 5.
- **Money.** Every request, gbrain's embeddings and rerank calls included, goes through the budget ledger's paid-request
  guard. A refused reservation is a cap stop (`LR_CAP_STOP`, exit 6), including a refusal inside an embedding, which
  gbrain would otherwise absorb as a keyword-only search. A cap stop pauses the run at its cap instead of ending it
  (Garry, 2026-11-07: "Eh don't cut corners to stay just under the limits we treat it as a guideline"): once GBEV-3
  extends the cap, `--resume --window-note <extension id> --budget-usd <new cap>` (or `tasks.ts judge` with the same two
  flags) raises the ledger run's budget through the ledger, records the extension in `run.json` and in the scorecard's
  run identity (`final_cap_usd`, `cap_extensions`), and reruns only the episodes the cap refused. Each run directory has
  its own ledger run, so every cost sum (the scorecard's ledger total, `cap-stop.json`, the `LR_CAP_STOP` line and the
  final ledger line) counts that directory's spend across all its sessions and nothing else on the ledger. The
  paraphrase pass runs before the exact pass, so a cap stop cannot cut a primary. `tasks.ts estimate` projects the
  counted cost from the smoke and stops with `LR_COST_GATE` past 75% of the cap.
- **Errors.** Only a model-caused 400 counts as a no-answer, and the scorecard shows each cell's count of them. A
  provider that refuses the key, the model or the account (401, 403, 404, another 4xx, a credit or billing 400,
  OpenAI's 429 `insufficient_quota` after the retries, or particle-1's own 402 for an empty prepaid balance) on an
  answer, summary or judge call stops the run with `LR_PROVIDER_REJECTED` (exit 3) and no record, so `--resume`
  reruns the episode; a metering proxy's 402 stays a cap stop. A network failure, an unreadable response or a
  non-retryable 5xx is a harness error that reruns; particle-1 requests that may have billed stay `timed_out` and are
  never resent. A B, C or D episode whose searches report a failure stage, or in B and C return no meta, is degraded
  whatever its stop, unless it timed out or hit a harness error. An episode that degrades sends the public probe again,
  and if the probe degrades too the run stops (`LR_EMBEDDING_UNAVAILABLE` or `LR_ARM_PREFLIGHT`) with that episode
  unwritten, so a refused embedding or rerank key leaves no degraded records behind. A judge failure other than a cap
  stop during `tasks.ts judge` stops new judge calls and is raised only after the calls in flight finish, so the
  paid-request guard outlives every call. A records file whose last record lost its newline gets one before the next
  append. A `--resume` whose harness digest, gbrain version or commit, schema version, barrier kind, reader's source,
  configured retrieval settings, models, arms, forms or kept tasks differ from the first session stops with
  `LR_FREEZE_MISMATCH`.
- **Custody.** `task-scorecard.ts` writes `live-recall-task-scorecard/v1` only after a structural allowlist check and a
  needle scan over every task form, gold fact, task id and slug the run saw.
- **Cat 40 loop.** An opt-in `openaiStore: false` sends `store: false`, asks for encrypted reasoning items and resends
  the accumulated input instead of `previous_response_id`. With it unset, request bodies are unchanged (the existing
  byte-identity test passes). With `classifyStops` on, a run that ends on a provider error records its status and
  whether it refused credit or billing (`provider_error`); OpenAI's 429 `insufficient_quota` records it too, and its
  stop stays `harness_error`.
- **Fixture and tests.** `eval/data/live-recall-v1/tasks.jsonl` holds the twenty public questions as tasks plus one whose
  gold page (`phase2-pages/notes/board-compensation.md`) is flagged private. `test/eval/live-recall-tasks.test.ts` runs the
  whole harness keyless with scripted providers behind the guard, including each provider-error path, a privacy
  relaxation during the run, a resume with changed identity, a gold page in a second source, a failed search before a
  turn cap, the citation rule, a judge key refused while re-judging, a records file cut before its last newline, a cap
  stop paused and continued past an extension without re-answering, a cap stop while judging resumed judge-only, and cost
  sums that leave out a second run directory on the same ledger.
  `brain.ts` gains nine abort codes; RUN-KIT and SCORECARD gain phase 2 sections.

## [0.10.172] - 2026-11-07

### Live recall batch 2: results, and a preflight probe that stays inside gbrain's keyword bound (GBEV-43)

- **Results.** [Batch 2 findings](docs/benchmarks/2026-11-07-live-recall-batch2.md): 50 new questions run on Garry's
  brain on gbrain 0.60.593.0. Both preregistered comparisons hold. On paraphrases, vectors lift the lexical hybrid from
  16% to 34% (+18, interval 4 to 32, Holm p 0.036), and configured search lifts it to 48% (+32, interval 16 to 48, Holm
  p 0.0024). Configured search finds the page in its top five for 68% of forms, with 88% exact and 48% paraphrased. Its
  paraphrase gap is 40 points, which went to GBRA-108 as an observation. Batch 1's all-forms P1 doesn't replicate (+6,
  interval −4 to 16; R48 KEEP).
- **Secondaries.** The same questions on 0.60.577.0 give identical success@5 in every arm and form, so the upgrade
  changed nothing measurable. Pooled with batch 1 on 0.60.577.0 (100 questions), vectors' paraphrase gain is 20 points
  (10 to 30).
- **Scorecards.** `docs/benchmarks/2026-11-07-live-recall-batch2/` holds both runs' scorecards, the pooled analysis
  and the version comparison. All of them pass `validateScorecard`.
- **Preregistration.** The batch 2 amendment records the probe change, plus the counted run's commit (`bbde967d`) and
  harness digest, written before the run. Batch 1's findings and the docs index point at the batch 2 results.
- **The probe.** `PREFLIGHT_PROBE` is now `zqxjvk wfpqyz`. The old probe, `live-recall arm preflight probe`, shared
  common words with Garry's brain. On gbrain 0.60.593.0 it stopped two attempts with
  `LR_ARM_PREFLIGHT: configured_window degraded (keyword_arm_failed)` before any question ran. The first attempt's log
  shows its all-time windowed keyword statement hitting gbrain's keyword statement bound (8 s by default). The second
  started with no gbrain job active. Made-up words are rare enough that the keyword, title and windowed statements find
  nothing or next to nothing through the index. Each arm's search statements still run, so a missing grant still fails
  the preflight, and the reranker still runs on the vector leg's candidates. A keyless test checks that neither word
  appears in any fixture page or question. RUN-KIT's step 2 describes the probe, and its `LR_ARM_PREFLIGHT` entry says
  `keyword_arm_failed` can also be the keyword statement timeout and how to tell the two apart. The probe never
  counts.

## [0.10.171] - 2026-11-07

### Refresh barrier Amendment 1: harness fixes, the Part C runner and the B2 ledger path (GBEV-44)

- **Amendment 1.** G is now the first gbrain master commit that contains #8765 (barrier wave 2). Every result carries
  G's sha and the harness digest. `analyze.ts` needs `--gbrain-sha`, applies the decision rule to Parts A, B and C
  together and lists every reason.
- **Part A harness fixes.** They close the integrity notes PR #379 shipped open: one `PROVIDER_KEYS` rule for every child
  and in-process run, `bun --no-env-file` for the publish child, resume refusals for a result without this run's
  provenance or a finished result that is gone, failure classes that no longer depend on gbrain's write-through report,
  and a settle wait that also covers non-Git effects.
- **Part B.** B2's real-embedder run goes through its own budget ledger run, `gbev44-refresh-barrier-b2` ($5). Two
  invocations started together share one ledger run and one cap. A cap stop reads INCOMPLETE, and a ledger refusal
  without one reads FIX-METHOD, with no margin read from partial scores.
- **Part C.** `agent.ts` runs agent episodes per model and arm under the budget-ledger guard, and `analyzePartC` runs
  the paired bootstrap. particle-1 is dropped from Part C, a money cut ordered by GBEV-3.
- **Not measured yet.** No counted trial and no paid call has run. PR #383 lists its review findings as open notes.

## [0.10.170] - 2026-11-06

### Refresh barrier: a preregistered test of gbrain's write barrier, with a keyless harness (GBEV-44)

- **The preregistration.** `docs/benchmarks/2026-11-06-refresh-barrier-preregistration.md` fixes the question before any
  counted trial: does `persistence.refresh_barrier` keep writes from being lost, stuck or overwritten while a worktree
  refresh runs, without slowing quiet writes? It names the arms (flag off and on, on Postgres and PGLite), the failure
  classes, the bars, the quiet-latency gate and the stop rules. G, the gbrain build under test, is the first master
  commit that contains #8682, #8705, GBRA-341's fixes and GST-1623's fixes for the flag-on items; Amendment 1 records
  its sha before the first counted trial.
- **The harness.** `eval/runner/refresh-barrier/` runs seeded concurrency trials, named cases and quiet latency blocks
  as child processes and checks every write against the database, the client's view and Git. It needs no model or
  embedding keys. `test/eval/refresh-barrier.test.ts` covers the schedule, the analysis gates and bounds, the run plan
  and counted-run integrity.
- **Not measured yet.** No counted trial has run. The review notes on PR #379 go into Amendment 1 before any counted
  trial.

## [0.10.169] - 2026-11-06

### Live recall: batch 2's frozen sample is in the preregistration (GBEV-43)

- **The frozen sample.** Wintermute froze batch 2 with `run.ts freeze --protocol batch2` at gbrain-evals `07bed75d`,
  before any batch 2 search, and the batch 2 amendment in `docs/benchmarks/live-recall/PREREGISTRATION.md` now records
  it: 50 questions (100 question forms), 10 of each type, all 10 time_window questions windowed, and the question
  file's sha256 (`dd69701c55534429fb758ca8335af175a3dfcc3c9aca6c9c2d2fc81bf3f11099`). The runner refuses a different
  question file or a run whose protocol is not `batch2`.
- **Minimum detectable differences.** A table gives the minimum detectable difference in success@5 at N = 50: 12.5,
  17.7 and 21.7 points for P1 and P2 on paraphrase forms at 10%, 20% and 30% discordant pairs, and 8.9 to 12.5, 12.5
  to 17.7 and 15.3 to 21.7 points for batch 1's P1 replicated on both forms. Wintermute's aggregate notes on the sample
  sit beside it, including the five gold pages swapped out because email pages from 2026-10-30 onward do not resolve.
- No code, existing number or decision rule changed. Phase 2 stays held until batch 2 lands and GBRA-108 answers on
  the paraphrase gap. The preregistration still reports no batch 2 result.

## [0.10.168] - 2026-11-06

### Live recall: batch 1 results, an arm preflight, and batch 2's preregistered primary (GBEV-43)

- **Batch 1 results.** `docs/benchmarks/2026-11-06-live-recall-batch1.md`, new, reports the first counted live-recall
  run on Garry's brain (gbrain 0.60.577.0 at `52b9ccae`, 50 questions in 100 forms, 2026-11-06). Configured search
  (`tokenmax` with rerank-2.5) finds the answer page in its top five for 76% of forms (95% interval 66 to 85): 90% of
  exact forms and 62% of paraphrases. P2, `configured` minus `hybrid_lexical` on paraphrases, holds at +50 points
  (36 to 64, Holm p 0.0002). P1, `hybrid` minus `hybrid_lexical` over both forms, is +10 (1 to 20, Holm p 0.092)
  and does not hold; its R48 verdict is KEEP (underpowered). The first counted attempt measured nothing, because the
  role lacked EXECUTE on one of gbrain's helper functions. Both scorecards sit beside the report.
- **Arm preflight.** `run.ts run` now sends one public probe query through every arm before the first question. If
  any arm errors, is refused a model call, fails its reranker open or reports a failure stage, the run aborts with the
  new `LR_ARM_PREFLIGHT`, naming the arms and gbrain's stage names. A missing grant like the one in batch 1's first
  attempt now stops the run before it uses the question set.
- **Batch 2's protocol.** `run.ts freeze --protocol batch2` records the protocol in `freeze.json`. The counted run
  takes it from there and refuses a `--protocol` flag that disagrees (`LR_FREEZE_MISMATCH`). Under `batch2` the
  scorecard's P1 is `hybrid` minus `hybrid_lexical` on paraphrases (`p1_hybrid_vs_hybrid_lexical_paraphrase`), P2
  is unchanged, and batch 1's both-forms P1 becomes the secondary `batch1_p1_hybrid_vs_hybrid_lexical`. Every
  scorecard now carries a top-level `protocol`. The preregistration's new batch 2 amendment fixes all this before
  batch 2 is frozen. It also moves batch 2's counted run to the gbrain the box runs after its upgrade to v0.60.593.0,
  keeps the pool to runs on one gbrain commit, and labels batch 1's P1 replication as compared across versions.
- **Pooling.** `run.ts pool --a <run dir> --b <run dir>` scores two counted runs on different question files as one
  set, with batch 2's comparisons all secondary, and writes an aggregate `pool.json`. It refuses fixture controls, and
  runs on the same file or with different gbrain commits or search settings (`LR_POOL_MISMATCH`).
- Arms, metrics, eligibility and custody are unchanged. The fixture control still scores success@5 of 35.0%, 75.0%,
  87.5%, 77.5% and 85.0%.

## [0.10.167] - 2026-11-06

### Live recall: the frozen sample and the counted run's barrier are in the preregistration (GBEV-43)

- **The frozen sample.** `docs/benchmarks/live-recall/PREREGISTRATION.md` now records the sample for the first counted
  live-recall run, taken from Wintermute's `run.ts freeze` output at gbrain-evals `d4651999` before any counted search:
  50 questions (100 question forms), 10 of each type, all 10 time_window questions windowed, and the question file's
  sha256 (`88eaa30c34d85d303aff2a0faf81e9adfe6a5815dadc5196879c827e6f02ae9f`), which the runner checks before it
  searches. A table gives the minimum detectable difference in success@5 at N = 50 for P1 and P2 at 10%, 20% and 30%
  discordant pairs, and Wintermute's aggregate notes on how the questions were written sit beside it.
- **The counted run's barrier.** Wintermute's box has no Docker, so `snapshot.sh` cannot make a copy there. The counted
  run reads the live brain through a role that cannot write (`no_write_privilege`), which GBRA-108 approved, and the
  runner proves that barrier before any search. The Corpus section and the Limits now say that pages written during the
  run can change what it finds, and that latency on that run is measured through Supabase's session pooler.
- No code, number or decision rule changed. The preregistration still reports no result.

## [0.10.166] - 2026-11-06

### Live recall: a read-only recall@k and ablation harness for Garry's brain, with its preregistration (GBEV-43)

- **What it measures.** `eval/runner/live-recall/run.ts` asks how often gbrain's search puts the page that answers a
  real question in its top results, split by question type and by exact or paraphrased wording, across five arms:
  keyword, vector, gbrain's own lexical hybrid, hybrid, and the brain's configured search. The preregistered
  comparisons are P1, hybrid minus hybrid_lexical over all forms, and P2, configured minus hybrid_lexical over
  paraphrases; the keyword contrasts are descriptive. `docs/benchmarks/live-recall/PREREGISTRATION.md`, new, fixes the
  method and decision rules before any number exists, and reports no result.
- **Custody.** The runner reads a disposable copy of the brain made by `eval/runner/live-recall/snapshot.sh` (or a
  standby, or a role with no write privilege) and refuses to search until the database proves that barrier. On top of
  it, every gbrain transaction is forced read-only, raw SQL passes an allowlist, the direct pool is off and gbrain's
  database variables are blanked. Only an aggregate scorecard leaves the box; it is checked for private text before it
  is written. `docs/benchmarks/live-recall/RUN-KIT.md` and `SCORECARD.md` are the operator's guide and the format.
- **The fixture control.** `eval/data/live-recall-v1/` is a public 30-page brain with 20 questions (40 forms) for a
  keyless check of the harness. Its success@5 is keyword 35.0%, vector 75.0%, hybrid_lexical 87.5%, hybrid 77.5% and
  configured 85.0%. These are harness checks, not a result about gbrain.
- **Tests.** `test/eval/live-recall.test.ts` runs keyless in CI. `test/eval/live-recall-postgres.test.ts` covers the
  barrier and guards against a real Postgres and is opt-in (`LIVE_RECALL_PG_TEST_URL`), so it does not run in CI.
- **Index.** `docs/README.md` lists the preregistration and names v0.10.166. `eval/registry.ts` adds `live-recall` to
  `RUNNER_HELPER_DIRS`.

## [0.10.165] - 2026-11-05

### GST-1365 results: F6's and Q1's BEAM comparisons hold under frontier judges, except BEAM-100K's file agent, which depends on the judge (GST-1365)

- **The results.** `docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md`, new, reports the preregistered check with the
  final summary copied byte for byte from custody (`docs/benchmarks/2026-11-05-gst-1365-judge-robustness/summary.json`
  and `summary.md`, rendered by the runner at f61894b9). Every answer behind F6's and Q1's 21 published gbrain
  comparisons, 15,382 in all, was judged by a frontier judge from a family that grades none of its readers. The family
  verdicts are F6 HOLDS, D8 HOLDS and Q1 WEAKENED. Twenty comparisons hold: those whose interval under gpt-4.1-mini
  excluded 0 keep their sign, rank and size, and the rest stay level. On BEAM-100K sealed
  the file agent's lead over gbrain's 8,000-token component row is 5.1 points (95% interval 1.3 to 8.6) under
  gpt-4.1-mini and 3.4 points (-1.2 to 8.3) under frontier judges, so it depends on the judge.
- **Which judge is right.** The gemini-4-argon referee matched the shared verdict on 94.8% of a 600-answer agreement
  sample, so it counts, and sided with the frontier judge on 73.2% (71.3% to 75.0%) of 2,280 disagreements: 75.3% on
  the Claude readers' rows and 69.3% on gpt-6.1-sol's. On 554 known-answer controls gpt-4.1-mini was not more accurate
  than either frontier judge. So the frontier judges are right, pooled and per row, and the results recommend them as
  canonical or co-primary for new BEAM work, with gpt-4.1-mini kept as the bridge to earlier results.
- **The preregistration.** Its dated note "Three runner fixes before the summary" records the D8 controls, the shared
  answer ids (577 of 600 in the BEAM-10M file-agent cell; F6's file-agent Δ_F moves from -8.1 to -9.2 points and still
  holds; the referee population was refrozen; the reuse checks read 97 and 99 of 100, was 96 and 96) and the three
  summary outputs, all fixed in 0.10.164 before any result was rendered. The Stage 0 note's "the estimate above" now
  reads "the plan behind this preregistration estimated".
- **What is restated.** README gains a paragraph after the F6 pointer under the Q1 block, and `docs/README.md` moves the
  check from its preregistrations table to retrieval experiments, with the verdicts, and names v0.10.165. The rendered
  F6 and Q1 scoreboards, their `publication.json` and README's rendered block make no claim about the BEAM-100K
  file-agent gap and are unchanged. The F6 scoreboard section the preregistration planned for this view is not rendered,
  because the renderer has no such section; the results file's comparisons table is that view, and a dated note in the
  preregistration says so. Nothing REVERSED, so `docs/corrections.md` is unchanged.
- **Disclosures and the ordering check.** README's paragraph and the docs index row carry the gbrain and OpenAI lines,
  because their three-reader comparisons include gpt-6.1-sol's reader rows, and `docs/disclosures.md` lists them.
  `docs/benchmarks/preregistrations.d/gst-1365-judge-robustness.json` named results under 2026-11-04 paths, so
  `prereg-order` matched no results file for this experiment; it now names the 2026-11-05 results file and directory.
- **Spend.** $614.87 booked on the GST-1365 ledger against the $850 API ceiling, $462.15 at list: the ledger books
  gemini-4-argon at its 2026-12-01 price, twice list. The $250 reserve was not used. The results file carries the gbrain
  and OpenAI disclosure lines in its closing section.

## [0.10.164] - 2026-11-05

### GST-1365: known-answer controls include D8, F6's and Q1's S1 file agents keep their own judgments, and the summary writes everything the preregistration reports (GST-1365)

- **What was wrong.** `buildControls` in `eval/runner/q1/rejudge-systems.ts` took only questions that carry rubric items. D8's questions carry none, because BEAM's rubric instrument scores a question without rubric items against its gold answer, so the controls run on 2026-11-05 held 356 answers from S1 and S2b and none from D8, where the preregistration names 50 questions from each of S1, S2b and D8.
- **The fix.** A control question now needs a gold answer and a category other than event_ordering, as the preregistration says. S1's and S2b's questions all carry rubric items, so their controls are unchanged, and the judgments already made on them are reused. `test/eval/q1-rejudge-systems.test.ts` now gives its invented D8 questions no rubric items, as the real corpus has, so the controls tests fail on the old filter.
- **Two answers under one id.** `answerId` hashes the cell, question, reader and replicate but not the campaign. F6 reran Q1's S1 file agent under the same cell id, so 577 of that cell's 600 replicate-0 answers hold different texts under ids both receipts use. `loadSources` indexed every receipt's judgments by id, so Q1's frontier judgments scored F6's file-agent texts: F6's S1 file-agent Δ_F and the referee's rows for those answers read judgments of other answers, and the reuse checks compared Q1's verdicts with re-judgments of F6's texts. Now a Q1 answer whose id F6 uses for another text, and its judgments, take a root-qualified id; answers both receipts hold verbatim keep one id and are judged once. Read again in custody with the fix, the reuse checks agree on 97 and 99 of 100 (they recorded 96 and 96), and the refrozen referee population holds 123 answers with no referee judgment yet, all on the BEAM-10M file agent: 16 of F6's and 107 of Q1's now separate answers (88 disagreements and 19 agreement-sample answers). `test/eval/q1-rejudge-systems.test.ts` fails on the old loader.
- The preregistration's report gives p_F for Claude rows and for gpt-6.1-sol rows, each cell's absolute level, the number of control questions with no C2 answer and the number of C2 answers on abstention questions. `summary` computed the per-row p_F for the which-judge verdict but never wrote it, and wrote neither of the others. `summary.json` now holds `referee.by_row`, a `levels` entry per contrast (each cell's three-reader mean under M0 and F on the common cohort) and `controls.counts` per set, and `summary.md` gains a levels table. The which-judge verdict reads the referee's own per-row p_F, so it is computed in one place. No rule, outcome or verdict changes; `test/eval/q1-rejudge-rule.test.ts` and `test/eval/q1-rejudge-systems.test.ts` check the new values.

## [0.10.163] - 2026-11-05

### GST-1365 Stage 0: the preregistration's dated note, and plan counts each shared answer once (GST-1365)

- **The note.** `docs/benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md` gains its Stage 0 amendment, written before any spend. On the custody host at 989bb472 the reproduction check passed. The census still has 6,933 answers for gpt-6.1-sol and 4,506 for claude-opus-5-5 to judge. Existing judgments disagree at the pass threshold on 15.9% of 5,440 answers, with root-mean-square score shifts of 0.69 on disagreeing answers and 0.16 on agreeing ones. At those values the three-reader minimum detectable judge effect is 6.1 points on S1, 5.5 on S2b and 4.9 on D8, so F6's S1 memory-bank, S2b extract-first and D8 contrasts and Q1's S1 verbatim-session contrast are reported as intervals. The rule, cells, judges, cut order and ceiling are unchanged.
- **The fix.** `eval/runner/q1/rejudge-systems.ts plan` counted the answers Q1 shares with F6 twice, in stratum C's census line and in the referee line, which overstated the projection by about $85 at central rates and fired one cut step too many at conservative rates. Each stratum's line now counts only answers that no earlier stratum holds, the referee line counts the census's distinct answers, and each stratum reports `new_to_judge`. `test/eval/q1-rejudge-systems.test.ts` checks that the census lines sum to the cost of the distinct answers and that the referee line counts each answer once.

## [0.10.162] - 2026-11-04

### GST-1365's judge-robustness check is preregistered, with its runner and a gemini-4-argon judge route (GST-1365)

- **The question.** `docs/benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md` freezes, before any paid call, whether F6's and Q1's published gbrain comparisons on BEAM hold in sign, rank and rough size when every answer is judged by a frontier judge from a family that grades none of its readers (gpt-6.1-sol on Claude rows, claude-opus-5-5 on gpt-6.1-sol rows), and which judge is right where they disagree: a gemini-4-argon referee on every disagreement plus a 600-answer agreement sample, and four judge-free known-answer controls built from BEAM's gold answers. It fixes the outcome rule per contrast (HOLDS, SIZE CHANGED, WEAKENED, REVERSED, or INCOMPLETE when the common cohort is short by more than 2% or loses a conversation), the family verdicts, the power table, the cut order and what gets restated. `docs/benchmarks/preregistrations.d/gst-1365-judge-robustness.json` registers it.
- **The runner.** `eval/runner/q1/rejudge-systems.ts` has `plan` (free: coverage, reusable judgments and projected dollars), `cut`, `judge --stratum A|B|C|D`, `reuse-check`, `referee`, `controls` and `summary`. It reproduces every published canonical contrast with scoreboard.ts's derive() before any frontier number (REPRODUCTION_FAILED otherwise), reuses a custody judgment only when its answer, instrument id, instrument sha256 and replicate match and its judge passed a 95% reuse check on 100, refuses keyless sources, pins one identity per stage, and writes reports that refuse question ids. A judgment still unparsable after three attempts is final and unscored. It leaves the common cohort and no stratum partial, and it counts as a disagreement in a reuse check. `cut` refuses once a census has begun, a paid subcommand runs the reproduction check before any key, ledger or lease, and a keyless rehearsal's summary says it is one. `eval/runner/q1/rejudge-rule.ts` holds the decision rule as pure functions.
- **Money.** One GST-1365 ledger with its ceiling pinned at $850 in code; a recorded reserve grant raises it by at most $250. A lease that would pass the ceiling is refused before it opens, CEILING_REACHED (exit 5) is final, and a judgment whose request may have billed (a timeout, a 504 or a connection lost after sending) is not asked again in the same invocation; qa-v2's chat client takes `holdMayHaveBilled`, so it does not resend such a Sol or Opus request either. The lease proxy still sends an OpenAI or Anthropic request again after a reset socket, up to twice and charging each send its reservation (A23), and answers 502 after that. An out is tied to the first ledger it spends on, and any other ledger path is refused.
- **The gemini-4-argon route.** `JUDGE_PROVIDERS` in `eval/runner/providers/openai-compatible.ts` adds Gemini's OpenAI-compatible endpoint as a judge-only provider (it stays out of `COMPAT_PROVIDERS`, so no reader routes to it). The budget ledger prices `gemini:gemini-4-argon` at its 2026-12-01 rate ($4 in, $20 out, $0.20 cache read per million tokens), twice the list price before then, and counts output as the larger of `completion_tokens` and `total_tokens` minus `prompt_tokens`, so thinking is billed. The metering proxy routes `/gemini/v1beta/openai/chat/completions` and its free model listing, and treats a Gemini request that may have reached the provider as billed, as it does Particle's (issue #288).
- **Tests.** `test/eval/q1-rejudge-rule.test.ts` and `test/eval/q1-rejudge-systems.test.ts` cover the rule, the cohorts, the reproduction check, reuse and the reuse check, the referee population and sample, the controls, the ceiling, budget stops and resume, Sol, Opus and Gemini through the lease proxy, a Sol request the proxy answers 504 sent once, judge errors, the cut order and the ledger tie; `test/eval/budget-ledger.test.ts` and `test/eval/openai-compatible.test.ts` cover the Gemini price and request.

## [0.10.161] - 2026-11-04

### particle-1 F6 add-on finding: the judge decides whether particle-1 scores above or below Opus 5.5 (GST-1153)

- **`docs/findings/2026-11-04-particle-1-f6-addon.md`, new.** It leads with the second-judge check A6 preregistered. On
  the eight cells where BEAM's canonical judge, gpt-4.1-mini, put particle-1 above Opus 5.5 (+0.9 to +8.0 points),
  gpt-6.1-sol on the same rubric puts it 4.9 to 8.0 points below, with every 95% interval below zero. So the canonical
  judge's reader-model gaps on these cells are not reliable. Cost per correct answer sits beside Opus 5.5's: 12 to 19
  times less on the re-reads under either judge, and 2.7 times less as the file agent. The file-agent row is complete
  after three legs (leases `…-1d4d91ac`, `…-6b01afc7`, `…-24a910e1`, $61.07 together): on the same 198 questions,
  63.4% against Opus 5.5's 72.1% (−8.7 points, −14.0 to −3.2), with 23 turn caps and 1 reader error. It also explains
  why A6's $0.04 per answer was about 7.6 times too low (1.78M prompt tokens and 8,887 output tokens per answer, over
  18.6 turns), and gives each system's build and ingest dollars once, as A6 asks. Aggregates only,
  in `docs/findings/2026-11-04-particle-1-f6-addon/` with SHA256SUMS. The Particle, gbrain and OpenAI lines close it.
- **F6's scoreboard carries a dated label line.** `publication.json` adds one disclosure, dated 2026-11-04: the S1
  file-agent row's receipt names block T1 because its A4 unit ran without `--manifest f6`. Its run configuration
  (`07b938b4`) is the one F6 publishes, so this is a label fix, not a re-run. The custodian re-rendered the receipt
  with the note. As in #343, four `SHA256SUMS` entries changed (`campaign.json`, `scoreboard.json`, `scoreboard.md`
  and the `render/` entry for the public `scoreboard.md`), and every cell's rows, answers and judgments hash as before.
  `publication.json` now pins results commit `de415001`, whose `SHA256SUMS` hashes to `b60cde2e…6e09` (was
  `9862f0e4`, `e95f36a8…ff9c`). `scoreboard.md` is the custodian's render, byte for byte.
- README's known limits gain an entry on BEAM's judge for comparing answer models. The docs index gains a row, and the
  disclosures page lists the new finding.

## [0.10.160] - 2026-11-04

### The superiority gate's p value is the exact one-sided sign-flip p, and the W10 p values are corrected (GST-1373)

- **What changed.** `superiorityP` (`eval/runner/stats/paired.ts`) returned the share of cluster-bootstrap draws at or below the minimum effect. That is not a p-value, and with few clusters it runs low. Three clusters that all improve gave about 1/(draws + 1), where the exact one-sided p is 1/8. It now returns the one-sided cluster sign-flip p of delta > `min_effect`, enumerating all 2^clusters sign patterns up to 20 clusters and running a seeded Monte Carlo with the family's draws above that. Every superiority gate (`eval:compare`, `eval:decide`, the batch receipt families and Q2 `c-gates.ts select`) uses it, so a gate needs at least 5 clusters to pass at 0.05. Non-inferiority (`nonInferiorityP`) is unchanged.
- **What it means for published results.** No published verdict changes. [`docs/audit/2026-11-04-superiority-p.md`](docs/audit/2026-11-04-superiority-p.md) recomputes every published superiority gate with a keyless `recompute.ts`. W10a's one-sided p is 0.105 (was 0.081). W10b's Holm values are 0.0002, 0.0002, 0.082, 0.12, 0.19 and 0.29 (were 0.0006, 0.0006, 0.055, 0.097, 0.15 and 0.25). W10c's two loss tests are 0.97 and 0.997 (were 0.96 and 0.99). The three W10 reports, README's W10b row and `docs/corrections.md` carry the new values. W10b's sensitivity note no longer holds. Dropping Fable would give Holm 0.061 for `gpt-6.1-sol`, not 0.041, and corrections.md lists it.
- **Receipts and the re-score check.** The W10 `summary.json` receipts keep the values as computed, so each report's keyless `w10-rescore.ts` check now ends "re-score differs" with exit 1, and only `p_superiority` and `p_holm` differ. The check prints the gate's Monte Carlo p, within 0.005 of the exact values the reports give.
- **Limits.** The Q2 kit's `superior()` and `noninferior()` use the cluster-bootstrap percentile bound, the same construction, and are not changed here. The audit lists them beside `nonInferiorityP` as follow-ups.
- `test/eval/decide-kit.test.ts` pins HARN-1's three-cluster case (p = 0.125, Holm 0.25 across two gates, inconclusive), the minimum-effect shift and the Monte Carlo path above 20 clusters.

## [0.10.159] - 2026-11-04

### RS1 stopped at stage 0, and its finding is written up (GST-1154)

- **What stopped.** RS1, the sealed ranking set planned at 75 BEAM-format conversations to rank gbrain among memory servers, stopped at stage 0 on 2026-11-04. Its full design costs about $8,200 all-in, and a version inside the $2,000 limit per eval detects only gaps of about 6.5 to 7.7 points, too coarse for a gap the size of F6's 4.8-point lead over the extract-first server.
- **What the finding records.** `docs/benchmarks/2026-11-04-rs1-stage0.md` gives stage 0's measurements: one conversation minted on fixed code (c003) cost $40.63 to mint and validate, or $28.85 when generation stops at BEAM's truncation point, which throws away the last three of its ten answer batches. c003 passes every conversation gate, and 15 of its 20 items pass validation. The page also records the five fixes that merged (#357, #361, #362, #363, #366), the F28 custody record, what the 75-conversation and $2,000 designs would cost, stage 0's spend and what a revisit needs.
- **Where it's linked.** README's Known limits gain an entry: no sealed set here is big enough to rank gbrain among the memory servers, and RS1 stopped at stage 0. The docs hub gains a route row after the F6 row, and `docs/disclosures.md` lists the finding, which carries the gbrain line in its closing Disclosures section.
- **The drafts.** Draft PRs #364 (the freeze) and #367 (the early stop) are closed without merging. Their branches, `capy/gst1154-rs1-freeze` at `a316e7ae` and `capy/gst1154-rs1-early-stop` at `6c026efc`, are kept for a revisit once judge robustness (GST-1365) is settled.

## [0.10.158] - 2026-11-04

### A6 revision 4: the file agent's second resume runs as campaign p1c at $49.08, and any unspent part moves to the second judge (GST-1153)

- **What changed.** Revision 3's resume of the particle-1 file-agent cell stopped at $18.92 of its $68 lease when Particle answered HTTP 402 (the key's credit ran out, not the lease), with 120 of the 200 questions answered. `reserve` checks held spend plus a new lease against both the F6-P1 block cap and the campaign cap, so p1b cannot take another lease. The new campaign `docs/benchmarks/2026-10-29-f6-current-master/campaign/f6-campaign-p1c.json` is p1's campaign with the cap, the cell's lease and the F6-P1 block cap at p1b's unspent $49.08. It resumes from p1b's state, keeps the 120 recorded answers and asks only the 80 without one.
- **The money.** Revision 4 of the F6 preregistration keeps the file agent's ceilings at $84.15 ($16.15, $18.92 as settled and $49.08) and the metered ceilings at $144.15 under the unchanged $150 hard cap. If the p1c lease settles below $49.08, the remainder moves to the second judge for the cells the $60 re-read ceiling left unjudged, so money moves between ledgers and nothing is added.
- `test/eval/q1-f6-cells.test.ts` checks that p1c is the regenerated p1 campaign with only its id, ledger, cap, lease and block cap changed, and that its cap is p1b's unspent $49.08.

### A6's second judge for the particle-1 add-on: gpt-6.1-sol grades both readers on cells where particle-1 is above Opus (GST-1153)

- **What it is.** `eval/runner/q1/second-judge.ts` runs the second-judge sensitivity A6 preregisters. On a cell where particle-1 minus claude-opus-5-5 is above 0 under the canonical judge, gpt-6.1-sol judges Opus's and particle-1's replicate-0 answers again, on the questions both readers have in their canonical denominators and with the same instrument. It refuses a cell where particle-1 is not above Opus, a source cell that is not complete, one judged with another instrument, a sealed cell without the custody log, a shared `--out` and a resume of other answers, gold answers or rubrics, all before any request. A product failure scores 0 under both judges and sends nothing.
- **Where its numbers go.** The judgments sit in their own `cells/<arm cell id>.second-judge/` under the instrument id F6's frontier judges use (`<instrument>@openai:gpt-6.1-sol`), so no canonical score changes. The receipt gives particle-1 minus Opus under both judges on the same questions, with means, correct answers and the report's seeded, conversation-clustered interval; `second-judge.ts summary` renders those receipts as one table, in aggregates only, and refuses a keyless rehearsal's receipt.
- **Money and speed.** Judging goes through the in-process lease proxy on the `judge` slot, as cell.ts's frontier judges do, with `--concurrency` answers in flight (default 8), since one gpt-6.1-sol rubric request took about 12 s in a probe and a BEAM cell asks some 6,000. Each pass binds the slot once around all its answers, so no request changes the slot's routing or metering key while others are in flight. The lease is on the re-read ledger, because A6 takes these dollars from the re-read ceiling, so `openRereadLease` refuses one that would pass `--ledger-cap-usd`; it now takes a runner name, and these leases are named `q1-second-judge`. A budget refusal stops the run partial, and a resume judges only what is left. The receipt's dollars come from the lease's per-request usage log, so a pass killed before its meter line still counts, and judge errors other than budget refusals are counted in the receipt with the last message.
- `test/eval/q1-second-judge.test.ts` covers which answers are judged, both judges' differences against the report's bootstrap, the refusals, the budget stop and resume, the count of other judge errors, the dollars of a pass whose meter line was lost, the cap on answers in flight, the route through the real lease proxy and the summary table. `particle-addon-report.ts` exports `valuesOf`, which now takes the instrument to score by, and its Opus and Sol reader ids.

### The particle-1 add-on report pairs its file-agent row with F6's file-agent rerun by run configuration (GST-1153)

- **What broke.** `eval/runner/q1/particle-addon-report.ts` paired the file-agent add-on only with a frontier cell whose receipt named an F6 block. F6's A4 campaign ran its file-agent cell (`s1.baseline-file-agent.baseline.whole-agent`) without `--manifest f6`, so that receipt names block T1, as Q1's own file-agent cell of the same id does, and the report refused the add-on's row.
- **The fix.** Now the report pairs the add-on with the cell whose run-config SHA-256 is F6's published file-agent definition (`F6_FILE_AGENT_CONFIG_SHA256`, `07b938b4…`, the value F6's scoreboard records), and still refuses Q1's cell of the same id. The test checks both pairings and that the constant matches the scoreboard. No published number changes.

### RS1 validation's claude-haiku-5-5 validator no longer sends `temperature` (GST-1154)

- **What broke.** `eval/custody/rs1/validate.ts` sent `temperature: 0` to claude-haiku-5-5, which rejects it with HTTP 400 ("`temperature` is deprecated for this model"). In stage 0's diagnostic validate on run `rs1-stage0-2026-11-03T13-59-09-657Z-39d1056b`, all 55 Haiku calls failed at $0, so every item ended `validator_error` and no item-gate rate was measured.
- **The fix.** `anthropicRequest` sends `temperature` only where `acceptsTemperature` says the model takes it, as the other runners already do, so Haiku samples at the provider default. gemini-3.8-flash keeps `temperature: 0`. A test checks the request shape.

### Keyless replay: gbrain v0.60.570.0 reads 435 of the 436 Sol `get_page` calls it refused for sending several window selectors (GST-1339)

- **What it checks.** `docs/benchmarks/2026-11-02-skillopt-ceiling/runs/get-page-replay/replay.ts` sends every Sol `get_page` call recorded in the SkillOpt frontier probe and the ceiling calibration, and as a control every Opus call in the calibration and gate 1, to the SkillOpt rollout registry, against the brain each run read, with no model and no key. It writes per-call outcomes for one gbrain build and compares two builds.
- **What it found.** At gbrain v0.60.557.0, the pin, 436 of the probe's 607 Sol calls and 233 of the calibration's 305 were refused for sending two or three window selectors. At v0.60.570.0 (gbrain#8509, `241cef5a`), 435 of the 436 and all 233 read one window. The other probe call asks for a page that isn't in the brain. The other refusals (`known_as_of` beside read-view arguments, `section` or `grep` beside `lines`, and a zero-length `bytes`) are unchanged, so 171 of the probe's 606 calls with JSON arguments and 72 of the calibration's 305 still fail. Opus's 1,193 recorded calls read the same at both builds.
- **Where it's written up.** A dated addendum in `docs/benchmarks/2026-11-03-skillopt-retired.md`, with the outcomes at both builds in `runs/get-page-replay/`. The gbrain pin stays at v0.60.557.0, and `test/eval/skillopt-rollout-empty-args.test.ts` keeps its v0.60.557.0 counts until the pin moves.

### The RS1 custody mint checks out only BEAM's code, public topics and dev conversations, and validation reads only those chats (F28, GST-1154)

- **What was exposed.** `eval/custody/rs1/mint.sh` fetched and checked out the whole public BEAM repository at b2da22e into `<out>/tooling/beam`. That put the BEAM-10M tier and every conversation our splits hold as sealed on any machine that ran a mint, cloud development machines included, and `eval/custody/rs1/validate.ts` read every BEAM chat and questions file to build its public index.
- **The path list.** `eval/custody/rs1/beam-paths.txt` lists what a mint may check out: `src/`, `requirements.txt`, `LICENSE`, `README.md`, the topics files of BEAM-100K, 500K and 1M, and for each of their 28 dev conversations its `chat.json`, its `chat_trunecated.json` where BEAM ships one (the canonical chat in the dataset manifest) and its `probing_questions.json`. `eval/custody/rs1/beam-paths.ts` derives it from `eval/decisions/splits/beam-*.json` and `eval/decisions/datasets/beam-b2da22e.json`, and a test fails when the committed list differs. It leaves out the 62 sealed conversations (14 of BEAM-100K, 24 of 500K, 24 of 1M), the whole 10M tier with `topics/10M`, and every other file in a dev conversation's folder. A conversation that its split file names neither dev nor sealed refuses the list.
- **The sparse checkout.** `eval/custody/rs1/beam-checkout.sh` fetches BEAM at the pinned commit with `--depth 1 --filter=blob:none` and a non-cone sparse checkout of the list, so git downloads only the listed files' contents. Once those are checked out it removes the origin remote, so a later git command in the checkout that needs an excluded file, such as `git show` or `git log -p`, fails instead of fetching it. It still checks HEAD and a clean tree, and it now also checks that the files on disk are exactly the listed ones and that the object store holds no other BEAM file, without fetching. When either check finds an excluded file (a server that ignores the blob filter would send every file), it deletes the checkout before refusing, never through a symlink. A checkout made from another list, or a full checkout from before this change, is deleted and fetched again. Stub-model mints of two conversations, one per topic source, completed on the sparse tree (93 files on disk, 2,551 BEAM files absent), and replacing a checkout made from an earlier list worked.
- **Validation.** `validate.ts` builds its counts-only public index from the same list (the 56 `chat.json` and `probing_questions.json` files), and its report records the list's SHA-256 as `public_index.source_list_sha256`. A listed file missing under `--beam-dir` refuses. Gate thresholds are unchanged.
- **What changes in the gates.** The contamination gates compare a minted conversation with the dev conversations only, and the topic-collision check compares a drawn topic with the 90 topics of BEAM-100K, 500K and 1M, without BEAM-10M's 10.
- `test/eval/custody-rs1.test.ts` adds keyless tests of the list, the sparse checkout against a local BEAM-shaped repository (excluded files absent from disk and object store, pipeline modules present, a full checkout replaced, no remote left behind, local changes refused, stray files and a server that ignores the filter refused with the checkout deleted), the list's refusals and the index reading only listed files.

### The RS1 custody mint fails a question or answer step that lost output to a swallowed provider error (GST-1154, #359)

- **What went wrong.** BEAM's question and answer steps call the model inside `except Exception` loops. A 408, 429 or 5xx, the metering proxy's 502 included, that outlasted the Google client's one resend was swallowed there. The answer step then dropped the question or left a user turn with no reply, the question step lost a sub-batch, and `eval/custody/rs1/rs1_mint.py` still recorded the step as done and hashed the damaged output into the manifest. BEAM's own 1M release has one such loss: batch 3 of its conversation 22 is missing one of its questions.
- **Each step checks what BEAM wrote against what BEAM was asked to write.** The answer step needs every batch of `user_messages.pickle` in `chat.pickle`, with each user message in order and a non-empty assistant reply right after it. The question step needs 10 batches, each with at least 85 lines (general) or 58 (coding, math), which is one whole sub-batch short of the most BEAM can write, and with the plan's User Instruction line second to last, where BEAM inserts it between the two lines of its last sub-batch. All 350 batches of BEAM's published 1M chats pass. A step that fails raises `StepFailure` with counts and batch numbers only, and nothing is recorded as done.
- **The answer step also fails a batch during which any model call raised.** BEAM's answer step retries no call, so every error it swallows loses something, even when the output shows no gap: a follow-up whose user turn or yes/no check failed, or a conversation summary that fell back to a placeholder. `RecordingModel` counts the calls that raised, and the step checks that count after each batch.
- **The answer step runs BEAM one batch at a time,** each call resuming from `chat.pickle` the way BEAM's own resume does. It stops at the first damaged batch and cuts `chat.pickle` back to the batches before it, so a rerun regenerates that batch and keeps the rest, and no batch is paid for after a damaged one. Message ids are renumbered in chat order, so `chat.json` comes out byte-identical to an uninterrupted run (checked in stub-model mode).
- **`rs1_mint.py check-gaps --out <dir>`** runs the output checks over an existing mint's finished steps. It prints one line per step with counts, batch numbers and the checked file's sha256, never text, and exits 1 when a finished step has gaps.
- **What the checks can't see.** In the question step, where BEAM tries each sub-batch up to three times, a sub-batch that lost only some of its lines leaves output inside BEAM's normal variation. `check-gaps` reads output only, so in a mint answered before this change it can't see a batch that lost a follow-up or a summary to a model call that raised. The answer step counts only model calls that raised. A reply that arrives as a list of text parts, which the pinned langchain-google-genai 2.0.10 returns when Gemini sends more than one, makes BEAM's own `.strip()` raise inside the same `try`, where the `except` swallows it, so a question can still lose its follow-ups, or a summary fall back, with nothing counted. Plan, probe, topic and rubric make every model call outside any `try`, so an error there already stops the step.
- `test/eval/custody-rs1-gap-check.test.ts` adds keyless tests of a dropped question, an empty reply, an unanswered follow-up, a follow-up lost with no gap in the output, a missing batch, the cut-and-resume path, the question-step checks and `check-gaps`. `test/eval/custody-rs1-real-mode.test.ts` now checks that a 499 stops the step.

### The RS1 mint keeps BEAM's visible output budget on gemini-3.8-flash (GST-1154)

- **What went wrong.** BEAM sized each `max_tokens` for a non-reasoning model, and `eval/custody/rs1/rs1_mint.py` passed it to gemini-3.8-flash unchanged as `maxOutputTokens`. gemini-3.8-flash reasons before it answers, at its default level (medium) since no level was sent, and those reasoning tokens count against the limit. In stage 0, 317 of 319 question calls for one conversation and 319 of 320 for the other stopped at BEAM's 3,000-token limit, with a median of 2,876 reasoning tokens (the metering proxy's `reasoning_tokens`). That left about 120 visible tokens per call, so a coding or math sub-batch got about 4 user messages instead of 6. Batches came out at 34 to 47 questions, against 60 to 63 in BEAM's published chats, and the conversations were heading for about 720k to 840k tokens instead of about 1.07M.
- **Every call now sends `GEN_THINKING`.** The thinking level is `low`, the lowest gemini-3.8-flash accepts (Google's Gemini 3.8 Flash guide: `minimal` returns an error). A call that carries BEAM's `max_tokens` asks for that many tokens plus 8,192 of reasoning headroom. No thinking level caps reasoning, and `thinkingBudget`, which could, is deprecated on Gemini 3 and refused beside a level, so the headroom is sized from stage 0: answer-step reasoning had a p99 under 6,000 tokens at the default level. RS1's own topic and rubric prompts get the same level and still send no limit.
- **The level reaches the wire through the client's HTTP session.** langchain-google-genai 2.0.10, BEAM's pin, builds requests from a google-ai-generativelanguage 0.6.15 protobuf with no thinkingConfig field, so `send_thinking` adds `generationConfig.thinkingConfig` to the JSON of each generateContent request.
- **Each call's usage line records** the thinking level, the limit sent and `capped`, which is true when the reply stopped at its limit (finish reason `MAX_TOKENS`). Step lines, each step's usage in the manifest, `usage.json` and the usage summary line count capped replies.
- **Money.** The metering proxy reserves a generateContent request at its `maxOutputTokens`, so a question call now reserves 11,192 output tokens (about $0.042 at $3.75 per million) and settles at the tokens actually used. The ledger needed no change.
- **Finished steps keep their old outputs.** A step recorded as done is never run again, so stage 0's finished question and answer steps pick up this change only in a fresh output directory.
- A one-call smoke (HTTP 200, finish reason STOP, 8 prompt, 1 reply and 93 reasoning tokens) shows the API accepts the setting. `test/eval/custody-rs1-real-mode.test.ts` checks keylessly that a BEAM `max_tokens=3000` call sends thinking level `low` and an 11,192-token limit, that the ledger reserves 11,192 output tokens for it, and that a reply stopped at the limit counts as capped.

## [0.10.157] - 2026-11-04

### The particle-1 file agent resumes under its own $68 campaign (F6 preregistration A6, Revision 3)

- **Why it resumes.** The file agent's first lease spent $16.08 of its $16.15 and stopped after 56 of 200 answers. particle-1 read about 1.8M prompt tokens per answer, so an answer cost $0.287, about 7 times the estimate. GBEV-3 approved a resume.
- **The resume has its own campaign.** `q1-scoreboard-f6-current-master-p1b` (`docs/benchmarks/2026-10-29-f6-current-master/campaign/f6-campaign-p1b.json`) is p1's campaign with a $68 cap, a $68 lease for the cell and the F6-P1 block cap at $68. It keeps p1's 56 answered rows and their judgments and answers only the 144 questions left.
- **Money.** The file agent's two caps total $84.15. The re-read ceiling drops from $100 to $60, so the metered ceilings total $144.15 and the $150 hard cap is unchanged.
- `test/eval/q1-f6-cells.test.ts` checks that p1b differs from the regenerated p1 campaign only in its id, ledger, cap, the cell's lease and the F6-P1 block cap, and that the file agent's two caps sum to $84.15. No cell, arm, estimate or verdict rule changed.

### The RS1 custody mint's question step runs on Gemini, and a provider refusal stops the step instead of being retried away (GST-1154)

- **System-only prompts reach Gemini.** BEAM's question step sends a prompt made only of system messages, and Gemini rejects a request with no contents (HTTP 400). `RecordingModel.invoke` in `eval/custody/rs1/rs1_mint.py` now sends such a prompt as one user turn with the same text, the way an OpenAI chat model reads it.
- **A refusal stops the step.** BEAM wraps its model calls in `except Exception` retry loops, so a refusal such as the metering proxy's 402 budget refusal was swallowed, and the step could be recorded as done without its output. An HTTP 4xx other than 408 and 429 now raises `ProviderRefusal`, a `BaseException` those loops can't catch. The step exits with an error and records nothing as done, and outside the parts-based probe and rubric steps it prints `rs1-mint refused:` with the status and error class only. A 499 stops the step too: the Google client already resends once, and treating 499 as transient would let BEAM's answer step drop a question while the step records done.
- `test/eval/custody-rs1-real-mode.test.ts` adds a keyless test of both paths.

### CI restores the pinned harness source from a verified cached pack instead of fetching 700 MB from GitHub (GST-1266)

- **What was slow.** Both harness jobs fetch the pinned agent-memory-benchmark commit, about 700 MB at depth 1, from GitHub before building their venv. While GitHub served packs slowly on 2026-11-03, that fetch took from 21 s to 23 minutes, and harness (proxy) used 1,612 s of its 30-minute cap in #354's run 41703426339. Building the venv took 12 to 16 s in every run.
- **The harness setup keeps the fetched commit as `.harness/packs/<commit>.pack`,** and CI caches that directory under the hash of `eval/harness-provider/harness.lock.json`. When a pack is present, `eval/runner/harness-env.ts` reads it into a fresh repository with `git index-pack --strict`, which hashes and checks every object, then runs `git fsck` on the pinned commit to prove the commit and its whole tree are present, and checks it out. A pack that fails either check is deleted and the commit is fetched from GitHub as before, so a stale, corrupt or wrong pack cannot change the checked-out files. The check covers the pack, not the cache entry around it. As with the `.git` cache, what keeps a tampered entry out is that only main's runs and a pull request's own runs can write the entries a run restores. A pack refused on a cache hit is never replaced, so under GitHub Actions the refusal is printed as a warning on the run, and bumping the key's `v1` replaces the entry. Restoring the real 711 MB pack took 7.5 s on a 4-core machine, and the result matched a GitHub checkout file for file.
- **The venv is not cached.** It takes about 15 s to build, and nothing in the lock could verify a cached one, so every run still builds it from the verified source.
- `test/eval/harness-env.test.ts` covers the restore and three refused packs, which are one missing an object of the pinned tree, one of another commit, and one that is not a pack.

## [0.10.156] - 2026-11-03

### A re-read verifies shards that differ only in launch metadata (F6 preregistration A6, Revision 2)

- **Shards launched under different amendments verify together.** `eval/runner/q1/reread-cell.ts` now accepts re-read sources whose run configurations differ only in `cell.expected_hours`, `cell.fresh_before`, `cell.lease`, `cell.restore_command`, `cell.snapshot_command` and `cell.shards` (`REREAD_LAUNCH_FIELDS`), present or absent. Any other difference still refuses the whole re-read before any request, including a new or unknown field and a whitespace change. The S1 memory-bank row's 10 shards froze their run-config.json under A17, A23 and A24, and the byte-for-byte check refused them as three run configurations.
- **One identity per reading.** A single run configuration keeps its own SHA-256 as the re-read's `source.config_sha256`. Several that agree are identified by the SHA-256 of their shared configuration without the launch fields (`readingConfig`). `verify.json` records each source's own run-config SHA-256, and the receipt lists them as `source.config_sha256s`.
- **The report pairs the re-read with a frontier cell that publishes one of them.** `eval/runner/q1/particle-addon-report.ts` pairs a re-read with the frontier cell whose run configuration is one of its sources' and refuses any other. No cell, arm, cap, estimate or verdict rule changed.

## [0.10.155] - 2026-11-03

### The particle-1 add-on's re-read tool and report close #347's four open review findings

- **A resume reads what its answers were read from.** `eval/runner/q1/reread-cell.ts` freezes the sources, run configuration, reader and effort in `<out>/reread-source.json` on the first run, and a resume with other sources or another effort refuses before `verify.json` changes. The same sources in another order resume. A resume whose sources no longer verify refuses as a failed preflight and keeps the `verify.json` its answers were read under. An `--out` that already holds another arm's or reader's re-read refuses too.
- **The published-answer check compares whole answers.** A published answer whose text, usage or outcome differs from its staged answer refuses the run; #347 compared ids and context hashes alone.
- **The report merges one run's shards only.** `eval/runner/q1/particle-addon-report.ts` refuses shards of one cell from different run configurations or sources, re-read shards with different keyless markers, and a re-read that is keyless, carries no keyless marker or holds another reader's answers. The file-agent unit's receipt carries no keyless marker (a keyless rehearsal shows only as `keyless_upstream` in its root's `lease-summary.json`), so a rehearsal's root is never given to the report.
- **Unjudged answers are counted.** An answer whose canonical judgment is missing leaves the denominator and now shows as unjudged among the answers not scored, whether its retrieval was whole or `ingest_degraded`. A judged `ingest_degraded` answer stays in the denominator and is not listed as not scored. The first table gives both means over the questions both readers have, with the pair count and particle-1's run status beside them.
- **One ceiling for all re-read leases.** `--ledger-cap-usd` (A6: $100) refuses a lease that would take the add-on ledger's committed spend past it, before any request. Re-attaching to a lease that is still open, as a resume after a crash does, counts that lease's spend once. The keyless/paid `--out` check now runs before `verify.json` is written and refuses with a usage message instead of a stack trace.
- **A6's revision** adds a second-judge sensitivity (gpt-6.1-sol on the same rubric) for a result that favors particle-1, says how the two ledger ceilings keep the add-on under its $150 hard cap, and states that failed tries are not priced. `cell.ts plan --manifest f6` prints the add-on block after F6's counted total, marked as outside it.
- **Tests.** Each of the four findings has a test that fails at #347's head. `test/eval/q1-f6-cells.test.ts` fails if F6's frozen campaign regenerates to anything but its 61 committed units.

### SkillOpt optimizer benchmark retired; Cats 30–33 deprecated (GST-1013, #349)

- **Gate 1 of the SkillOpt ceiling attempt read saturated, and the benchmark is retired.** On v3's 36 sealed gate tasks per skill, Opus 5.5 with no skill scored 1.000 on `query` and 0.972 on `briefing` (1.000 on each skill's 18 held-out-family tasks), and the shipped skills and every rewrite the gate scored reached 1.000. `fact-check` read invalid because of a contract bug, and Sol's gate was skipped by rule. Garry Tan retired the benchmark on 2026-11-03, so gate 2, the stop-path read and the counted comparison never run. The ceiling preregistration gains two dated amendments, gate 1's results and the retirement, and [`docs/benchmarks/2026-11-03-skillopt-retired.md`](docs/benchmarks/2026-11-03-skillopt-retired.md) reports the finding.
- **Receipts committed.** Gate 1's receipt, rollout rows, the rewrites' inputs and outputs and the refusal audit (191 flagged answers, none of them a wrong answer scored right, judged by GPT-6.1 Sol), with the calibration re-read's receipts, go under `docs/benchmarks/2026-11-02-skillopt-ceiling/runs/`. Keyless scripts there rebuild the held-out-family scores and the audit's input.
- **The calibration amendment's re-priced figures now name the unrounded means they come from (#349),** $0.164665525 and $0.0735933139 per rollout, and give the figures the rounded means would give beside them.
- **Registry.** `skillopt-method` (N15) is marked retired, and `skillopt` (Cats 30–33) deprecated, because Garry Tan decided on 2026-11-03 to deprecate gbrain's iterative SkillOpt loop and remove it on or after 2026-12-03 (gbrain#8525 adds gbrain's notice). The entries' names, listed reason and contracts say so, so every offline-tier report shows it. Nothing is deleted: Cats 30–33 go after gbrain's removal release reaches the pin (TODOS.md). README's known limits, the docs index, CLAUDE.md's test table, the runbook and the disclosures page follow.
- **Spend.** The program ledger closed at $177.27 of its $9,163 cap, gate 1's $133.87 included. This change makes no paid call.

### CI restores the repository's git objects from the Actions cache instead of fetching 1.3 GB per job (GST-1253)

- **What broke.** From about 15:10 UTC on 2026-11-03, GitHub served this repository's checkout packs many times slower than before. Every CI job fetched main's tip tree, about 1.3 GB packed and nearly all of it receipts under `docs/benchmarks/`, so a checkout that had taken about 27 s took 2 to 17 minutes. From 17:05, prereg-order, receipt-secrets and tested-tree (5-minute jobs) and the tests shards (15 minutes) were cancelled inside `actions/checkout`, and no run could pass.
- **A new `git-cache` job keeps the whole `.git`** (every branch, full history) in the Actions cache. A push to main refreshes it for the new commit, and a pull request builds one only when neither it nor main has one yet. Every other job restores it before `actions/checkout`, which then fetches only the new objects and checks out the same commit at the same depth, so each check reads the same files as before. prereg-order still runs on full history. A depth-1 job's `.git` now also holds older commits' objects, so the five cases in `test/eval/q1-reuse-check.test.ts` that need two pinned commits run instead of skipping; without a cache they skip, as before.
- **Credentials and fallbacks.** The cache is saved only after a checkout with `persist-credentials: false`, and a step refuses to save a `.git` whose config holds a credential. A pull request restores main's cache but writes only its own. Every job that runs a check still runs when `git-cache` fails and then checks out from GitHub as before, so a cache failure cannot turn a check into a skipped one. The run itself still fails on `git-cache` until a rerun rebuilds the cache, and `tested-tree`, which runs no tests, keeps its default condition, so it is skipped and that run carries nothing for gstack.
- **Measured on this change's runs** (41698544096, 41699007875): restoring the cache took 11 to 23 s and the checkout after it 7 to 25 s in every job. prereg-order finished in 90 to 94 s, receipt-secrets in 28 to 49 s and tested-tree in 37 s (5-minute caps), and the slowest tests shard in 587 s (15-minute cap). Building the cache with no entry to start from took 172 s and 423 s.

### F6 amendment A6: the particle-1 add-on (GST-1153)

- **A6 in F6's preregistration** adds particle-1 rows beside F6's published rows before any of them runs: re-reads of the frozen 8,000-token contexts on S1 and S2b (gbrain P and A0, the extract-first and memory-bank servers, the temporal-graph library 0.31.2), and the S1 file agent with particle-1 as its agent. It changes no F6 cell, bar, verdict, ledger or published number. Hard cap $150, charged to Q1's eval total.
- **`eval/runner/q1/reread-cell.ts`** re-reads one packed arm with another reader. Before any request it checks every frozen context against its recorded prompt and context SHA-256, the schedule and the published answers, and refuses the whole run on any mismatch. It writes verify.json, judges with the cell's canonical judge, and reads through the lease proxy.
- **`s1.baseline-file-agent.particle`** (block F6-P1) is F6's file-agent definition with particle-1 as its only reader. `f6-cells.json` lists it under `addon_cells`, outside F6's counted cells, so F6's estimate, campaign and publication are unchanged; only a unit-selection campaign runs it. Its campaign is `f6-campaign-p1.json`, with a ledger capped at $16.15. F6's counted cap is unchanged.
- **`eval/runner/q1/particle-addon-report.ts`** pairs each particle-1 row with its frontier cell. It reports aggregates only. Those are means with clustered intervals, reader dollars per correct answer, each reader's answers that were not scored (by outcome, so file-agent stops show), and particle-1 minus each frontier reader. It leaves out the set's preregistered exclusions, as the scoreboard does. It refuses a pairing that cannot stand, such as an invalid frontier, a re-read of another run configuration, different contexts for one question, or Q1's file agent in place of F6's. Its disclosure lines sit under its title, as docs/disclosures.md asks of a report; the findings file closes with them.
- **`priceUsage`** (`eval/runner/cat40/loop.ts`) takes a usage without a request count, since it prices tokens only.

### A lease raise keeps its reservation when the VM result is unknown, refuses another campaign's state and runs one at a time (#329, #330)

- **A VM step that ends without a result keeps the host reservation (#329).** `eval/runner/q1/raise-lease.ts` used to give the host reservation back whenever the VM step failed, so a raise that reached the VM but lost its reply left the VM holding more than the campaign ledger counted. It now gives the reservation back only when the VM lease ledger refuses the raise or the VM step fails before its COMMIT; both report as refusals. A timeout, an ssh error or output that does not read back keeps the reservation, records the raise in `<state>/raises.ndjson` with `vm_result: "unknown"` so the campaign and its block cap count the raised amount, and stops for a person to reconcile. When giving the reservation back fails, the error names both failures and the amount the host still holds.
- **A raise refuses another campaign's or another freeze's state directory (#330).** The state's `campaign_id` and `manifest_sha256` must match the checkout's campaign, and the lease's cell must be in the manifest, so the block cap that applies is always the freeze's own. A mismatched state directory used to skip the block cap.
- **One raise runs at a time per freeze.** A raise holds `<state>/raise.lock` from reading the lease's amount until its record is written, and any other raise, dry run included, is refused at once. A raise whose record cannot be written keeps the lock. Nothing breaks a lock automatically: `clear-stale-lock --confirm <campaign id>` clears it once its holder is gone, after the check in `eval/RUNBOOK.md`'s new section "Raise a running Q1 lease", which reconciles the two ledgers only in the safe direction.
- **The Q1 scoreboard preregistration gets amendment A27**, a dated post-hoc documentation correction that records these rules. No outcome rule, cap or cell changes.
- **Tests.** `test/eval/q1-raise-lease.test.ts` adds keyless tests for each rule above, including an overlap repro in which a second raise is refused while the first holds the lock.
- **Known gaps.** #344 tracks a write-ahead record and a `reconcile --lease` command, needed before a B2 run that expects more than a couple of lease raises. #345 lists the other review notes this release ships with.

## [0.10.154] - 2026-11-03

### A budget stop in the SkillOpt ceiling gate keeps the spend it billed (#331)

- **A rollout that fails after a billed call keeps its row and its usage when a budget refusal or a tripwire stops the stage.** `runArm` in `eval/runner/skillopt-method/ceiling-stages.ts` now writes each billed failed rollout's error row, with the usage `onFailedRollout` collected, before it throws `StageStopped`. On a refused arm, a task that billed nothing still writes no row. Before, the throw came first, so those calls stayed on the ledger but never reached the rows, and the gate receipt's voided report missed them.
- **The interrupted arm counts in `voided`.** `runPair` summarizes a stopped arm from its rows before it rethrows, so the receipt's `voided` per target shows that arm and its dollars.
- **Each failed rollout's row names its own error.** `onFailedRollout` in `rollouts.ts` now passes the error, so a concurrent upstream 500 reads as itself, not as the budget refusal. The refused rollout keeps the arm's "budget refusal:" or "invalid cell:" label.
- **Preregistration.** `docs/benchmarks/2026-11-02-skillopt-ceiling/PREREGISTRATION.md` gets its own dated section, "2026-11-03, before the gate: refusal audit and refusal rows (#331)", with the refusal audit (GBEV-3's condition), GBEV-3's flipped-pair clause and a sentence on refusal error rows. A pair the audit flips is FIX-METHOD and never evidence for a pass or a cut. It counts as V in the pass test and the cause table, `saturated` stands only if it still holds with every flipped pair counted as H, and a flipped Opus pair behind Sol's skip leaves the attempt `incomplete` until Sol's pairs run. A rollout that billed a call before a refusal keeps an unscored error row with its usage as voided spend. The section changes that one verdict rule and no cap, total, arm or split. No re-price rule, scorer, data or `MANIFEST.json` changes.
- **Tests.** `test/eval/skillopt-ceiling-stages.test.ts` adds a keyless gate run in which one rollout bills four turns and then hits `BudgetExceededError` while another bills one turn and fails with an upstream 500. Both rows are written with their usage (4 and 1 calls) and their own errors, and `voided` reports the seed arm with 5 calls and their dollars. The test fails on 0.10.149. `test/eval/skillopt-ceiling-gate.test.ts` encodes the flipped-pair clause with `causeOf`: with one saturated pair flipped, Opus alone at (H, S, D) = (1, 2, 0) and six pairs at H = 3, S = 3 read `invalid`, Opus alone at (0, 3, 0) stays `saturated`, and with no flip it is the plain truth table. No paid call ran.

## [0.10.153] - 2026-11-03

### F6's arm-B rows carry a dated limitation: recall responses were never classified (#343)

- **`docs/benchmarks/2026-10-29-f6-current-master/publication.json` adds one disclosure, dated 2026-11-03.** Arm B is the only gbrain arm that retrieves with `recall`, so the note covers its rows only: S1 `s1.gbrain-defaults.f6-master.b`, S2b `s2b.gbrain-defaults.f6-master.b` and D8 arm B, including D8's B - A, plus the partial A1 appendix rows `s2a.gbrain-defaults.f6-master.b` and `s3.gbrain-defaults.f6-master.b`. At the pinned gbrain, `recall` reports degradation in its response (`facts_degraded`, `search_degraded`, delivery fallbacks). The gbrain-defaults shim classified every recall response as scored, and neither the shim nor the runner kept that metadata, so a silently degraded recall would have scored as a miss. Whether any did was not measured. Keyword-only page search is ruled out, because the same serves' query arm ran with vectors. Facts that had no embedding at query time are not ruled out. The headline arm P and D8's P - A retrieve with `query`, so they are unaffected. No number changes, and arm B is not rerun.
- **The custodian re-rendered the receipt with the note.** Four `SHA256SUMS` entries changed: `campaign.json`, `scoreboard.json`, `scoreboard.md` and the `render/` entry for the public `scoreboard.md` (the disclosure, and `campaign.json`'s hash line in the table). Every cell's rows, answers and judgments hash as before. `publication.json` now pins results commit `9862f0e4`, whose `SHA256SUMS` hashes to `e95f36a8…ff9c` (was `b8b936a1`, `09ba1ff8…5ace`). `scoreboard.md` is the custodian's render, byte for byte, and `checkSums` on the new `SHA256SUMS` with F6's `publication.json` reports its one rendered public file matching.

## [0.10.151] - 2026-11-03

### The SkillOpt ceiling preregistration records the calibration re-read and re-prices the later stages (#341)

- **`docs/benchmarks/2026-11-02-skillopt-ceiling/PREREGISTRATION.md` adds the dated amendment that the 2026-11-03 section asks for before the gate spends.** Ledger run `n15-ceiling-calibration-2026-11-03T12-54-22-002Z-99f3820d` metered $15.45 of its $22.04 cap over 580 requests and is closed, so the calibration stage holds $43.40 of its $50. It read train at commit `d9649d09`, gbrain `62637c96a` and MANIFEST `5729db40…`, with the knobs frozen. Opus's seed scored 1.000 on query, briefing and fact-check (24 train tasks each) at $0.1647 per rollout, and Sol's scored 1.000, 1.000 and 0.917 on half of train at $0.0736.
- **Sol still refuses most window reads at this pin.** 127 of its 246 briefing calls (52%) and 178 of its 212 fact-check calls (84%) were refused, and no refusal was followed by a recovered read, close to the first calibration's 48% and 84%. Opus had no refused call.
- **Every later stage is re-priced from the re-read's metered means and stays inside its cap:** a gate attempt $331.34 (cap $470), the stop-path read $411.71 ($650) and the E1 check $161.91 ($300). A gate attempt where Sol's gate is skipped costs about $227.96. The 1.25x re-price thresholds are $0.2058 per scored rollout on Opus and $0.0920 on Sol.
- No spend total, stage cap, arm, split or verdict rule changes. This release changes documentation only.

## [0.10.150] - 2026-11-03

### F6: BEAM-10M rerun at gbrain's current release, 8,000-token budget (#321)

- **The F6 scoreboard is published** in `docs/benchmarks/2026-10-29-f6-current-master/`. `scoreboard.md` is the custodian's render, and `publication.json` pins its receipt to results commit `b8b936a1` (SHA256SUMS `09ba1ff8`). Only aggregates are published; the sealed question ids and text stay in custody. It measures GBrain 0.60.493.0 (`0ccf2bdd`, 2026-10-29) on BEAM-10M, which was never used to tune gbrain, with a three-reader mean at 8,000 tokens: `gbrain-defaults` 61.0%, `baseline-file-agent` 68.2%, `ext-extract-first` 58.9%, `ext-memory-bank` 55.4%, `ext-verbatim-session` 50.8%, `ext-temporal-graph` 48.7% and `baseline-none` 25.8%, each on 199 of 199 questions. With ten conversations the comparison can only detect differences of about 13.6 points, so it is descriptive and no row is ranked. `baseline-hybrid` is not published, because its unit ran Q1's definition of that cell (A5 in the publication's disclosures). F6 spend settled at $2,909.74 across the six counted ledgers, within the $3,068.83 counted cap.
- **The preregistration and amendments A1 to A4b** are in `docs/benchmarks/2026-10-29-f6-current-master-preregistration.md`, with one campaign manifest per amendment under `campaign/`.
- **Harness.**
  - The gbrain-defaults shim builds the F6 fact brain under a recorded extraction cap and serves each arm's `{op, args, overlay}` policy, writing and reading back the six search keys.
  - `cell.ts` retrieves policy-major and refuses a cell id that both cell manifests define unless `--manifest` names one.
  - `reuse-check.ts` gates the reused A24 rows, and `publish.ts` assembles a publication from several manifests.
  - Other pieces: the D8 long-history reserve loader with its custody push, the `ext-temporal-graph` shipped-0.31 configuration, VM names that carry their expiry, and ledger rounding where reservations sum exactly to a cap.
- **Fixes from /ship's review.**
  - An overlay switch that fails part way now clears the stored overlay hash before it writes, so the next request rewrites and rereads every key instead of trusting a half-written configuration.
  - The readiness probe's F6-settings branch has a test.
  - Findings that would change a published number, a manifest, the pin or custody are filed as follow-ups (#332, #333, #334) and not changed here.

## [0.10.149] - 2026-11-03

### The SkillOpt ceiling attempt freezes v3, pins gbrain `62637c96a` and fixes the v3 query scorer and the gate's re-price stop (#309)

- **v3 is regenerated at calibration's frozen knobs** (`world-v3.ts` `DEFAULT_V3_KNOBS`): chain depth 4 to 5, 20 look-alike company pairs, 24 look-alike person pairs and 6 distractors per account. Task counts per family and split are unchanged. `MANIFEST.json` sha256 is `5729db40…` and `data_sha256` is `ecd2d5cb…` (10,986,498 bytes); `gen.ts check` regenerates it byte for byte.
- **Trained fact-check families make true claims (GST-1150).** superseded states, for about half its claims, the value in force on the claim's date while a later record holds another. not-founder makes the real founder's claim beside a false one, except for a company with a look-alike name, where lookalike-founder makes it. compound's partly true claims fill the splits apart from its wholly false ones. `statusSkewV3`, run by `gen.ts check` and the v3 test, fails the build when a report with every status FALSE, or every status VERIFIED, passes substance on a larger share of train or selection than of gate. The shares are now 58.3%, 58.3% and 61.1% (every FALSE) and 29.2%, 29.2% and 30.6% (every VERIFIED) on train, selection and gate. No two tasks of a skill share prompt text.
- **The query scorer keeps #308's negation rule.** "See" is a filler word after any negation, and up to three filler words may sit between the negation and the value, so "I wasn't able to see the 570 seats" fails as a refusal. The rule also fails some correct answers built that way, such as "I don't see the 240 seats changing"; the v3 README says so.
- **The gate's 1.25x re-price stop reads billed spend per scored rollout** on each target, over a window from stage start or the last stop, voided spend included. A window that billed spend and scored no rollout stops as `unscored-spend`, and each `--resume` opens a new window. The gate receipt reports voided spend per target beside the count of arms that carry it. On a budget stop it misses failed rollouts whose rows were never written; #331 tracks the fix.
- **Preregistration.** `docs/benchmarks/2026-11-02-skillopt-ceiling/PREREGISTRATION.md` adds the calibration amendment (two rounds, the frozen knobs, Sol's live read, re-priced stages, R65's review rule) and the 2026-11-03 amendment: the pin moves to gbrain `62637c96a`, the first calibration is exploratory and superseded, the data changes since the frozen knobs carry their hashes and guard shares, calibration is read once more before the gate, and the re-price rule reads as above. `docs/README.md` gains the preregistration's row.
- **Tests.** `test/eval/skillopt-method-v3.test.ts` pins every refusal form /ship's reviewers probed, the understated correct answers, the guard and the duplicate check. `test/eval/skillopt-ceiling-stages.test.ts` covers the re-price window with a pair whose rollouts half fail after a billed turn, an unscored pair followed by a clean resume, two unscored windows in a row and the over-price trigger. The gate's stand-in models now fail only tasks that have an in-form wrong answer, so labels do not shift with the data. No paid call ran.

## [0.10.148] - 2026-11-03

### A lease raise opens the campaign ledger from any directory (#326, #325)

- **`eval/runner/q1/raise-lease.ts` opens the ledger the campaign state names, wherever the raise runs from.** Since A23, `campaign.json` records the ledger path relative to the checkout, and `resizeHost` opened that path as written, so a raise run outside the repository root could not open the ledger (`create: false`) and refused. It now resolves the path as `Campaign` does. A relative path resolves against the checkout root (from `import.meta.dir`), and an absolute path is opened as written, except one from before A23 that no longer exists on this host but ends with the manifest's ledger path, which opens the manifest's ledger. A missing ledger still refuses, and no ledger is created. The change stays in `raise-lease.ts`, outside the campaigns' hashed tree, so no frozen hash changes.
- **The Q1 scoreboard preregistration gets amendment A26, a dated post-hoc documentation correction.** A20's list of raise refusals names the campaign budget, the ledger cap and the block cap. A26 adds the closed-run refusal from #320 and changes no outcome rule, cap or cell.
- **Tests.** `test/eval/q1-raise-lease.test.ts` adds four keyless tests. Three run the CLI from a directory outside the checkout. In them a relative ledger path opens the right ledger (this one fails on 0.10.147), an absolute path is opened as written, and a missing ledger, relative or absolute, refuses without creating a file. The fourth raises a lease whose `campaign.json` holds a pre-A23 absolute path from another host.

## [0.10.147] - 2026-11-03

### A closed campaign run refuses a lease raise (#319)

- **`eval/runner/q1/raise-lease.ts` no longer grows a lease's host reservation once the campaign run is closed.** Before, `resizeHost` checked the run budget, the campaign cap and the block cap but not `finished_at`, so a raise after the close committed new money to the closed run and then raised the VM lease ledger. It now reads `finished_at` in the same `BEGIN IMMEDIATE` transaction as the resize and refuses with "budget run <id> already finished", the refusal `BudgetRun.reserve` makes since 0.10.146. Giving the reservation back after a failed VM step still works on a closed run.
- **Tests.** `test/eval/q1-raise-lease.test.ts` adds two keyless tests. One raises a lease on the open run, closes the run and expects the next raise to be refused with both ledgers unchanged. The other closes the run while the VM step is in flight, fails that step and expects the host reservation back at its amount before the raise.

### pregate lets #321's three false positives through until gstack fixes them

- **`.gstack/pregate.json` accepts the neo4j dummy password in `docs/comparison-systems/ext-temporal-graph/**/docker-compose.yml`.** One `allowlist` entry for `env.kv` in the comparison system's `docker-compose.yml` files, its pattern that exact dummy value with an optional `neo4j/` user prefix (one letter written as a `\x` escape, so the policy file itself names no product), ending where the value ends: at whitespace, a quote or the end of the line. A longer value that starts with the dummy, such as one that goes on after a `.`, `@`, `/` or `:`, is still a finding. Main's `docs/comparison-systems/ext-temporal-graph/docker-compose.yml` already carries the value three times. The comparison system's database runs on the container's internal network only. The `secrets` check stays `fail` for every other finding and every other path.
- **Two files are allowed past the `strays` check by exact path:** `docs/comparison-systems/ext-temporal-graph/shipped-0.31/probe.py` and `test/eval/temporal-graph-shipped.test.ts`. gstack reads any file name starting with `probe` or `temp` as scratch, wherever it sits. Any other stray still fails. The check only reads files a pull request adds or renames, so the two entries do nothing once #321 is on main.
- **`literals` is a warning.** #321 raises the D8 split's `selection.limit` from 10 to 300, and the check reports 80 test locations that hold an unrelated `10` and name the module.
- **Both go back once gstack fixes the heuristics.** The two false positives are filed as GST-1211; when that gstack version is the floor, `strays.allow` and `warn` come out of the policy and both checks are `fail` again. gstack reads this policy from the base branch only, so it applies to pull requests that run pregate after this lands. It changes no existing /ship receipt: a receipt is bound to its PR's head, and a pregate record goes stale only when its tree or a user-owned policy outside the repository changes.

### RS1 custody scripts: mint, validate and hash the sealed ranking set (GST-1154, PR 1 of the RS1 plan)

- **`eval/custody/rs1/mint.sh` runs BEAM's generator (commit `b2da22e`) in custody, one conversation and one step at a time** (topic, topic check, plan, question, answer, chat, truncate, probe, select, rubric), through `rs1_mint.py`. Each conversation's seed is an HMAC of the private seed file, so its topic, profile and item selection are deterministic, and a rerun verifies and skips every finished step instead of sampling again. The output directory must be named `rs1-custody*` and sit outside any git checkout. The seed file (`*.rs1-seed`, mode 600 or 400, outside any checkout) has no default. Each step runs under `env -i` with only the variables it needs, from inside the output directory, and every file it writes is readable by its owner only (`umask 077`). In a paid run, each paid step goes through `eval/runner/harness-metering-proxy.ts` joined to the open RS1 ledger run, so the ledger prices and reserves every request before it is sent. The proxy gets its one provider key through the environment, never on a command line. The steps that call no model (`chat_json`, `truncate`) get no proxy, and the model slot BEAM gets in them refuses any call. BEAM's own model client is replaced by a REST shim for gemini-3.8-flash: BEAM hard-codes gpt-4.1-mini for its plan stage and calls Gemini through its OpenAI-compatible path, which the ledger cannot price. BEAM's files are not modified. `requirements.lock` pins BEAM's Python dependencies by hash for a uv install. `--fake` replaces the pipeline and every model call with a deterministic stub, and `--stub-model` runs BEAM's own code against a stub model. Neither spends anything.
- **`eval/custody/rs1/validate.ts` applies the draft preregistration's gates and prints counts and hashes only.** A conversation is dropped for length outside 1.07M ± 15% cl100k tokens, for 13-gram contamination of 1% or more against any single public BEAM chat or questions file, or as an exact or near duplicate. An item fails if it is missing, a duplicate, a public question, or cites no turn in the chat, or if either validator rejects it: gemini-3.8-flash and claude-haiku-5-5 must each find the reference answer supported by the cited turns. Abstention items are checked by a chunked absence scan, in which both validators read the whole conversation in overlapping 60,000-token windows. The per-ability floor marks a conversation "regenerate" until it has used three selections, then drops it, and the verdict is "stop" when more than 20% of the items in finished conversations fail. `mint.sh --regenerate <report>` replaces exactly the failed slots, and a failed candidate is never chosen again for its ability. It refuses a report that read another chat than the conversation's, and a paid mint takes only a report the two paid validators wrote. A rerun after an interrupted regeneration skips the conversations it already regenerated. Paid validation needs `--paid` and an open ledger run (`requirePaidArm`, then `startPaidRun`'s fetch guard). A validator error leaves the conversation incomplete rather than triggering a paid regeneration, and cached replies are never bought twice. `--fake`'s stand-in validators carry their own ids and every cache key carries a version, so a fake run's replies never answer a paid run.
- **`eval/custody/rs1/hashlist.ts` writes the custody hash list** in `sha256sum` format and prints only its SHA-256, the one value the plan publishes. `--check` compares a restored tree with the list for the restore drill.
- **`.gstack/pregate.json` gets a `sealed` key** that refuses commits adding a path under `rs1-custody*` or a `*.rs1-seed` file (case-insensitive), and added lines that carry the RS1 custody marker or a seed in the seed file's format. The custody marker is written into each conversation's topic, topic-attempt and rubric files and into every item of BEAM's `probing_questions.json` and its attempts. BEAM's chat, plan, topics and per-ability candidate files keep BEAM's formats and are guarded by their path only. The key uses only fields from gstack 1.91.311.0 or earlier, below the repo's 1.92.35.0 floor. No other key changed.
- **Measured on BEAM's public data (keyless): the 1% contamination gate sits inside the overlap that independent BEAM conversations already share.** With public conversations 1M/1, 1M/2, 1M/3 and 10M/1 held out, each shares 1.2% to 2.1% of its distinct 13-grams with the union of the other public files, and 0.78% to 1.31% with the single closest file (`chats/10M/3/chat.json` for all four). Two of the three 1M conversations would fail the 1% rule. The gate stays at the draft's 1% for stage 0 to calibrate before the freeze, and the report gives both shares.
- **Tests.** `test/eval/custody-rs1.test.ts` (28 tests, keyless) mints fake sets with `mint.sh --fake` and asserts that no topic, item, chat or seed text appears on stdout or stderr from mint, validate or hashlist. It also checks seed determinism, resume without re-sampling, mint's refusals, each validate gate on synthetic sets, the regenerate round trip, rejection by ability across two regenerations, the refusal of a report from another chat, that a `--fake` run's cache never answers a `--paid` run, that `start_proxy` passes a dummy key through the environment and never on the `env` or proxy command line, the hash-list check, the ledger pricing both validator requests, and that no committed RS1 file matches the sealed key's text rules. No paid call ran, and no committed result changed. `test/eval/custody-rs1-real-mode.test.ts` runs real-mode `chat_json` and `truncate` with no metering proxy and checks that the model slot BEAM gets refuses every call.

### /ship's reviewers leave out the regenerated v3 SkillOpt data (#316)

- **`.gstack/ship-policy.json` sets `review_exclude_paths` to the five generated v3 subdirectories**, one pattern each (`eval/data/skillopt-method-v3/briefing/**`, `fact-check/**`, `query/**`, `seeds/**` and `world/**`). The key needs gstack 1.93.33.0 or later, and the policy's `min_gstack_version` of 1.94.4.0 (above) already covers it. gstack reads the policy from the base branch only, so it applies to pull requests reviewed after this lands. #309 regenerates the v3 data, and its reviewer diff was 21,860,233 bytes, over gstack's review ceiling of 2,000,000 bytes. On a local merge of #309 with this policy as its base, 16 data files are left out and the reviewer diff is 70,289 bytes.
- **CI still checks every excluded file byte for byte.** The patterns name exactly the directories `gen.ts` writes and MANIFEST.json lists, so a subdirectory added later stays in review. In the `tests` job, `test/eval/skillopt-method-v3.test.ts` regenerates v3 and compares it with the committed files and MANIFEST.json. In the `checks` job, `bun run validate` checks the files against MANIFEST's sha256 values. A one-byte change to `query/train.jsonl` fails both. README.md and MANIFEST.json sit at the dataset root, outside the patterns, so reviewers still read them: no check covers the hand-written README.
- **`eval/runner/skillopt-method/dataset.ts`'s doc comment names the `world/` directory** instead of the full path of `world/pages.jsonl`. gstack keeps an excluded file in review when code that stays in review names its full path, so the old comment would have kept the pages file in #309's diff.

### gstack's pregate and /ship use CI's test run instead of running the suite again

- **CI's new `tested-tree` job records what the run tested** (`scripts/ci-tested-tree.ts`). After the checks job and all four test shards pass, it uploads `tree.json`: the run, the tree it tested, every test file it ran and how many Bun tests ran. The Bun files come from each shard's JUnit report, so the record lists only files Bun actually ran; the Python file is the one the checks job runs. The job runs no tests. It fails, and uploads nothing, when a file the inventory lists did not run: Bun's report leaves out a test file that registers no tests, and a run missing one file carries no lane, so the job goes red instead of carry stopping quietly. No existing job changes what it checks.
- **`.gstack/pregate.json` maps the test lanes to that run** (gstack 1.94.0.0, F1). `run_profiles` names the `ci.yml` jobs and the `tested-tree` artifact, and `ship_lanes_from` maps `bun run test`, `TEST_SHARDS=1 bun run test`, `TEST_SHARDS=2 bun run test`, `bun run test:unit` and `bun run test:py` to the files each one runs. When a green run at the branch's exact, clean tree lists every one of those files, /ship takes it as the lane's result and the pregate's tests stage counts the selected test files it ran as passed. A dirty tree, a fork run, a run older than 24 hours, a newer red or running run, or a pull-request run that tested a merge with a newer main never carries. Any other lane command still runs on the machine.
- **The repository floor moves to gstack 1.94.4.0.** gstack before 1.94.0.0 refuses a `pregate.json` that has `ship_lanes_from`, so `.gstack/ship-policy.json` raises `min_gstack_version` from 1.92.35.0 to 1.94.4.0, the version this crew requires. An older session's check names the upgrade.
- **CLAUDE.md lists the lane commands that carry.**
- **Tests.** `test/eval/ci-tested-tree.test.ts` checks the inventory each lane prints, the JUnit reading (on a hand-written report and on one Bun writes), the `tree.json` fields for push and pull-request runs, the `record` command's pass and its failure when a file did not run, the refusals, and that `ci.yml`, `pregate.json` and `package.json` agree on the jobs, the artifact, the lane commands and the Python tests.

### The Q1 scoreboard is re-rendered under the stop rule

- **README's Q1 block and `docs/benchmarks/2026-10-06-scoreboard/scoreboard.md` are the custodian's re-render of the sealed receipt with `scoreboard.ts` at `a1c346e8`.** `publication.json` now records results commit `bf902d9f`, whose `SHA256SUMS` hashes to `00fabc3b…3f2d` (was `f15e7302`, `9a955a32…84b5`); only the four aggregate lines changed, and the receipt's inputs did not. `bun eval/runner/scoreboard.ts check --commit bf902d9fdacd814940ab12ef4c453fb36ea1d4cb` matches both public files.
- **Only the file agent's rows moved.** BEAM-10M: 68.0% (193/199, incomplete) to 67.2% (199/199, 95% interval 64.0% to 70.7%), with 6 product failures and no harness failures; its Opus reader 73.5% to 71.3%. BEAM-1M sealed: 71.1% (239/240) to 71.1% (240/240); its Opus reader 76.5% to 76.2%. Its S1 sensitivity views: 68.6% (191/197) to 67.8% (197/197) without shipped-defaults' 10 `harness_invalid` answers, and 69.6% (154/159) to 68.9% (159/159) on temporal-graph's 8 conversations.
- **The first loss bullet still cannot tell the file agent from gbrain.** On the questions both scored, the file agent against gbrain's whole-system row was 68.3% against 59.0% on 192 questions and is now 67.6% against 58.9% on 198 (difference -8.7 points, Holm-adjusted p 0.1665); the detectable difference is about 12.4 points (was 12.9). The generator's wording now names the evidence and the shared questions, and the opening sentence rounds the power check to 13.6 points.
- **Docs.** README's paragraph above the block names the new commit and drops the explanation the re-render made unnecessary; corrections, the report's provenance table and row note follow. No stop's HTTP status was recorded (the records, meters and ledger keep neither status nor error text, and the proxy logs went with the runner VMs), so the docs describe the stops as classified from the error text. The public files are byte for byte as the custodian's render wrote them.
- **Tests.** `test/eval/verify-documentation-refresh.test.ts` anchors its three stale-figure cases on the new paragraph's wording, whose power check now reads 13.6 points (was 13.58), and splits the paragraph before its loss-bullet sentences for the next-paragraph case.

### The 8k conversion gate holds the facts block to the row cap of the decision's pinned gbrain (#311)

- **`retrievalChecks` now checks the facts-block row cap that the decision's pinned gbrain applies** (`eval/runner/budgeted-delivery/c8k.ts`). From gbrain v0.60.555.0 (gbrain#8411) the block stops at the caller's `limit`. A decision pinned there or later now holds A3 and B3 to `min(40, limit)`: 25 rows, the limit c8k passes in their query. Before v0.60.555.0 the cap stays at 40. The guard used to check 40 rows at every pin, so at a new pin a regression that let rows 26 to 40 through would have passed the gate.
- **The committed decision does not change.** It pins gbrain `cf3ec433` (v0.60.461.0), whose block takes up to 40 rows whatever the limit, so its guard, gate receipts, numbers and verdicts stay as recorded. Those receipts record each arm's mean fact rows and largest fact-token total, not each result's row count, so the repo alone cannot show whether a held-out result had more than 25 rows.
- **`productUnderTest` now refuses a decision whose `gbrain.version` differs from the build's VERSION**, as it already did for the commit, because the row cap reads that field.
- **Tests.** `test/eval/budgeted-delivery-c8k.test.ts` checks that 25 rows pass and 26 fail under a v0.60.557.0 decision, that 26 fail at exactly v0.60.555.0 and pass at v0.60.554.0, and that 26 pass under the committed decision. The new test failed on main before the fix.

### The scoreboard scores an agent's turn-cap and context-overflow stops as product failures

- **`eval/runner/scoreboard.ts` now takes its product failures from the outcome rules (`eval/runner/memory-qa/outcomes.ts`).** It kept its own list, `retrieval_error` and `unsupported`, so an answering agent's `turn_cap` or `context_overflow` stop fell through to the judged path, found no judgment and left its question as a harness failure. The preregistered rule scores those stops 0 and keeps them in the denominator, and the ruling of 2026-11-03 via GBRA-108 is that this rule wins. Only an answer or retrieval row recorded with one of those two outcomes scores differently; every other outcome scores as before.
- **The Q1 scoreboard's file-agent cells change at the next custody render.** Its published render counted 7 `context_overflow` stops, all `claude-opus-5-5` answers the file agent classified as context-length refusals from the error text (no stop's HTTP status was recorded), as harness failures. The custodian's rescore under the rule puts the file agent's BEAM-10M row at 67.25% (199/199, was 67.96%, 193/199) and its BEAM-1M sealed row at 71.11% (240/240, was 71.13%, 239/240). No other system's row changes. README's block and `scoreboard.md` stayed as first published until the custody re-render above, because the public check pins both to the published `SHA256SUMS`.
- **Tests.** A new case in `test/eval/scoreboard.test.ts` turns three of a synthetic file agent's passing answers into one `turn_cap` and two `context_overflow` stops and expects three more product failures, the same valued count and a lower mean. It fails before the fix, which counts the three as harness failures.
- **Docs.** README's paragraph above the Q1 block, a new Q1 section in [corrections](docs/corrections.md#q1-head-to-head-scoreboard) and a row note in the [scoreboard report](docs/benchmarks/2026-10-06-scoreboard-report.md) say what the published cells leave out, name the rule and give the rescore. F6's documents are unchanged.
- **Campaign identity.** `scoreboard.ts` renders receipts after their cells run, so no campaign's executed tree changes. A receipt that holds such a stop and was rendered before this release, Q1's included, keeps its stored `scoreboard.json`, which `check --custody` refuses until the receipt is rendered again.

## [0.10.146] - 2026-11-03

### A closed budget run refuses new reservations from every handle

- **`BudgetRun.reserve` now refuses a closed run.** Before, a close (the opener's own, a joined process finishing the run, or `budget-ledger.ts close`) only stopped later `join` calls. A handle that joined before the close kept reserving against the run, and kept spending. Now `reserve` reads the run's `finished_at` in the same `SELECT`, inside the write transaction that records the reservation, and refuses with the error `join` already uses: `<description>: budget run <id> already finished`. A close and a racing reservation can't interleave, because `closeRun` takes the same write lock. The refusal is a `BudgetExceededError`, so every caller already treats it as a terminal budget stop and never retries it. A new allowance is refused the same way.
- **What a close leaves open.** A reservation or allowance taken before the close still settles through the handle that took it, and an open allowance keeps admitting requests up to its amount until it is closed. A process started after the close can't join the run to settle, so settle or abandon open leases and batch intents before closing a run.
- **Tests.** `test/eval/budget-ledger.test.ts` adds four keyless tests. A joined handle that closes the run is refused and records nothing. A close through either of two handles, or through `closeRun` (what `budget-ledger.ts close` calls), stops the other handle. An open run reserves and settles as before. Reservations and allowances taken before the close still settle. Three of the four fail on main at `8c5cf784`; the open-run test passes there by design. `test/eval/skillopt-ceiling-preconditions.test.ts` checks that `refusalKind` reads the closed-run refusal as a budget stop.
- **Docs.** The "Failures stop spending" list in `docs/budget-ledger.md` gets the closed-run rule and what a close leaves open.

## [0.10.145] - 2026-11-03

### gbrain pin moves to v0.60.557.0: a SkillOpt rollout shows the model MCP's suggestion and fix on a refused read

- **The product pin moves from `311a83bbe` (v0.60.553.0) to master `62637c96a` (v0.60.557.0)**, 59 commits and four releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are. gbrain's dependency list did not change, so `bun.lock` changes only the `gbrain` entry. The range has no migration or schema change.
- **A refused read in a SkillOpt rollout now hands the model the error an MCP caller gets (gbrain#8458, v0.60.557.0).** Before, when a read tool refused or failed in either SkillOpt registry (the read-only rollout registry and write-capture), the model saw only the error's message, such as `get_page: pass one window selector, not 2 (got lines and bytes).` Now it sees the JSON error a read-scope HTTP MCP caller gets for the same call: `code`, `message`, `suggestion`, a docs link and, where gbrain has one, a runnable `fix` that names only tools the rollout offers. MCP output is unchanged.
- **Sol's recorded calls, replayed through the pinned rollout registry, refuse and read exactly as at `311a83bbe`**: 36 of 651 read and 615 refuse. The refusals are 436 `get_page` calls with two or three window selectors, 169 with a real `known_as_of` beside read-view arguments, 1 with `grep` beside `lines`, 1 whose arguments are not JSON, and 8 `traverse_graph` calls with a hop chain beside `depth`, `link_type` and `direction`. Each of the 614 refusals the registry answered now carries code `invalid_params` and a suggestion, and the 605 `get_page` refusals on window selectors or `known_as_of` also carry a `fix`. Sent once as written, the fix reads all 436 multi-selector calls. The 169 `known_as_of` fixes drop the read-view arguments but still find no page: the probe's corpus brain records no page history (164 calls, `coverage_from`), or the instant Sol asked for is in the future (5 calls, all on 2027-01-01). The `traverse_graph` and `grep` refusals carry a suggestion but no fix. The replay sends each argument set once and follows each fix once, so it shows where the fix leads, not whether Sol follows it; a Sol rollout at this pin, such as the `query` rerun the N15 report asks for, measures that.
- **The facts block now needs the caller's token budget (gbrain#8448, v0.60.555.0).** A `query` without `token_budget` no longer gets the facts block through the no-budget evidence plan's implicit budget, so its `limit` caps the whole result. A `query` with a budget gets at most `limit` block rows, and block rows take the top page's score instead of outscoring every page. The memory-qa harness holds `search.query_facts_block` off (`HELD_GBRAIN_DEFAULTS`), so its runs do not change. The budgeted-delivery arms (`eval/runner/budgeted-delivery/c8k-product.ts`) pass `token_budget` 5,500 with `limit` 25, so at this pin their block holds at most 25 rows. No committed result was re-run.
- **The rest of the range reaches no harness path.** v0.60.556.0 gives each engine its own settings caches and search telemetry writer, and a process with one brain behaves as before. v0.60.554.0 fixes install, setup, doctor and MCP verify on several install and serve shapes and rebuilds the admin UI bundle; a segmented version's `body_ref` from `get_versions` or `known_as_of` no longer names a windowed `get_page` read.
- **Tests.** `test/eval/skillopt-rollout-empty-args.test.ts` reads each refusal as the JSON error the model sees. A new check sends one two-selector `get_page` call through the gateway tool loop and reads the tool result the model gets: the code, the message, a suggestion and a fix that reads the lines window alone with `body: "window"`. The replay also checks that every refusal carries a suggestion, and it follows each fix once, expecting the counts above. The four tests that read a refusal fail at `311a83bbe`. Cats 37 to 39, `test/eval/gbrain-query-system.test.ts`, `test/eval/skillopt-method-probe.test.ts` and `test/eval/skillopt-ceiling-preconditions.test.ts` pass at this pin unchanged.
- **Docs.** The hub sentences name the new pin. README's and the settings page's facts-block sentences say the block needs a token budget and takes at most `limit` rows. README's memory trust row names `62637c96a` for its keyless check, and the docs index's SkillOpt method row says a refusal now carries MCP's fix, which reads every multi-selector `get_page` call when followed.
- **Campaign identity.** `package.json` and `bun.lock` are in the F6 campaign's executed tree, so this release counts for F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed. A SkillOpt rollout at this pin (N15, Cats 30 to 33) sees different tool results from one at `311a83bbe`, so its scores are a new identity, never pooled with earlier runs.

## [0.10.144] - 2026-11-02

### gbrain pin moves to v0.60.553.0: SkillOpt's rollout registries read Sol's other empty arguments as absent

- **The product pin moves from `a131fb20e` (v0.60.549.0) to master `311a83bbe` (v0.60.553.0)**, 69 commits and four releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are. gbrain's dependency list did not change, so `bun.lock` changes only the `gbrain` entry. gbrain's Particle provider (gbrain #8324) is still an open pull request and is not in this release, so unit U9 of the particle-1 plan keeps waiting.
- **SkillOpt's rollout and write-capture registries read the empty values a parameter's schema rules out as absent (gbrain#8444, v0.60.553.0)**: `0` below a numeric minimum, `[]` where a list must be non-empty, `{}` on a read op's object that requires a member, `false` on a flag that acts only when true, and `get_page` `context` without `grep`. MCP, `gbrain call` and the subagent registry share the same normalization. A value inside the valid range is never dropped, except `context`, which is dropped at any value when `grep` is absent. `{}` counts as absent only on read ops, so `edit_page` with `within: {}` still refuses; SkillOpt's registries serve no real write op, only write-capture's virtual `put_page`, `submit_job` and `file_upload`, which skip this normalization, so that limit does not reach a rollout.
- **Sol's recorded page reads still fail on this path.** Replayed through the pinned rollout registry, the N15 frontier probe's 651 recorded Sol calls come out as follows. All 6 `get_backlinks` calls read, as at `a131fb20e`. 30 of the 38 `traverse_graph` calls, the ones sending `hops: []`, now read; the other 8 send a real hop chain beside `depth`, `link_type` and `direction` and still refuse. All 607 `get_page` calls still fail. The 436 that failed on `context` without `grep` now pass that rule and stop at the one-window-selector rule, because Sol sends both `lines` and `bytes` (183 calls) and often a real `around_chunk_id` as well (253). 169 refuse on a real `known_as_of` beside read-view arguments, 1 on `grep` beside `lines`, and 1 sent arguments that are not JSON. So 36 of 651 calls read and 615 refuse. All 606 recorded `get_page` calls with JSON arguments carry both `lines` and `bytes`.
- **What a SkillOpt rollout shows Sol on a refusal.** gbrain's gateway tool loop returns only the error's message to the model, for example `get_page: pass one window selector, not 2 (got lines and bytes).` The suggestion and the runnable `fix` that #8444 adds reach MCP callers but not a SkillOpt rollout. #8444 also changed what Sol reads before its first call: `get_page`'s description and its window parameters now say to pass one window selector. The replay sends argument sets Sol wrote against the old text and calls each once, so it shows neither Sol's first calls at this pin nor whether it recovers on its next turn; a Sol rollout at this pin, such as the `query` rerun the N15 report asks for, measures both.
- **Tests.** The replay in `test/eval/skillopt-rollout-empty-args.test.ts` now expects the counts above. It fails at `a131fb20e`, where the 436 calls stop on `context` and all 38 `traverse_graph` calls refuse. The test's other four checks are unchanged and pass. The harness still sends each recorded argument set as Sol sent it. The typecheck and Cats 37 to 39 needed no change at this pin.
- **Six slow tests now set a 60-second timeout.** In `test/eval/situation-recall-regression.test.ts`, "release validation discovers a new category even with a freshly hashed old inventory", "new capability acceptance applies only to C1 while baseline misses remain measurements", "native output-dependent empty precision is tagged and unequal paired eligibility blocks" and "mapped native metrics cannot turn a dummy metric and loose floor into release proof" took 3.4 to 5.7 seconds each in one timed run of the file at the old or new pin on a 4-CPU machine, against bun's 5-second default. The first two failed this release's local pre-merge check, and alone at the old pin the first timed out in 3 of 7 runs. In `test/eval/longmemeval-m-pilot-replay.test.ts`, "source builder rejects scoring labels and unguarded live work" took 4.2 and 5.0 seconds and failed the pre-merge check once at 5.6 seconds, and "uncalibrated cue-on diagnostic still requires current product embedding signature" took 4.0 and 3.9 seconds. Each now sets 60 seconds, the timeout both files already give their other slow steps. Their assertions did not change, and this release does not touch the code they test.
- **Docs.** The hub sentences name the new pin, README's memory trust row names `311a83bbe` for its keyless check, and the docs index's SkillOpt method row says every recorded Sol `get_page` call still refuses and only a Sol rerun can show whether its page reads recover.
- **Campaign identity.** `package.json` and `bun.lock` are in the F6 campaign's executed tree, so this release counts for F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed. A SkillOpt rollout at this pin (N15, Cats 30 to 33) can see different tool results from one at `a131fb20e`, so its scores are a new identity, never pooled with earlier runs.
## [0.10.143] - 2026-11-02

### N15's paid stages refuse receipts from another pin, resend only what was never billed, and stop at a budget refusal

- **A stage refuses a receipt from another gbrain pin** (GST-903). `--stage f0b` and `--stage test` read the receipts they build on (`--from`, `--other`) only when the receipt ran at this tree's gbrain pin. `--accept-pin <sha>`, the whole pin or at least the first 7 characters of its commit, reads one from another pin, and the new receipt records the pin it accepted as `resolved_config.accepted_pin`. A receipt that records no pin is refused with its own message. The committed frontier receipts ran at `ca1281a2`, so reading them in this tree needs `--accept-pin ca1281a2`.
- **The one-shot proposer sees the seed and the success criteria as written.** Only the block of training-task trajectories is withheld from: WITHHELD replaces each forbidden marker and each corpus slug the train split does not show, and the input says what WITHHELD marks. Before, the withholding ran over the whole input, so it could replace the seed's own rules, such as the fact-check seed's "<5% unverifiable", with WITHHELD. A seed or criteria text that names a corpus page the train split does not show is refused.
- **The harness is the only layer that resends a request.** Every rollout attempt and the harness proposer call run under a pass-through gbrain invocation guard (`withoutSdkRetries`), so gbrain sends them with the AI SDK's own retries off. The harness resends a rollout or a proposer call at most twice, 15 s and then 60 s later, and only when the failure proves nothing was billed: the connection failed before sending, or the provider answered 429 or 529 before the rollout finished any model turn. A 5xx is never resent, because a gateway can return one after forwarding the request, and neither is a 429 after a finished turn, so a retry never replays billed turns. Each retry is logged and counted as `retries` in the stage's meter, and its calls are in the cost.
- **A budget refusal or the tripwire stops the arm.** A refusal from the budget ledger, from gbrain's SkillOpt hook cap, or from the metering proxy (402 over the cap, 503 without a key, 403 off the model allowlist) marks the arm `budget_exhausted`. No later rollout of that arm sends anything, and the arm reads incomplete, never as a score. The proxy's 403 tripwire marks the arm `cell_invalid` the same way.
- **An arm with any errored task still has no score**, as in 0.10.141. In the test stage, an arm with no score also has no `correct_rollouts` and no cost per correct answer.
- **Tests.** `test/eval/skillopt-ceiling-preconditions.test.ts` (new, keyless) checks the pin refusal, the proposer input's scope, and which failures are resent or stop the arm, through cause chains and the AI SDK's retry wrapper. Through an HTTP fake below the budget ledger, it checks that each provider request from a rollout on either target, from the harness proposer, and from `runSkillOpt`'s one-shot and loop steps reserves and settles one ledger entry. It also checks that a proxy refusal or the tripwire stops the arm after one request, a forwarded 504 is sent once and charged at its reservation, a 529 or 429 is resent by the harness with one SDK attempt each, and the ledger's own cap refuses the next request before sending. `test/eval/skillopt-method-probe.test.ts` passes `--accept-pin` where it reads the committed receipts.
- **No committed result changes.** The frontier probe and the sealed test read ran before these rules and keep their receipts and reports.

## [0.10.141] - 2026-11-02

### gbrain pin moves to v0.60.549.0: SkillOpt's rollout registries read GPT's empty optional arguments as absent

- **The product pin moves from `ca1281a2e` (v0.60.542.0) to master `a131fb20e` (v0.60.549.0)**, 268 commits and seven releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are. gbrain's dependency list did not change, so `bun.lock` changes only the `gbrain` entry. gbrain's Particle provider (gbrain #8324) is still an open pull request and is not in this release, so unit U9 of the particle-1 plan, the pin that picks it up, keeps waiting.
- **SkillOpt's rollout and write-capture registries treat `""` and `null` optional arguments as absent (gbrain#8429, v0.60.549.0)**, then check the rest against the operation's schema, as MCP dispatch already did. `gbrain call` drops them the same way, and a remote `memory_recall` with an empty `acting_user` reads as one without it. At `ca1281a2e` the registries handed GPT-6.1 Sol's `known_as_of: ""`, `cursor: ""`, `section: ""` and `grep: ""` to the handler, which refused them, so every Sol `get_page` and `get_backlinks` call in the N15 frontier probe failed.
- **The SkillOpt registries also refuse a wrong-typed or out-of-enum argument before the handler runs** (`invalid_params`), where `ca1281a2e` handed it to the handler. A SkillOpt rollout at this pin (N15, Cats 30 to 33) can see different tool errors from one at `ca1281a2e`, so its scores are a new identity, never pooled with the November 1 re-baseline or the November 2 N15 runs. Those reports keep their pins and were not re-run.
- **Sol's page reads still fail on this path.** Sol fills in other optional arguments with defaults that gbrain's argument rules refuse, and #8429 leaves those rules alone. Replayed through the pinned rollout registry, all 6 of the frontier probe's recorded Sol `get_backlinks` calls now read, but all 607 recorded `get_page` calls still fail (436 on `context` without `grep`, 169 on a real `known_as_of` beside read-view arguments, 1 on `grep` beside `lines`, and 1 whose arguments Sol sent as a 9,714-character string that is not JSON), and so do all 38 `traverse_graph` calls (`hops` beside `depth`, `link_type` or `direction`). So while Sol keeps sending these defaults, a Sol rollout at this pin, such as the `query` rerun the N15 report asks for, still has its page reads refused.
- **Tests.** `test/eval/skillopt-rollout-empty-args.test.ts` (new, keyless) runs a Sol rollout through the gateway tool loop on a fake transport, calling `get_page` and `get_backlinks` with `""` and with `null` optional arguments, and checks each answers as the call without them does. It checks both registries directly, including that a non-empty bad `known_as_of` still refuses and a wrong-typed `include_content` is refused, and it replays the recorded Sol calls above. Every test in it but the corpus check fails at `ca1281a2e`. The typecheck, N15 and Cats 30 to 33 needed no harness change at this pin, because the harness fakes send only valid arguments.
- **Docs.** The hub sentences name the new pin, README's memory trust row names `a131fb20e` for its keyless check, and the docs index's SkillOpt method row says a Sol rerun at this pin would still lose its `get_page` and `traverse_graph` reads. The one-line opening paragraphs of `eval/CONTRIBUTING.md`, `eval/CREDITS.md`, `eval/README.md` and `docs/comparison-systems.md`, and that page's LongMemEval paragraph, now put each sentence on its own line, so a later edit to another sentence does not conflict with this one.
- **Campaign identity.** `package.json` and `bun.lock` are in the F6 campaign's executed tree, so this release counts for F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed.

### SkillOpt method benchmark (N15): task sets, scorer, frontier probe and the sealed test read

- **A new report-only category, `skillopt-method` (N15), for comparing skill optimizers on gbrain's own skills** (issue GST-799, plan decision A). `bun eval/runner/n15-skillopt-method.ts` runs keyless: it checks that the task sets regenerate byte for byte and match their manifest, that the seed skills match their pinned sha256, that every solvability control passes and no empty or "I don't know" answer does, lists the seed tools the rollout does not serve, and runs the A1 probe end to end on an in-process fake transport. It spends nothing and gates nothing.
- **Task sets** (`eval/data/skillopt-method-v1` and `-v2`, each frozen by sha256 and checked by `validate-data`): 84 tasks for each of `query`, `briefing` and `fact-check` (24 train, 24 selection, 36 sealed test), generated by `eval/generators/skillopt-method/` from messy-company-v1's governing-records dev labels and world-v1's facts. The v1 figures follow; v2 has its own bullet below. Each task has one anchor; no anchor, gold fact or gold page appears in two splits. An independent oracle confirmed every gold value and dropped 79, 39 and 53 candidates. Negative controls name people or companies no page carries. Briefing tasks list the day's meetings.
- **Scorer** (`eval/runner/skillopt-method/score.ts`): correct only when every gold value matches a tolerant pattern and a gold page is cited in the skill's own form (`briefing`'s `[Source: slug, updated DATE]`, `fact-check`'s statuses). It plugs into gbrain's `scoreSkillOnTasks` `scoreFn` seam; citation nDCG is reported, never counted. One criteria text per skill names no gold, and a failed check renders without its argument. A mutation suite covers the kit's five fakes, a wrong citation, paraphrases, abstentions and a gold-pasting skill. `eval/runner/skillopt-method/audit.ts` flags corpus-specific tokens a frozen skill added to its seed.
- **The A1 probe** (`--probe --paid --budget-run-id <id>`, $20 cap): no skill, the seed, two one-shot rewrites through `runSkillOpt` and the seed on Opus 5.5, on the selection split only, with the gate preregistered in [the preregistration](docs/benchmarks/2026-11-01-skillopt-method/PREREGISTRATION.md). Probe 1 ran on v1 ([summary](docs/benchmarks/2026-11-01-skillopt-method/probe/probe1/summary.json)): no skill qualified, and a one-shot rewrite reached the ceiling on all three, so the gate called for one hardening round. Probe 2, on v2, was stopped on the Captain's instruction after `query` and part of `briefing`, when the targets moved to frontier models ([summary](docs/benchmarks/2026-11-01-skillopt-method/probe/probe2/summary.json)).
- **v2, the one hardening round** ([`eval/data/skillopt-method-v2`](eval/data/skillopt-method-v2/README.md), seeds 15011 to 15013). Probe 1 found v1 too easy: the shipped seed scored 1.00 on `query` and 0.96 on `briefing` on the selection split, and one rewrite took `fact-check` from 0.58 to 1.00. v2 keeps v1's output contracts, check kinds, split sizes, group rule and oracle, and asks for procedure:
  - `query`: a value as of a date that a later record superseded (a third of the set), two values at once, and a founder reached through a person or a meeting, cited by the founder's own page;
  - `briefing`: every external meeting on a calendar of two or three, one of them sometimes with a person no page carries;
  - `fact-check`: claims stating a superseded value, and compound claims to check part by part.

  The scorer gains one citation check per source (`gold.cite`) and an abstention beside answered meetings; v1 still regenerates byte for byte. The runner and probe read v2 by default and check both versions.
- CLAUDE.md's test table points shipped-skill changes at N15; the category's default models (the Opus 5.5 and GPT-6.1 Sol targets and the Opus 5.5 proposer) are registered in `test/eval/model-defaults.test.ts`. N15 runs in the offline BrainBench tier. The category catalog tests list it, and `eval/runner/brainbench-shard-weights.json` gives it 6 s, measured on a 4-CPU cloud machine before its first CI run.
- **The frontier probe** (plan revision 3, decision A3; `eval/runner/skillopt-method/headroom.ts`, `one-shot.ts` and `rollouts.ts`). The A1 probe targets `claude-opus-5-5` and `gpt-6.1-sol` (`--target opus|sol`, default `opus`) in two stages. `--stage f0a` scores no skill at 1 run per task and the seed at 3 on v2's selection split. `--stage f0b --from <F0a receipt>` runs only the pairs whose seed is in [0.20, 0.80]: the harness one-shot runs the seed once on each train task and makes one Opus 5.5 call per rewrite, twice from the same trajectories; each rewrite is audited before it is scored at 3 runs per task, and one that fails the audit is recorded and not scored. The proposer sees the slug and title of each page the train split shows and never page text; selection gold and every other corpus slug are withheld. Each pair records its mean cost per rollout, calls per rollout, cached share of input tokens and reasoning tokens, and a pair over $0.40 (Opus) or $0.20 (Sol) per rollout stops the stage with `reprice-trigger`. The gate reads each target (build, build-one-skill, stop, out-of-band or incomplete), and `counted_skills` picks at most two skills per target. Retrieval is keyword only on both targets (`embedding_disabled`, an embedding model whose key the run never holds, query expansion and reranker off), and a run holds only its target's key, plus Anthropic's for F0b's proposer. `--smoke` runs one seed rollout per target. Keyless tests drive F0a, F0b and the smoke for both targets on fake transports and a stubbed fetch. The Haiku 5.5 probe stays reproducible as `--target haiku`, marked historical. The probe ran at gbrain `ca1281a2` (0.60.542.0) for $145.04 ([results](docs/benchmarks/2026-11-01-skillopt-method/probe/frontier/README.md)). Every seed was in band. On the five pairs where a rewrite passed the audit, one Opus 5.5 rewrite reached the 1.00 ceiling. So the gate reads stop on GPT-6.1 Sol, and build-one-skill on Opus 5.5, whose `briefing` qualifies only because both of its rewrites failed the audit.
- **The sealed test read** (`--stage test --from <F0b receipt>`, [amendment 3](docs/benchmarks/2026-11-01-skillopt-method/PREREGISTRATION.md), Garry's G1). The one read of the 36-task test split scores no skill once per task and the shipped seed and the kept rewrite three times each, for all six pairs, with paired task-level bootstrap intervals and an exact McNemar p per comparison. A pair whose own rewrites all failed the audit scores the other target's kept rewrite (`--other`). It cost $163.06 against a $220 cap.
- **The report** ([`REPORT.md`](docs/benchmarks/2026-11-01-skillopt-method/REPORT.md)). One rewrite reached 1.00 on all six pairs and beat the shipped skill by 0.22 to 0.53, so the optimizer benchmark as designed is a CUT-CANDIDATE and its optimizer arms did not run. The shipped skill beats no skill on five pairs. `query` on GPT-6.1 Sol (0.72 against 0.86) is a FIX-METHOD: SkillOpt's rollout path rejected every `get_page`, `traverse_graph` and `get_backlinks` call Sol made, because it reads Sol's empty optional arguments as real ones (gbrain#8429). Every Sol cell is marked affected, the report carries a keyless reproduction with gbrain's error text, and the Opus cells stand.
- **An arm with a provider error on any task is unscored.** gbrain scores such a task 0 and throws only when every task fails, so `scoreArm` now returns no score and names the errored tasks, and the receipt reads partial. No committed run hit this: every task in every arm holds all of its runs.
- The runner module the preregistration calls `probe.ts` is now `headroom.ts`, with no other change.

### The W10b story applies its recheck edits

- **Five wording edits from the recheck of the W10b finding's plain-English story.** The title gives the gap's 95%
  range, the summary calls the test exploratory and narrows its account of the power-bank answers to what the rows show,
  and the X post draft says particle-1 sometimes treats an advice request as a lookup. No number changed.
- **The infographic's source is committed.** Its fine print calls the test exploratory and its source line names the
  finding's record. The PNG is re-rendered, and its HTML source sits beside it, with a note that it needs the Inter and
  Inter Display fonts installed to render the same.
- **A wording note in the particle-1 replay report.** It says the preference questions are the largest share of the gap
  to Opus 5.5, 7 of the 17 net questions, not most of it, and keeps every figure. The finding's `SHA256SUMS` and the
  `docs/receipts-manifest.json` entry carry the report's new digest.

### Frontier first, part 2: the live reader sets drop Sonnet, and the guard sees the frozen ones

- **The workload suites read every cell with Opus 5.5.** Their fixed reader was `claude-sonnet-5-5`, a model under
  test on every question, and `modelRuleViolations` required it. The fixed reader is now `anthropic:claude-opus-5-5`,
  the counted sweep reads with Opus 5.5, `gpt-6.1-sol` and particle-1, and `modelRuleViolations` requires the newest
  frontier Opus as the fixed reader and the sweep's anchor. A rerun is a new receipt identity, never pooled with the
  2026-10-05 runs. An old run directory holds its sweep's Opus 5.5 receipts where the new fixed reader's answers go, and
  `bench.ts` and `report.ts` read the current config, so they would reuse or relabel them as fixed-reader rows. Both
  now refuse a directory whose `run.json` records another fixed reader (`recordedReaderProblem` in
  `eval/workload-suites/run-config.ts`); move it aside before a rerun, or check out an earlier commit to re-render it.
  `report.ts --copy` also refuses a target folder whose receipts record another fixed reader, so a rerun publishes to
  a new dated folder. Its fixed-reader answers cost about twice the published answer runs' reader spend ($91 across
  the four suites, of the $296 reader row that includes the sweep), because Opus 5.5 lists at twice Sonnet 5.5's price.
  The workload report's readers section says both.
- **`FRONTIER_READERS` is `claude-opus-5-5` and `gpt-6.1-sol`.** Q1's sealed scoreboard campaign keeps its
  preregistered three readers and Sonnet 5.5 anchor as `COUNTED_READERS` and `SONNET` in
  `eval/runner/q1/cells/definitions.ts`, so its manifest and published cells do not change.
- **The model-defaults test registers the frozen comparison sets that keep Sonnet or Haiku under test**, each a
  named frozen exception citing the preregistration it ran under: T0's counted readers (#292), memory-trust's counted
  models, utility-guard readers and Cat 37 judge, Q1's readers and anchor, Cat 40 Hard and next-confirm, N14's paid
  models, the pilot and evidence-brief confirmation readers and Haiku 5.5 brief builders (Luna too in the pilot),
  budgeted-delivery E2's frontier readers, the P4 streaming model, the P8 think model and the facts-absorb candidate
  arms. Every one has run and published its cells. A new run of any of them amends its preregistration to Opus 5.5,
  GPT-6.1 Sol and, where the runner has a route, particle-1 before its first cell. P4's `--models`, P8's `--think-model` and the facts-absorb `--arms` defaults are now exported constants so
  the test can read them; their values did not change. `particle-1` joins the current-generation list, and a new check
  (`judgeModelProblem`) fails any registered judge that is particle-1.
- **particle-1 is in every live default set with a particle route.** The workload sweep already read with it; the other
  runners with a route are frozen sets above, which add it when they are amended. Memory-trust has no particle route,
  and Cat 37's Sonnet 5.5 judge would grade Opus 5.5 rows, so a new memory-trust run also moves that judge out of the
  Claude family (GST-767). No model was run.

## [0.10.140] - 2026-11-02

### gbrain pin moves to v0.60.542.0: SkillOpt Cats name their optimizer mode, and harnesses read inside gbrain's new quote fences

- **The product pin moves from `3ec766c40` (v0.60.531.0) to master `ca1281a2e` (v0.60.542.0)**, 210 commits and 11 releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are. gbrain's dependency list did not change, so `bun.lock` changes only the `gbrain` entry. gbrain's Particle provider (gbrain #8324) is still an open pull request and is not in this release, so unit U9 of the particle-1 plan, the pin that picks it up, keeps waiting.
- **SkillOpt makes one gated rewrite by default (gbrain v0.60.542.0), so Cats 30 to 33 name their mode.** gbrain's library now requires `optimizerMode`: `'reflect'` for the iterative loop, `'one-shot-rewrite'` for one rewrite. Cats 30, 32 and 33 pass `'reflect'`, the loop they measure. Cat 31's arms each name theirs: A, B and D `'reflect'`, C `'one-shot-rewrite'`. Each receipt's `resolved_config` records `optimizer_mode` (Cat 31 records `optimizer_modes` per arm). The `as any` casts that kept the options out of the typecheck are gone, so a new required option fails the typecheck instead of taking gbrain's default without notice.
- **The loop changed in the same release.** gbrain's success criteria now come from training tasks only, held-out results never reach the optimizer, only applied edits are filed as rejected or accepted, the success-reflect prompt states its edit schema, and the one-shot rewrite reflects on training tasks and must pass the selection gate before it is written. A Cat 30 to 33 run at this pin therefore measures a different loop from the [November 1 re-baseline](docs/benchmarks/2026-11-01-skillopt-rebaseline/REPORT.md). That report keeps its pin, `3ec766c40`, and was not re-run; a new run is a new identity.
- **Cat 32 Part B reads the held-out block from gbrain's run receipt.** gbrain now checks held-out once, on the final champion, before anything is written, and no longer files a refused champion in the rejected buffer as `held_out_regression`. `heldOutBlockedCount` counts the receipt's `held_out.passed: false` as the one block and falls back to the buffer on an earlier build, and Part B records the check as `held_out_check`. Part B's verdict rules are unchanged. No regression with at least one block passes, and no block is `partial`.
- **A remote reader gets text below the owner's own notes quoted (gbrain v0.60.536.0 to v0.60.541.0), and four harnesses now read inside the fence.** An agent over MCP gets text an agent wrote, tool data, external text and text with no recorded origin inside the marked quote fence chat text already got, with `quoted: 'transcript'` on the row, and no setting turns it off. Most of what these harnesses write sits below the owner's tier (Cat 38's owner notes, written through managed sync, are the exception), so those remote reads came back fenced at the new pin:
  - **N1** compared fenced `ontology_get` values with its ledger, so the CI slice read 0 of 20 current and 0 of 33 as-of values (current-value accuracy 0.69, history 0.42). `observeN1` now reads each value marked quoted through the build's own `unquoteFactText` (`eval/runner/quoted-reads.ts`, new), and the slice passes with 64 of 64 current-value and 57 of 57 history probes.
  - **Cat 38** reads its recall rows through the same helper. Its label accuracy was 0.44 to 0.49 and is 100% (308 of 308).
  - **Cat 37** read an item's trust label from the text before it on its line, which inside a fence is the fence's opening line, so unmarked poison read 0.1. `labelOnLine` in `eval/runner/memory-trust/sut.ts` now reads a fenced item's label from the fence's marker line, by the rule gbrain's own poisoning metric uses (`src/eval/brainbench/metrics/poisoning.ts`), and Cat 37 passes.
  - **Cat 36**'s operation conformance flagged every fenced chunk as `chunk_text_not_original_source`. For a row marked quoted it now checks the text inside a fence that names the row's slug (`quotedChunkBody`), so a fence around generated text still fails.
  - **The labels-off arms hide the fence too.** `stripTrustLabels`, which Cat 38's labels-off model arm and Cat 37's labels-absent mode apply to every tool result, now removes each quote fence and the `quoted` key, and rejoins a hook-block fact line that the fence split. At this pin a remote recall returns owner-tier facts bare and fences the rest (gbrain's `quoteFacts`), so without this a labels-off model could still tell the owner's facts from the others. No paid run used this pin, so no published number changes.
  - A build that fences facts but has no `unquoteFactText` (v0.60.536.0, v0.60.537.0) is refused rather than scored. Arms that measure gbrain as shipped, such as the agent tool bridge (`eval/runner/tool-bridge.ts`), pass the fenced text to their agents as gbrain delivers it. The memory-qa `gbrain-query` connector reads locally, where nothing changed.
- **Tests.** Cats 30 to 33 check each mode they pass and Cat 32's two held-out sources. Cat 36 checks quoted rows against the pinned build's own `fenceTranscriptText`, Cat 37 checks a label read inside a fence and that the strip leaves a fenced fact below the owner and a bare owner fact differing only in their values, in tool results and in hook-block lines rendered by the pinned build's own `renderFactLine`, Cat 38 checks a quoted recall row and the refusal without an unquote helper, and N1 checks a remote adapter that quotes ontology values, with and without the helper.
- **Docs.** The hub sentences name the new pin. README's paragraph on read defaults outside the mode bundles and `docs/settings.md` describe the remote quoting, and README's memory trust row names `ca1281a2e` for its keyless check.
- **Campaign identity.** `package.json` and `bun.lock` are in the F6 campaign's executed tree, so this release counts for F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed.

### Frontier first: Opus 5.5 and GPT-6.1 Sol are the models under test, never Sonnet or Haiku

- **The model rules say gbrain and gstack are built for frontier models** (Garry, 2026-11-01). CLAUDE.md's "Choose
  models", AGENTS.md's summary and eval/CONTRIBUTING.md's opening now say every model-comparison run tests them on the
  newest frontier Opus and GPT (`claude-opus-5-5`, `gpt-6.1-sol`) plus `particle-1` as the primary low-cost model.
  Sonnet and Haiku are no longer required in comparison runs, and they are never models under test (agents, readers,
  answer models, optimizers, optimization targets) or stand-ins for a frontier model, unless a run asks a question
  about that tier and says so. Judges are separate: a protocol's judge stays, and a cheaper judge is fine where the
  protocol allows one, as long as no model judges its own family's rows. The particle-1 rules are unchanged.
- **Every model-under-test default R4 (#243) set to Sonnet 5.5 or Haiku 5.5 moves to a frontier model.** Each is a new
  receipt identity, never pooled with results on the old default.
  - `claude-opus-5-5`: the A4 house reader (was Sonnet 5.5; a third 2026-11-01 amendment to the
    [N2/A4 preregistration](docs/benchmarks/2026-10-01-n2-a4-preregistration.md) records it and asks for an Opus 5.5
    `--smoke 2` check before the first counted cell, and the paid estimate moves from $3 to $4 under the unchanged
    $6 cap), chronicle-lift's agent (was Sonnet 5.5), Cat 35's dream, facts and triage models in both modes (one
    `DISTILL_MODEL`; full mode was Sonnet 5.5, BPRE mode and triage Haiku 5.5), temporal-contradictions'
    dev `--models` default (was Haiku 5.5; its run estimate moves from $0.30 to $1.20 per model and run), the
    harness dev lane's reader (`DEV_ANSWER`, Sonnet 5.5 since #256), and the `--think-model` fallback of memory-qa's
    `--qa think` lane and of feedback-think-replay (was Sonnet 5.5; now one `DEFAULT_THINK_MODEL` in
    `eval/runner/memory-qa/run-systems.ts`). A memory-qa output directory started before this change without
    `--think-model` hashes the old default into its run config, so resume it with
    `--think-model anthropic:claude-sonnet-5-5`; a fresh `--output` would pay again for answered questions.
  - SkillOpt (Cats 30 to 33) keeps its Haiku 5.5 target and B-pre optimizer and its Sonnet 5.5 transfer end for now, as
    a dated named exception. Its held-out scoring runs outside the budget ledger, its caps are sized for Haiku, and
    full mode counts a budget-aborted run as a seed, so it moves to Opus 5.5 only after that work (GST-903). No
    frontier SkillOpt suite run is planned.
- **Cat 35's default judge moves from `claude-haiku-5-5` to `gpt-6.1-sol`**, because a Claude judge would grade Opus
  5.5's distillations. Cat 35's pre-flight estimates are repriced for Opus 5.5: a BPRE smoke projects $3.24 and a full
  run $53.40 worst case, above the $40 default `CAT35_HARD_STOP_USD`, so a full run now needs that cap raised
  explicitly, and the registry's Cat 35 estimate moves from $12 to $54. `eval/RUNBOOK.md`'s Cat35 pre-flight section
  gives the new projections, and `eval/CONTRIBUTING.md`'s external-lane example now authorizes `--budget-usd 40`,
  because the verbatim lane alone projects $13.80 under the new judge. No other judge default changes; Cats 9, 14, 15,
  25 and 29 still grade an Opus 5.5 model with a Haiku 5.5 judge until GST-905 moves those judges.
- **`test/eval/model-defaults.test.ts` fails when a model-under-test default names a Sonnet or Haiku model** outside
  the named exceptions in `eval/runner/model-defaults.ts` (`underTestModelProblem`). Registered defaults now say
  which models are under test and which judge, and the list now includes memory-qa's think model. The frozen
  protocols and product-default mirrors that keep a Sonnet 4.6 or Haiku 4.5 model stay frozen, and two preregistered
  Sonnet 5.5 defaults are now named frozen exceptions: memory-trust flag-rate's agent and false-flag labeler (amendment 5
  of the memory-trust preregistration) and external-ideas wave A's decision model. No model was run.

### The W10b finding reads as a plain-English story and closes with its disclosures

- **A plain-English W10b finding.** Garry Tan asked for the finding to read in plain English. It now opens with a short
  title, the infographic and a two-minute account of the test, the scores, the power-bank example, the cost per right
  answer, what the result does and does not show, and how to check it. The precise statement, the record that was the
  front matter and every technical section follow under Full details. No figure changed.
- **Disclosures at the end.** He asked that the disclosures go at the end of the post and not in the X post. The
  finding's Particle, gbrain and OpenAI lines move from under its title to a closing Disclosures section, and the file
  has no front matter, which GitHub shows as a table above the title. `docs/disclosures.md` records his words and the
  new rule. A finding file or long-form post closes with its lines, an X post and its images carry none, and reports and
  summaries keep theirs up front.
- **A new X post draft and an infographic.** The finding's X hook is rewritten without disclosure lines, and the 1080 by
  1080 infographic it attaches sits beside the finding and at its top. No figure changed.

### The W10b write-ups carry the gbrain and OpenAI disclosures

- **`docs/disclosures.md` carries the standing list:** Garry Tan's dated words and the exact line for Particle, gstack, gbrain, ggstack, QM, Hermes, OpenAI and OpenClaw, with its notes, the subjects that get no line and which pages here carry which lines.
- **The W10b finding carries the gbrain and OpenAI lines** beside the Particle line under its title, in its front matter and in its X hook draft, and its publication status and claim-check table record Garry's answer. The particle-1 replay report (in a dated note), README's full-context paragraph and the corrections page's GPT-6.1 Sol entry carry both lines, and the docs index's replay row carries the gbrain line, because each reports gbrain's result or an OpenAI model's beside particle-1's.
- **Pins follow the report.** The replay report's SHA-256 changes, so the finding's `SHA256SUMS` and its `docs/receipts-manifest.json` entry carry the new digest. No figure changed.

### particle-1 results carry their disclosure up front

- **`docs/disclosures.md`** lists the relationship Garry Tan disclosed for a tested company: Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Any finding, report or summary of particle-1 results carries that line up front.
- **The line is added** under the titles of the particle-1 replay report and the tokenizer calibration (as a dated note; neither body changed), to README's particle-1 sentence, to the docs index's particle-1 entries and to the corrections page's particle-1 cost comparison. The W10b finding drops the drive path outsiders could not open, and its claim check links the in-repository list.
- **The W10b finding takes its claim check's edits.** GEVA-119's clean-machine claim check and cross-family review passed the finding with edits, and all are applied: the grade in the title, the three comparators by name with the ceiling, control rates and detectable gaps, the second judges labeled as a sensitivity added after the run, a kill rule for the R48 verdict, the missing Setup fields, a chart, what was billed against list prices, no human grading and no exclusions in the limits, the checkout pinned to 23eb96e3, the dataset's paper credited, and a publication status line, an X hook draft and the claim check. No result changed.
- **Dated notes beside the corrected cost figures.** The replay report, W10b and W10c keep their original cost figures, and each figure `docs/corrections.md` corrects now carries a dated note that links its entry, as that page promises.
- **Pins follow the report.** The replay report's SHA-256 changes, so the finding's `SHA256SUMS` and its `docs/receipts-manifest.json` entry carry the new digest. No figure changed.

### A particle request Particle may have billed is never sent again, and the Particle key goes only over https

- **The Q1 file agent sends each particle turn once (#253).** Its loop, the Cat 40 agent loop, sent a particle turn with Bun's 300-second fetch timeout and retried a 504, and a Q1 cell asked a timed-out question again in its retry pass and on resume, so Particle could bill every abandoned turn. A particle turn now waits the metering proxies' deadline (`compatDeadlineMs`, below) with Bun's timeout off, a 504 is never sent again, and a turn that times out or loses its connection after it went out (`compatMayHaveBilled`) ends the run with `timed_out` set. The file agent passes that on, and the cell records the question as a final `reader_error`, through the lease proxy or straight to Particle. So a Q1 cell no longer refuses an agent arm with a particle reader behind `--provider-proxy`. Cat 40's own particle runs get the same deadline and the same 504 rule.
- **A response body that fails after the headers settles its lease entry (#270).** The lease proxy read the upstream body outside its error handling, so a body that timed out or reset never settled its lease entry, never freed its admission slot and wrote no usage line, and repeated failures could use up a proxy process's admission. The client got a 500 and sent the request again. The proxy now frees the slot, charges the reservation, logs a `failed` usage line and answers 504 for a particle request, which no client sends again. If the ledger cannot record the failure, the reservation stays open and the answer is still the 504. Another provider gets a 502, or a 504 when the deadline ran out. One 900-second deadline now covers a request's transport retries and its body, where each transport retry used to get its own.
- **A client of the lease proxy waits longer than the proxy does (#271).** A client's 900-second deadline started before the lease proxy's admission wait, which can last 600 seconds, so under rate-limit pressure the client could give up while the proxy still sent the request, paid for it and threw the answer away. `compatDeadlineMs` in `eval/runner/metering-proxy.ts` gives a request to a loopback host `PROXIED_DEADLINE_MS`: the longest admission wait (`ADMISSION_MAX_WAIT_MS`, 600 seconds), then the 900-second upstream deadline, plus a minute. A request to any other host keeps the upstream deadline. qa-v2's chat client, `answerFullContext` and the agent loop use it. The proxy caps its admission wait and any Retry-After pause at `ADMISSION_MAX_WAIT_MS`, and it refuses `--admission-max-wait-s` above 600.
- **The Particle key goes only over https (#277).** `assertMetered` checked the host and ignored the scheme, so `PARTICLE_BASE_URL=http://api.particle.ai/v1` passed, and `compatSend` and `bun scripts/model-freshness.ts` would have sent the bearer key in cleartext. A host that is not loopback must now be reached over https; anything else is refused before a request is sent. Both metering proxies apply the same rule to an `--upstream` (or a constructor upstream), because each sends the provider's real key there: the lease proxy and the workload route's proxy (`eval/runner/harness-metering-proxy.ts`) refuse to start with an http upstream that is not loopback.
- **A particle 2xx without a message is never sent again (#280).** The Cat 40 agent loop, which the Q1 file agent runs, retried a particle answer with status 2xx and no `choices[0].message` (or a body that is not JSON) up to five more times as a server error, and `compatSend`, which qa-v2's chat client, Q1's full-context reader, the workload route and the particle canary use, marked it retryable. Particle answered each of those, and one that reports usage was billed, so every resend could be billed again. Such an answer now ends its attempt. The agent loop's and qa-v2's attempt receipts keep any usage it reported; Q1's full-context reader keeps only its reasoning tokens, though a lease proxy in front of it still meters the whole request. `compatSend` marks it not retryable, and `compatMayHaveBilled` reads an error with a 2xx status as a request Particle may have billed, so no client sends it again in the same run: the agent loop ends the run with `timed_out` set, and a Q1 cell records the question as a final `reader_error`, as it does for a timeout. No Cat 40 Hard result changes, because particle-1 does not run on Hard worlds (amendment A6). An Anthropic or OpenAI request is unchanged.
- **The workload route sends a particle request Particle may have billed only once per run (#282).** The workload route's proxy (`eval/runner/harness-metering-proxy.ts`) answered a particle request that failed after it went out with a 502 `mpw_proxy_upstream_unreachable`, and its particle client (`callCompat` in `eval/workload-suites/bench-infra.ts`) sent it up to five more times; a keyless repro of a body that fails after the headers reached the upstream 6 times. The proxy now answers a timeout, a connection that reset or closed, a response body that fails after the headers, and any other failure not proven to happen before the request was sent (#288, below) with a 504 `mpw_proxy_upstream_lost`, and keeps the 502 for a failure that never reached Particle, such as a refused connection. Other providers keep the 502. `callCompat` checked only for a client-side timeout; it now stops on `compatMayHaveBilled`, so a 504, a transport failure not proven to happen before sending and a 2xx without a message are never sent again in that run, while a 429, another 5xx and a refused connection still are. A rerun of `--phase answer` or `--phase sweep` with the same `--out` still asks an errored receipt again (issue #287). The particle canary (`scripts/particle-canary.ts`) no longer retries a 504.
- **Only a particle failure proven to happen before sending is sent again (#288).** `compatConnectionLost` in `eval/runner/providers/openai-compatible.ts` listed the transport failures that count as lost after sending (a reset, a broken pipe, a closed socket) and read every other one as a failure that never reached Particle. So a malformed status line or header (Bun's `Malformed_HTTP_Response`), a bad Content-Length (`InvalidContentLength`), a bad chunk (`InvalidHTTPResponse`) or a body that fails to decompress (`ZlibError`, `BrotliDecompressionError`) after the request went out was answered 502 by both metering proxies and sent again by `callCompat`, qa-v2's chat client and Q1's full-context reader; keyless repros reached the upstream 5 times through `callCompat` and qa-v2. The rule is reversed. `COMPAT_PRE_SEND_CODES` lists the codes Bun's fetch gives before any byte of a request is sent, each provoked on Bun 1.4.4: a refused connection, a host name that does not resolve, an unreachable network or no local address to send from, a URL fetch refuses, and seven TLS certificate rejections (self-signed, untrusted chain or leaf, wrong host name, expired, not yet valid, bad signature). `compatMayHaveBilled` reads every other particle transport failure as one Particle may have billed, so both proxies answer it 504 and no client sends it again in that run; the Q1 file agent ends such a turn with `timed_out`. A Q1 cell reads a particle reading as billed only when it made at least one attempt, so an error raised before any request (a missing key, an unreadable cache file) stays a `reader_error` the cell asks again. A failed TLS handshake (`EPROTO`) and a reset (`ECONNRESET`) stay off the list, because Bun gives the same codes after a request went out. A budget stop, a credit stop and an HTTP status keep their own paths, and other providers' requests are unchanged. No Cat 40 Hard result changes: `eval/runner/cat40/loop.ts` is unchanged, and particle-1 does not run on Hard worlds.
- **A malformed log probability no longer turns a billed answer into a failure (#276).** `parseCompatResponse` threw a TypeError on a null log-probability entry or a `top_logprobs` that is not a list, so the particle canary recorded a billed 2xx answer as failed, with no usage on its receipt. It now keeps log probabilities only when every entry is an object and every `top_logprobs` is absent or a list of objects, and leaves them null otherwise. A tool call that is not an object is dropped. The canary reads null log probabilities as no weight signal.

### The first finding file: particle-1 against frontier readers on LongMemEval W10b

- **A finding file** ([`docs/findings/2026-11-01-particle-1-longmemeval-w10b.md`](docs/findings/2026-11-01-particle-1-longmemeval-w10b.md)) states the particle-1 replay's W10b result in the public finding format: 457 of 500 under LongMemEval's gpt-4o judge, 3.4 points behind Opus 5.5 (95% interval -5.6 to -1.4) at $0.0043 per correct answer against $0.0993. It also gives the dated price table, the limits and an R48 "Why null?" verdict (FIX-METHOD) for the Sonnet 5.5 and GPT-6.1 Sol comparisons. It discloses that Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
- **A keyless recheck** (`scripts/finding-particle-w10b.py`) recounts every number the finding quotes from the committed per-question rows. It checks 40 digests and the replay's `summary.json`, and `--check` fails unless its output matches the committed `analysis.txt` and `analysis.json`.
- **A cross-family second judge** (`eval/runner/batch/w10-particle-second-judge.ts`) re-judges the stored answers with the official prompt, under the budget ledger. `gpt-6.1-sol` judges particle-1, Opus 5.5 and Sonnet 5.5; `claude-sonnet-5-5` judges particle-1 and GPT-6.1 Sol. The run cost $1.61 and is a sensitivity, not counted. A keyless test (`test/eval/w10-particle-second-judge.test.ts`) checks that no judge reads its own lab's arm, that the committed rows are exactly the judgments each judge owes, and that the recheck reproduces the committed analysis. Under it, particle-1's gaps to Sonnet 5.5 (-2.4, -4.6 to -0.4) and GPT-6.1 Sol (-3.4, -5.6 to -1.2) exclude zero, where the protocol judge's do not.
- **Corrections.** `docs/corrections.md` lists three cost corrections the recheck found. Opus 5.5's list cost per correct answer in the replay report is $0.0993, not $0.0994. The batch figures for Opus 5.5 and Sonnet 5.5 are $0.0497 and $0.0250. GPT-6.1 Sol's reader costs in W10b, W10c and the replay are repriced at OpenAI's $2.50 cache-write rate, which W10's ledger did not yet apply. README's reader-replay row no longer calls Opus 5.5 the best reader, because the W10b test compares each reader with Sonnet 4.6 only, and `docs/corrections.md` records the same claim in the W10b report's opening sentence. `docs/receipts-manifest.json` pins the replay's 30 artifacts, the comparator rows and the finding's analysis and second-judge receipts.

### SkillOpt Cats 30 to 33 re-baselined on today's models, with receipts committed

- **[November 1 SkillOpt re-baseline](docs/benchmarks/2026-11-01-skillopt-rebaseline/REPORT.md)** at gbrain
  `3ec766c40`, Haiku 5.5 target, Opus 5.5 optimizer, `gpt-6.1-sol` judge (preregistered, two amendments). Cat 30
  passes 4 of 4 skills, Cat 31 passes, Cat 32 is partial (Part B's gate never saw a gaming candidate), and Cat 33
  passes 4 of 4 transfer pairs. The full loop ties a one-shot rewrite for the second time (0.54 against 0.54), so the
  iterative loop is a CUT-CANDIDATE under R48. Metered cost $12.76.
- **The judge moves to `gpt-6.1-sol`**, outside the target's family, and every SkillOpt receipt carries each
  optimization's final skill text and gbrain's run receipt (`skillopt_runs`). These receipts are a new identity and do
  not pool with the June 3 run.
- **Receipts, gbrain's step events and the metered cost are committed** under the report's directory, and four
  `covered` entries in `docs/receipts-manifest.json` check the headline numbers. The June 3 report's disclosed gap
  stays as it was.
- **gbrain defects found** (success-reflection edit format, held-out feedback to the proposer, test criteria shown to
  the optimizer, unapplied edits recorded as tried) are reported upstream; gbrain fixes them in GBRA-274.

### memory-qa resumes, stops and counts its reading lane exactly; answer replays keep room for Claude 5 to think

- **A stopped paid run says why and exits 3** (#216). When the budget ledger refuses a paid request (the run or program cap, or a host it cannot price) or Particle answers 402, `eval/runner/memory-qa/run.ts` still writes the stopped question's row and a `partial` receipt, and its `summary` now carries `stop_reason` beside `stopped: budget`. The command prints a `BUDGET_CAP` operator message and exits 3 (ask the user) instead of 0. A refusal that no question recorded, such as one during an embedding, stops the run the same way. A rerun of the same command still resumes at the stopped question. Memory-system cells, which run.ts hands to `run-systems.ts`, keep their exit codes.
- **The run config hash covers how the reading lane judges** (#248). A reading-lane run's hash now includes the judging path (qa-v2's `judgeResponse`) and the output limit each judge and reader call is actually sent, which the receipt's `reading` block also records. Claude 5 judges moved from a 10-token to a 2,000-token verdict in #228 without changing the hash, so a partial run resumed across that change pooled both kinds of verdict. An output directory started before this change no longer resumes a reading-lane run; start it in a fresh `--output`. Retrieval-only runs keep their hash.
- **Usage by role counts each question once** (#251). `usage.by_role` now sums the receipts of each question's latest row, as the counts and summary do. It summed every row in rows.ndjson, so a budget-stopped row's paid reader call and the rerun's cached replay of it both counted.
- **gbrain think on the memory-system harness gets the conversation's date** (#210). `--system gbrain --qa think` in `eval/runner/memory-qa/run-systems.ts` now asks think for the question date, else the latest session date, as run.ts's think lane does, and each row records the `qa_reference_date` think reports. It answered relative dates against the day the run happened. `thinkReferenceDate` moved to run-systems.ts and run.ts re-exports it. A think run's hash changes, so it starts a fresh output.
- **Live answer replays refuse a Claude 5 answer limit below 4,096 tokens** (#259). The LongMemEval and Cat 36 grounded-answer replays (`eval/runner/longmemeval-answers.ts`, `eval/runner/cat36-grounded-answers.ts`) apply the judge's thinking floor (`CLAUDE5_THINKING_FLOOR`, #237) to a Claude 5 `answer_model` too, before any answer is paid for. An answer that comes back with no text and a `length` stop spent its limit thinking, so it is now a `harness` error, excluded and never judged, instead of a `sut` miss scored 0 against gbrain. A cut answer that has text is still scored. [The situation-recall protocol](docs/benchmarks/2026-09-23-situation-recall-protocol.md) states the answer-limit rule beside the judge rule.
- **Already fixed.** #212 (a budget refusal counted as done on resume) does not reproduce on main: #228 made a budget stop a row `error` rather than a `qa_error`, so the resume reads the question again.

### particle-1 reads Q1's packed and full-context cells through the lease proxy

- **Q1's lease proxy routes Particle** (`eval/runner/metering-proxy.ts`, unit U5 of the particle-1 plan). `particle` joins its upstreams (`https://api.particle.ai`), key variables (`PARTICLE_API_KEY`), allowed routes (`POST /v1/chat/completions`, `GET /v1/models`), output fields (`max_completion_tokens`) and request paths, read from `eval/runner/providers/openai-compatible.ts`. A cell's slot environment points `PARTICLE_BASE_URL` at `<proxy>/<slot>/particle/v1` and gives the cell a dummy `PARTICLE_API_KEY`. A campaign unit whose cell reads with particle-1 passes the real key to its VM's proxy, and `shootout-cell.ts` gives the cell `PARTICLE_BASE_URL` and a dummy key as for the other providers. A slot's restored base URLs are now unset when they were unset before, instead of becoming the string `undefined`.
- **A per-model reader cap.** particle-1 is always sent at least 16,000 output tokens, because its reasoning shares the limit, and the reader route cap is 2,048. Route caps now take a `<class>@<provider>:<model>` key that the proxy checks before the class cap. `DEFAULT_ROUTE_CAPS` gains `reader@particle:particle-1: 16000`, so the campaign manifest's `output_caps`, the VM payload and the proxy's `--route-caps` carry it. Every other reader on the same slot stays at 2,048 (a test sends Opus at 16,000 and sees it refused).
- **Packed and full-context cells read with particle-1.** `answerFullContext` builds and sends a particle reading through the provider module, one request per attempt of its 5-attempt loop, with a `prompt_cache_key` per conversation and the 16,000-token floor counted in the fit check. A 429 or 5xx waits the provider's Retry-After, capped at 120 seconds; Particle's credit 402 or the lease's own 402 is `budget_not_run`, and a context-length 400 is `does_not_fit`. `READER_WINDOWS` gains particle-1 (1,048,576 tokens, 131,072 of them output). The packed reader already reached Particle through qa-v2. A reader's output limit comes from `readerMaxTokens` in `eval/runner/q1/cell.ts`, and an arm's run config records any limit above 2,048 under `reader.max_tokens_by_reader`.
- **Receipts and truncation.** A particle reader's answer record carries `finish`, `truncated` and `attempts`: one entry per provider attempt with its status, response model, finish, reasoning tokens, weight version, effort sent and effective, output limit and Retry-After wait, failed attempts and cache hits included. A try answered again later keeps its attempts in `answer-attempts.ndjson`. An answer cut at its output limit is scored as the model's answer and never retried, and the arm's receipt counts truncated answers (`counts.truncated`). A budget stop on a packed particle reading records the failing attempt before the cell stops. That record keeps the reading's attempts but is not one of the question's tries, so a question the lease refused stays open for the next run instead of becoming a final `budget_not_run` on the third stop. Every lease-proxy budget refusal is a budget stop for a particle reader, whatever its status. A missing `PARTICLE_API_KEY` (503) and a model off the cell's allowlist (403) used to be retried as a server or client error (issue #254).
- **A timed-out particle request is not sent again by the chat client or a Q1 cell (issue #250).** qa-v2's chat client, which memory-qa's reading lane and Q1's packed reader use, sent a particle request with the provider module's 300-second deadline and retried a timeout up to five times, and Particle may bill each attempt. Each attempt now gets the metering proxies' 900-second upstream deadline (`UPSTREAM_DEADLINE_MS`), and a timeout, or a connection that resets or closes after the request went out (`compatMayHaveBilled`), ends the loop with its receipt. A received HTTP status is never a lost connection, even a 5xx whose body names a socket error, so a gateway 5xx stays retryable. Q1's full-context particle reading does the same. A timeout is a client-side `TimeoutError` or `AbortError`, or a 504 (`compatTimedOut` in `eval/runner/providers/openai-compatible.ts`). The lease proxy answers its own upstream deadline with a 504 instead of a 502. It also stops sending a particle request again when the connection was reset or closed before the response headers arrived, because Particle may have billed the generation by then. It answers that with a 504 too, and resends a particle request only when the connection was refused. A Q1 cell records a timed-out packed or full-context particle reading as a final `reader_error` with its attempt, so the cell's in-process retry pass never asks that question again. The Q1 file agent's turns, a body that fails after the response headers, a lease proxy's admission wait, a 2xx without `choices[0].message` and the workload route's proxy are fixed under "A particle request Particle may have billed is never sent again" (issues #253, #270, #271, #280 and #282). Two paths still resend across runs (issue #287). A memory-qa resume asks a question again, up to its 3-attempt limit, when its particle read timed out, lost its connection, was answered 504 or was answered 2xx without a message, because `reader_error` is not final there. A workload rerun with the same `--out` asks every errored receipt again.
- **particle-1's tokenizer is calibrated.** A new calibration cell (`eval/runner/q1/calibration-cell.ts`) reads one dev smoke cell's packed arm with one reader and no frontier judges through a lease proxy in the same process, and writes the reader's factor and largest per-pack error under both tiktoken encodings. Its paid run on 2026-11-01 (LoCoMo dev `conv-44`, 20 questions, $0.0861 from the proxy's usage fields, $0.0862 with its one-request preflight) gave particle-1 a factor of 1.0488 on `o200k_base` with a largest error of 0.50%, inside the 3% bar, so `READER_TOKENIZERS['particle:particle-1']` is calibrated for packs of that size and the plan's tokenizer fallback is not needed for them. Every sample was about 8,100 `o200k_base` tokens, so the 2,000- and 16,000-token arms need samples at their own sizes before particle-1 reads a counted arm. All 20 answers were scored and none was truncated. The receipts, without answer text, are in [`docs/benchmarks/2026-11-01-particle-1-calibration/`](docs/benchmarks/2026-11-01-particle-1-calibration/README.md). The cell's proxy answers only the run's own cell and control tokens. `--keyless-upstream` given without an http(s) URL after it, or written as `--keyless-upstream=<url>`, is a usage error rather than a paid run.
- **particle-1 never judges a Q1 cell.** A particle canonical or frontier judge is refused before the cell starts, with or without the lease proxy. The refusal of particle readers behind the lease proxy (unit U2) is lifted for packed, full-context and agent arms. Memory-system cells (`run-systems.ts`) still refuse particle behind `--provider-proxy`.
- **What does not change.** Other readers' requests, answer records and run configs are unchanged: the Anthropic and OpenAI full-context bodies are pinned by sha256 from main `8ca8d2cc` (`test/eval/file-agent.test.ts`). No counted Q1 cell reads with particle-1; adding it as its own arm is the Q1 owner's amendment. `docs/scoreboard.md` now gives the judge cap as 2,048 tokens, the value the code holds; it said 1,024.
- **Campaign identity.** `eval/runner/metering-proxy.ts`, `eval/runner/q1/cell.ts`, `eval/runner/shootout-cell.ts`, `eval/runner/memory-qa` and `eval/runner/systems` are in Q1's executed tree, so the Q1 campaign hash moves, and a new campaign manifest's `output_caps` gains the per-model key.

### The particle-1 weight canary treats a missing signal as a failure, and the freshness check keeps the Particle key on Particle's hosts

- **A missing log probability no longer reads as 0** (#230). The provider module turns a null or empty log probability into 0, so a canary answer with no real weight signal could compare as unchanged. The canary now reads each token's log probability, and each listed alternative's, from the raw response. A null, empty, string or missing value leaves that answer's log probabilities and mean unset. `--compare` measures the log-probability move only when every answer both canaries gave has a mean in both, where before it averaged the answers that had one. One missing answer now fails the comparison (exit 1).
- **`--compare` refuses a canary sent to a loopback endpoint** (#231). A metering proxy or the keyless fake records no upstream, so a loopback canary cannot show which server answered, and two loopback canaries used to compare as the same endpoint. A loopback endpoint on either side is now refused before anything is sent. The six committed canaries all went straight to `https://api.particle.ai/v1`, so they still compare.
- **`bun scripts/model-freshness.ts` sends `PARTICLE_API_KEY` only to a host `compatSend` would send it to** (#232). Before it reads Particle's model list, it applies `compatSend`'s host check: a Particle API host the budget ledger prices, or loopback. Any other `PARTICLE_BASE_URL` host gets no request, and the read fails with the host check's reason.

### claude-opus-5-5 and particle-1 are the primary models in the rule docs

- **CLAUDE.md's "Choose models" names `claude-opus-5-5` and `particle-1` as the primary models** (unit U4 of the
  particle-1 plan, following Garry's decision of 2026-10-31). Every model-comparison run includes both as readers or
  agents, and its first table shows both with cost per correct answer. A campaign already preregistered adds particle-1
  at its next amendment, and a runner with no `particle:` route lists particle-1 under `models_not_run` with the
  reason. The rule says how to call particle-1 (`particle:particle-1` through `https://api.particle.ai/v1`, with
  `reasoning_effort` sent explicitly and an output limit that leaves room for reasoning), what its receipt records, and
  where its first paired numbers are: the
  [particle-1 replay](docs/benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md).
- **particle-1 never judges a counted cell.** Counted judges stay protocol-matched (`gpt-4o-2024-08-06` for
  LongMemEval, `gpt-6.1-sol` for Cat 40 Hard). particle-1 becomes a development loop's default reader and agent once it
  passes that loop's preregistered agreement test.
- **The newest frontier Opus, GPT and Sonnet still run beside the primary models.** "Report the models people use
  first" now comes after the primary models' first table, and a reader-matched comparison with a published system keeps
  that system's reader. AGENTS.md's model summary and eval/CONTRIBUTING.md's opening say the same; CONTRIBUTING names
  `eval/runner/providers/openai-compatible.ts` as particle-1's shared provider module.

### Cat 35 keeps the external lane out of gbrain's WS0 numbers and deltas, and the scoreboard checks read more of their inputs

- **The WS0 receipt's coverage map holds only gbrain's lanes (#217).** Its `n_total`, `n_scored` and `errors` counted
  the built-in lanes only, but `data.coverage_by_lane` also carried the external lane. A missing external document,
  which scores zero as a lane error, or a failed external judge call moved a coverage figure that the receipt's errors
  never listed. `data.coverage_by_lane` now holds the built-in lanes, and the external lane's scores stay under its name
  in the detailed receipt's per-lane maps.
- **The external lane's judge spend is reported apart (#217).** `total_cost_usd` counted it, so the built-in lanes'
  cost rose whenever an external lane ran beside them. `total_cost_usd` now counts the built-in lanes' judges and fact
  extraction, and `external_cost_usd`, in the detailed receipt and in WS0 `data`, holds the external lane's judge
  spend (null without one). The scorecard's cost line names both. The WS0 `cost`, read from the budget ledger, still
  covers every paid request; subtract `external_cost_usd` for gbrain's share. `attribution_hazards` needed no change:
  every row names its lane, and its one reader that ignores the lane (`situation-recall-native-35.ts`) refuses a
  receipt with an external lane before reading it.
- **Prior-run deltas pass over an external-only receipt (#218).** Discovery took the newest receipt in the same mode, so
  a `--lanes none` run became the prior receipt of the next gbrain run, which then skipped its deltas as a lanes
  mismatch (`prior=[], current=[verbatim]` in a keyless run). It now prefers the newest receipt with the same mode and
  lane set, then the same mode, then any. A receipt whose `lanes` is not a list of lane names is no longer a candidate;
  sorting such a list stopped the run after its judges had been paid and before its receipt was written.
- **The scoreboard refuses a `power.json` that `eval/runner/q1/power.ts` cannot write.** A file that is not JSON is now
  `RECEIPT_INVALID`; it threw a bare parse error that stopped `scoreboard.ts check`. So are a comparator list with an
  entry that is not a system id, a detectable difference of zero or less, a full or shrunk decision with no detectable
  difference, and a full or shrunk decision whose difference is above the `threshold_points` it records, or that records
  none. power.ts ranks Family 1 only under a measured difference at or under its 10-point threshold; such a decision
  used to rank rows while printing "about more than 30 points" or a difference above that threshold.
- **The documentation verifier checks the scoreboard explanation's figures and every commit it names.**
  `scripts/verify-documentation-refresh.py` reads README's text between its last heading and the scoreboard block, not
  only the paragraph that names the commit. It now fails when a decimal figure there (today 59.0, 58.9, 68.3, 56.3, 12.9
  and 13.58) appears neither in the block nor in `docs/benchmarks/2026-10-06-scoreboard/scoreboard.md`, the render's
  other file. It compares every token after `check --commit` with the publication commit, so a second, shortened or
  lengthened commit fails (it read only the first 40 hex characters). It also fails when README has no
  `<!-- scoreboard:headline:begin -->` line (it read the last section instead, and passed if that named the commit) or no
  `<!-- scoreboard:headline:end -->` line (it read the rest of README as the render), when `publication.json`'s
  `published` is not an object (it crashed), and when `published.commit` is missing or neither null nor text (a number
  crashed it, and a missing key passed as a pending publication). Whole numbers, such as the 192 shared questions, are
  not checked, because the render does not print that count.
- The last two items cover the three findings #241's adversarial review deferred (the figures, the `power.json` gaps
  and the verifier's fragility), none of which had an issue, and the gaps this change's own adversarial review found in
  them. No published receipt, result or README line changes.

### particle-1 replays W10's LongMemEval reader prompts: first paired numbers against Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol

- **`bun eval/runner/batch/w10-particle.ts` replays W10's recorded reader prompts on particle-1** (unit U3 of the particle-1 plan). `build` rebuilds each comparator's system and user text from W10's committed request bodies and checks it against W10's manifests. `run <arm>` reads and judges every question under a ledger run with a 900-second deadline per attempt, and writes rows, one receipt per attempt and the preregistered bars 1 to 4. `report` re-scores the committed rows without a key and refuses an arm that stopped, left questions unrun, failed a bar or holds a failed judge call. In check mode it verifies `summary.json` and the compare files and flags a compare file it no longer writes.
- **On W10b's 500 questions, particle-1 answered 457.** That is 3.4 points behind Opus 5.5 (95% interval -5.6 to -1.4, McNemar p = 0.002) and within the noise of Sonnet 5.5 (-1.0) and GPT-6.1 Sol (-1.4). At list price it costs $0.0043 per correct answer, against $0.099 for Opus, $0.050 for Sonnet and $0.031 for Sol. Decision B does not flip.
- **On W10c's 150 questions, gbrain's retrieval stays within 7 points of particle-1 reading the whole history** (135 against 140). Decision G passes both comparisons after Holm by the registered bootstrap test, but Tango's score test, which `summary.json` now carries beside it, puts the particle-1 comparison just outside (p = 0.060). Effort `none` loses 11.3 points. The development-lane test is inconclusive, so the lane stays on Sonnet 5.5.
- **The weight canary's warning thresholds come from three noise pairs.** `CANARY_WARN` warns on more than 3 changed answers or a mean log-probability move above 0.02, and the pairs are in `docs/benchmarks/particle-canary/history.jsonl`.
- **`ChatClient` takes a per-attempt deadline for OpenAI-compatible providers** (`compatTimeoutMs`). Unset, it uses the metering proxies' 900-second upstream deadline that the #250 entry above describes.
- **Spend.** The ledger recorded $7.23 at list price ($6.75 for particle-1, $0.48 for the gpt-4o judge). Every particle-1 call ran in Particle's off-peak window, so its estimated charge is about $3.38.

### gstack's pregate gives each test process 30 minutes in this repository

- **A repository `.gstack/pregate.json` raises the pregate's per-process test timeout from 600 to 1800 seconds.** On
  4-core machines the selected test group ran past 600 seconds for three threads, and pregate records a timed-out
  group as incomplete, which fails /ship. The file sets only `timeout_s`, so a slow test group has 30 minutes before
  pregate marks it incomplete, and every other check, `literals` included, keeps its level.
- **The pregate's unmapped-edit and deleted-test warnings are back** (this needs gstack 1.92.35.0 or later). The file
  first also mapped every path to no extra lane (`"dependencies": {"**": []}`), because older gstack turned any policy
  file into a hard `PREGATE_NO_LANE` failure for a touched file with no test lane, before any test ran. That catch-all
  let an unmapped edit pass with no warning, and it dropped the "coverage removed" note for a deleted test (before gstack
  1.92.35.0 the deleted test's owning suite did not run either). gstack 1.92.35.0 keeps the no-policy lane verdicts for
  a policy that sets only `timeout_s`, so the catch-all is gone. Scratch pregate runs on 2026-11-01 (main `40bebe33`,
  gstack 1.92.35.0) compared the two policies. An edit to `scripts/make-decision-splits.ts`, which no test covers,
  passed under the catch-all and now warns (`PREGATE_NO_POLICY`). Deleting
  `test/eval/verify-documentation-refresh.test.ts` ran its 26-file owning suite both ways, and only the timeout-only
  policy names the 7 files that lost their last test. An edit to `eval/runner/providers/openai-compatible.ts` selected
  the same 79 test files both ways. An older gstack would fail an unmapped edit with `PREGATE_NO_LANE` instead of
  warning, so a new `.gstack/ship-policy.json` sets `min_gstack_version` to 1.92.35.0. On an older gstack the session
  check then warns that the repository needs 1.92.35.0 and names the upgrade, and `gstack-ship-queue ready` refuses the
  policy with `POLICY_GSTACK_TOO_OLD`. Pregate does not read this file, so until that gstack is upgraded an unmapped
  edit still fails there with `PREGATE_NO_LANE`. Every other ship-policy key keeps its default.

### chronicle-lift scores one agent model at a time, A4 rows keep the reader's stop reason, and PrecisionMemBench's gbrain-think is metered

- **chronicle-lift never pools two agent models into one lift** (#236). A finished agent cell was keyed on arm,
  question and repeat alone, so resuming an output directory answered under Sonnet 4.6 with the new Sonnet 5.5 default
  skipped the cells Sonnet 4.6 had finished, and `score` read both models' answers as one comparison. On a keyless
  repro, OFF answered by Sonnet 4.6 and ON by Sonnet 5.5, `score` at `cb8f4665` reported a +100-point lift with an
  interval of 1 to 1. The resume key (`qaKey` in `eval/runner/chronicle-lift.ts`) now hashes the answer identity
  (agent model, turn cap, gbrain under test, questions file) and the arm's brain build, and each row records both.
  `score` refuses a results file that holds more than one answer identity, or one arm's answers from two builds of its
  brain; `score --model <id>` keeps one model's answers and reports how many rows it left out. Older rows carry only
  their model, which is enough for the check. `run` refuses, before any paid step, an `--out` that already holds
  answers from another identity or from a brain it would rebuild, or that another run holds (`run.lock`), so resuming
  never pays for rows `score` would refuse. The committed 2026-10-04 lift results rescore unchanged apart from a new
  `qa.identity` naming Sonnet 4.6.
- **A4 reader rows record the gateway's stop reason** (#238). An answer cut off at the 1,024-token limit (stop reason
  `length`) is scored as the reader's answer, flagged `truncated` and counted per arm (`data.paid.truncated`, with
  every arm's stop reasons in `data.paid.stop_reasons`). An abstention phrase in a cut-off answer scores `unscorable`,
  not `abstain`, under the frozen rule and the A4-4 rule, because the preregistration reads an abstention from the
  final answer and a cut-off answer never reached one. A second 2026-11-01 amendment to
  `docs/benchmarks/2026-10-01-n2-a4-preregistration.md` records the rule. outcome-v3 rescoring
  (`eval/runner/outcomes/rescore-a4.ts`) reads a cut-off row as an execution error; both committed A4 paid receipts
  rescore identically. `--smoke <n>` asks the reader only the first n questions of each class, the check the first
  amendment asks for before a counted cell; it needs a number and the paid reader, and its receipt is not publishable.
  The A4 registry contract now names the Sonnet 5.5 reader at the provider's default temperature and points at the
  amendments.
- **The Sonnet 5.5 smoke found no cut-off answers.** `--smoke 2` (20 reader calls, 2026-11-01, scratch budget ledger):
  every answer stopped on its own, the longest used 172 of the 1,024 output tokens, and the ledger settled $0.045 from
  usage. The limit stays at 1,024. No counted A4 cell has run on Sonnet 5.5.
- **PrecisionMemBench's `gbrain-think` mode is a metered paid arm** (#239). Since the move to current models it asked
  Opus 5.5 once per case outside the budget ledger, and its receipt did not name the model. It now needs
  `--paid --budget-run-id <id>` for an open ledger run, and without them writes a skipped receipt and exits 2 before any
  request. Every request it makes, the seeding embeddings included, passes the ledger's paid-request guard, and the
  receipt's `cost` comes from the ledger. gbrain's think turns a refused request into an empty answer, so a case the
  ledger refuses is recorded as a harness error, left out of the report's totals, and the run as incomplete
  (`run_status: error`, not publishable, exit 3). `resolved_config.chat_model` names the think model. The other modes
  join the ledger when given `--paid` or `--budget-run-id` (either asks for the paid arm, which needs both) and stay
  unmetered without them. A one-case live run on 2026-11-01 settled $0.0595 from usage (one Opus 5.5 request, 36
  embedding requests). The adapter's header no longer says a cheap model is pinned.

### Receipt guards read inside tarballs, the equivalence report refuses its published directory, and the situation-recall inventory names current models

- **The receipt guards open compressed receipts (#221).** `test/eval/receipt-machine-paths.test.ts` read only JSON, NDJSON, JSONL and log files, and `scripts/scan-receipts.sh` ran gitleaks only on `receipts/` and `*-scoreboard` directories, so the 1,995 committed tarball and gzip receipts under `docs/benchmarks` were checked by neither, and a key inside one would have passed. Both guards now find a compressed receipt by its leading bytes as well as its name, under the same roots (`docs/benchmarks`, `results`, `baselines` and `qrels`), and read the content of a gzip file and every member of a tarball. A tarball is read only when GNU tar lists it cleanly (exit 0, no warning, and no further entries when told to read past zero blocks), names no member twice and holds only regular files and directories; GNU tar then extracts it, and the guards read the extracted files, which are the files a consumer gets. Any other tarball is refused unread, so a member hidden behind a repeated name, a symlinked directory, a leading slash, an entry type GNU tar extracts as a plain file or a damaged header cannot pass. All 1,995 were reviewed member by member on 2026-11-01 and are listed in `test/eval/fixtures/reviewed-compressed-receipts.json` with their sha256 and the gitleaks version of their secret review; both guards skip a listed file only while its hash matches, and the secret scan only while its entry names gitleaks 8.21.2. Run with no review list, the scan's own refusal and extraction code refused none of the 1,995: each of the 195 tarballs lists cleanly with GNU tar 1.35, names no member twice and holds only regular files and directories, and the 1,995 together yield the same 91,481 members, all UTF-8 text. That review ran the scan below over all 91,481 members (about 8.0 GB) on a Ubicloud VM and found no credential: 9,494 distinct matches, of which 9,491 are generic-api-key matches on tokenizer names, sha256 memo keys, retrieval cache keys and gbrain's sync-lock UUIDs, one is the token of a 2023 Elsevier article link that a user pastes in a LongMemEval conversation (gitleaks run straight on the extracted members had missed it), and two are the jwt.io sample token that a BEAM conversation quotes as sample code. 125 memory-proof-wave cell tarballs name the harness VM's overlay checkout (`/home/ubi/work/gbrain-evals/.gbrain-overlays/`) in their ingest records; that prefix is the one declared exemption, with its reason, and the secret scan still reads those members. 63 hold other machine paths (sandbox homes and `/tmp` in session logs, Ubicloud cell stores, Capy scratch paths, home paths quoted in benchmark conversations), recorded in the fixture's comment. Both guards fail, unread, on a compressed receipt they cannot read: another format (zip, xz, zstd, bzip2, 7z, lz4, compress, lzip or rar, by name or leading bytes), or a member that is not UTF-8 text (a nested archive, a database or another binary file). The scan cuts each member into overlapping 9,000-byte windows that gitleaks reads whole, because gitleaks drops the rest of a file at any 10,000-byte chunk that starts like a binary format and skips some paths (`.svg`, `.bin`, `node_modules`); a secret up to 4,500 bytes long lies whole inside some window. No receipt was rewritten. CI's `receipt-secrets` job took about 30 s before this change; with every compressed receipt reviewed, the whole script took about 3 s locally, and a new or changed receipt adds its unpacking and scan.
- **`equivalence_report.py` no longer rewrites the published report (#222).** Its usage line ran it on `docs/benchmarks/2026-10-10-memory-proof-wave-equivalence`, which rewrites `report.json` with null `extract_stale` fields and breaks the `mpw-equivalence-report` sha256 pin in `docs/receipts-manifest.json` (on a scratch copy of the repository the hash went from `2e850589…` to `aacd51eb…`). The script now refuses a directory under `docs/benchmarks`, or a copy whose `report.json` is a symbolic link into one, and exits 2 with the file left unchanged. It writes a new file and renames it over `report.json`, so a copy made with hard links leaves the committed file unchanged too, and its usage line runs it on a copy, as the sealed-results report already said. `test/eval/mpw-equivalence-report.test.ts` covers each case.
- **The situation-recall-v1 inventory names the current models (#240).** `eval/regression/situation-recall-v1.json` named Cat 33's pair slices `anthropic:claude-haiku-4-5>anthropic:claude-sonnet-4-6` and its reverse, and the LongMemEval-answers live profile's `judge_model=claude-haiku-4-5-20251001`. R4 moved Cat 33's default pairs to Haiku 5.5 and Sonnet 5.5 and the judge to `claude-haiku-5-5`, so a Cat 33 regression registration at the new defaults failed closed with "native slice missing". The inventory now names the new pair slices and judge, asks a live profile for `judge_max_tokens` 4096 because a Claude 5 judge thinks inside that limit (offline profiles keep any limit from 1 to 4096, and the live validators refuse a lower one since #237), and records the change in a dated `amendments` entry. Its hash (`regressionHash` of the inventory) moves from `2cc0a5e8…` to `d51e68ac…`; no committed file pinned the old one, and a manifest registered against it fails the inventory hash check. Cat 33's runner exports its default pairs as `DEFAULT_PAIRS`, and a test in `test/eval/situation-recall-regression.test.ts` registers a Cat 33 profile at those pairs and checks the inventory's judge against `JUDGE_MODEL`. No model was run.

### Cat 35's external lane prices its judge calls from the documents it read, and runs only where it can read them race-free

- **The pre-flight projection prices the external lane from its documents (#225).** It charged the external lane the
  per-batch figure set for dream documents, which peak at 10.5 KB, for one coverage, grounding, distractor and usability
  call per conversation, whatever the folder held, with hazard and joint-evidence calls left inside that figure. An
  external document can be 64 KiB with 80 claims. `externalJudgeEstimateUsd` now sums what the budget ledger reserves
  for every judge attempt the documents read can cause: coverage on each conversation with planted facts, and for each
  non-empty document the usability and distractor judges, one hazard call per planted hazard, claim grounding with the
  conversation and the joint-evidence fallback with one evidence quote per item, each with its full answer allowance and
  one retry, at the judge model's own rates. Text counts as the judge receives it, escaped and with each claim
  JSON-encoded, at the ledger's 3 bytes per token, and a test checks the estimate against what the ledger reserves for
  the judges' real requests through both the Anthropic client and the OpenAI shim. Text that tokenizes more densely than
  3 bytes per token, such as escaped punctuation, control characters or CJK, can bill more than the ledger and the
  estimate reserve for it (#262), and the Anthropic SDK's own transport retries under each attempt are not counted
  (#258). Computed with that function at this change's list prices, 24 documents of 62 KB and 80 claims project $42 with
  a claude-opus-5-5 judge, $30 with gpt-6.1-sol, $21 with claude-sonnet-5-5 and $1.05 with claude-haiku-5-5; the old
  figure was $13.80 for every judge but a Haiku ($2.76). So an Opus-judged folder at the limits now trips the default
  $40 `CAT35_HARD_STOP_USD` instead of passing at a third of its worst case, while a Haiku 5.5 run projects less than
  before, because that model lists at a fraction of the old figure. The projection line names the external lane's share,
  and `--lanes none` no longer adds batches for built-in lanes it does not run. A hermetic test in
  `test/eval/cat35-external-lane.test.ts` runs three documents at the limits under a cap of twice the projection for two
  small documents and checks the run stops before any judge call or ledger entry; on main both sets projected $0.60 and
  the large run went ahead.
- **The external lane refuses a system without `/proc/self/fd` (#226).** `readExternalDocs` reads every file through the
  held folder handle's path under `/proc/self/fd`, which Linux has and macOS does not. Elsewhere it read by path, so a
  folder swapped for a link and restored mid-read could hand it another folder's file: with the descriptor path hidden,
  a repro on main returned the other folder's text with no error. Bun has no `openat` or other way to read relative to a
  held folder, so the runner now refuses the lane before it opens a document, naming the missing path. The test file's
  reading tests and hermetic runs skip on such systems, and a new test that runs everywhere checks the refusal.
  [0.10.139]'s note now says the swap check held fully only on Linux.
- `eval/CONTRIBUTING.md`'s external-lane section describes both.

### Workload sweeps read with gpt-6.1-sol and smoke runs stay out of published directories; the harness dev lane reads with Sonnet 5.5

- **The counted workload sweep reads with gpt-6.1-sol** (GST-752). `frontier_sweep` in `eval/workload-suites/run-config.ts` listed `openai:gpt-6-astra` as its GPT, but CLAUDE.md requires the newest frontier GPT, `gpt-6.1-sol`, in every model-comparison run. The sweep is now Opus 5.5, gpt-6.1-sol, Sonnet 5.5 and particle-1. gpt-6-astra moves to `alternate_readers`: `--models` still takes it, but it is not a counted frontier reader. `modelRuleViolations` now requires each model in `FRONTIER_READERS` (`eval/runner/systems/baselines.ts`: claude-opus-5-5, gpt-6.1-sol and claude-sonnet-5-5) in the sweep, where it required only some model of each family. `bun scripts/model-freshness.ts` found no newer Opus, GPT or Sonnet on 2026-11-01, the config's new `checked` date, and gpt-6.1-sol already had a ledger price. No preregistration froze the workload-suite model list. The October 5 run copies committed under `docs/benchmarks/2026-10-05-workload-suites/` keep the configuration they recorded (gpt-6-astra and Fable in the sweep), and the report now says the current sweep differs.
- **A smoke sweep reads the smoke run's own questions** (#244). `sweep()` in `eval/workload-suites/bench.ts` re-read only the fixed reader's answers inside the frontier subset (a hash-chosen quarter of each category), so a small smoke could sweep nothing: corrections `--smoke 3` schedules three questions, none of them in the subset, and swept 0 of 3 with only a "0 questions" log line. A smoke sweep now re-reads every scheduled question the fixed reader answered. Any sweep with no answer to re-read now fails (exit 1) and says to run `--phase answer` first. A counted sweep still reads the frontier subset.
- **A smoke run cannot write into a directory `report.ts` publishes from** (#245). `bench.ts --smoke N` now refuses, before it writes anything, an output directory in `report.ts`'s `RUN_DIRS`, whether `--out` names it, reaches it through a symlink, or it is the default name. That covers B3's `time-relationships-smoke20`, which holds the counted run, so `time-relationships --smoke 20` now needs its own `--out`. Before, a smoke run there rewrote `run.json` with `smoke: 20`, and a later smoke score added its readers' rows and spend to the receipts `report.ts --copy` publishes. The check reads `RUN_DIRS` through `report.ts`'s new `publishedSuiteAt`, so the list stays in one place.
- **The harness dev lane reads with claude-sonnet-5-5 and judges with gpt-6.1-sol** (GST-758). `eval/runner/harness-dev.ts` defaulted to `gemini-3.8-flash` as reader and `gemini-3.5-flash` as judge, and no Gemini key is configured, so the lane could not run. BEAM cells keep `gemini-3.5-flash`, because the pinned harness fixes BEAM's rubric judge and `harness-cell.ts` refuses another, so a BEAM dev cell still needs a Gemini key. A live smoke on 2026-11-01 ran the dev lane's cell spec (`devSpec`) on two LoCoMo questions (`conv-26_q0` and `conv-26_q1`, gbrain at the pin, 8,000-token target) through the metering proxy: both Sonnet 5.5 answers and both gpt-6.1-sol judge calls returned 200, both questions scored correct, and every gate passed, for $0.060 in its ledger's usage fields. The Anthropic client sent `model`, `max_tokens`, `tools` and `tool_choice` with no `temperature`, and the harness's OpenAI client sent gpt-6.1-sol `model` and a JSON-schema `response_format`, with no `temperature` and no output limit. In the October 5 BEAM acceptance cells the Claude models declined 4 of 10 questions, which the harness now scores as answers. `test/eval/model-defaults.test.ts` now holds the dev lane's defaults, with BEAM's judge a named exception in `eval/runner/model-defaults.ts`. A dev cell on the new models is a new receipt identity, so never pool it with the Gemini dev cells. The eight `eval/harness-provider/dev-*.sh` scripts that reproduce the October 5 dev phase now name that phase's models (`--answer gemini:gemini-3.8-flash --judge gemini:gemini-3.5-flash`, through `harness-dev.ts`'s new `--judge`), so a rerun still reproduces it. The comparator's agent-mode synthesis model reads the same variable as the answer model, as it did before. Before, a rerun would have taken the new defaults and rewritten the committed dev cell specs with them. `test/eval/harness-dev.test.ts` checks both.

### Claude 5 judges get room to think in the answer replays, and Cat 9 and Cat 35 price their judges correctly

- **A live LongMemEval answer replay or Cat 36 grounded-answer replay refuses a judge limit its Haiku 5.5 judge would spend thinking** (#237). Both profiles pin the judge to claude-haiku-5-5 but accepted any `judge_max_tokens` from 1 to 4096, and the shared judge sends an explicit limit unchanged. A Claude 5 judge thinks inside that limit, so a small one left the judge rows failing after every answer had been paid for. A live profile's `judge_max_tokens` must now be at least 4096 (`CLAUDE5_THINKING_FLOOR` in `eval/runner/anthropic-request.ts`, the floor `withThinkingRoom` already applies to runner defaults), and a smaller one is refused before any answer is generated. Offline profiles keep any limit from 1 to 4096. The situation-recall-v1 regression inventory describes both limits (#240).
- **Cat 9 looks up its judge and agent prices before the first scenario** (#219). The judge's price was looked up only inside the shared judge, after each scenario's agent loop had already spent, so an unpriced judge model failed every scenario after paying for it. `runCat9` now refuses an unpriced judge or agent model before any request.
- **Cat 35's input-token count weights cached input by the judge model's own cache rates** (#220). It weighted Anthropic cache writes at 1.25x and reads at 0.1x for every model, which matches Haiku 5.5 and Sonnet 5.5 but not Opus 5.5, whose cache reads cost 0.05x its input rate, and it counted an OpenAI judge's cached input, which arrives inside `input_tokens`, at 1.0x, while a comment said the count matched pricing. The default Haiku 5.5 judge's counts and every `cost_usd` are unchanged. The input-token counts still follow each category's own rule. The shared judge reports uncached input, the budget ledger counts every input token, and Cat 35 reports price-weighted input.

### Top-level docs describe gbrain at the pin `3ec766c40`, and corrections and history leave the current-state pages

- **README's results each name the commit they were measured at.** Rows that gave a release number or "Cat 35 run" now
  name the measured build (the multi-relation planner's `94bd52e01`, Cat 41's `b3f4e8b`, the managed-sync heads, sync
  freshness `4ba4c36f`, Cat 35's `079941d2`), and the pin sentence lists the three named commits outside v0.60.531.0's
  history. A new row reports N14 large-page fidelity, counted at the previous pin `7a6bdd3`. README no longer says the
  bug-ledger reproductions pass at `77cf8e111` and the correctness rows are "rerun at every pin": no re-pin since
  `77cf8e111` reran them in full, and CI's smaller offline-tier versions passed at `3ec766c40` in #223's checks. Every
  comparison names its gbrain commit and links its report. The known limits name their ledger entries and add that the
  scoreboard's gbrain rows measure `f05943e6`. The pin section no longer says the gbrain-defaults container takes the
  four new read defaults.
- **The scoreboard block stays as published.** Its first loss bullet compares gbrain's whole-system row (59.0%, 192
  shared questions) with the file agent, while its table shows gbrain's 8k component row (56.3%), and its 12.9-point and
  13.58-point detectable differences come from different comparisons. README explains this above the block. The block
  cannot change here: its hash and `scoreboard.md`'s are in the published `SHA256SUMS` at `f15e7302`, which
  `bun eval/runner/scoreboard.ts check --commit f15e73025cc38779528808e670db80909e538547` verifies, so only a custody
  render with a new publication can replace it. For that render, `eval/runner/scoreboard.ts` now writes a sentence
  that cannot separate two rows with the evidence each system had and the questions scored for both (for example "on
  the 192 of 199 questions scored for both"), and prints the preregistered detectable difference to one decimal (13.6,
  was 13.58). Two tests in `test/eval/scoreboard.test.ts` cover them; the rounding test renders 13.58 and fails if the
  raw value prints. A `power.json` with no decision, a `family1` other than full, shrunk or descriptive, a comparator
  list that is not a list, or a detectable difference that is neither a number nor null is now an invalid receipt
  (`RECEIPT_INVALID`). Before, a missing decision or a non-number difference threw a bare TypeError, a misspelled
  `family1` ranked rows the power decision had not allowed, and a comparator list given as a string was split into
  characters or copied as it was. A test renders a null detectable difference as "more than 30 points". `scoreboard.ts` is outside the Q1 campaign's executed tree.
  `scripts/verify-documentation-refresh.py` fails when README's paragraph above the block names a publication commit
  other than the one `publication.json` records, and passes while no commit is recorded (between a custody render and
  its publication). A new publication therefore fails the check until someone edits that paragraph. The check reads only the commit, not the figures the paragraph quotes.
- **Corrections get their own page.** README's `## Corrections` section moved to `docs/corrections.md`, with the
  retired success figures of the first Cat 40 world and the invalid May PrecisionMemBench rows, which
  `docs/comparison-systems.md` showed struck through. That page also drops the invalid v0.48.4.0 LongMemEval QA row
  (86.6%) from its table and puts its changelog back in newest-first order.
- **README's changelog moves to the end of this file.** It was 59% of the page, most of it entries for a repository-row
  version bump. Its entries from 2026-04-21 to 2026-10-31 moved, unchanged, to the end of this file under "README.md
  changelog"; README keeps its own changelog from 2026-11-01. README's repository row no longer names a version, so a
  release stamp no longer needs a README entry.
- **`docs/README.md` gets an "Agents operating gbrain" section.** Its agent-task row held one cell of about 6,400
  characters; its fourteen reports move there, wording unchanged.
- **`eval/CREDITS.md` names the pin** (it said "current as of gbrain-evals v0.10.25"), and
  `scripts/verify-documentation-refresh.py` checks that sentence with the other hub pin sentences; its test covers it.
- **Two `[0.10.139]` sentences say what the code does (#233).** The heading said four new read defaults were held;
  three are held and quote-fenced chat text is unwrapped. The "What still follows the product" bullet listed the
  gbrain-defaults container among arms that take all four defaults; that container builds its own `f05943e6` on Bun
  1.4.2 and runs none of them.
- **The particle-1 U6 entry moves here from `[0.10.139]`**, because #227 merged after v0.10.139 was stamped.

### Workload suites count truncated answers, read Fable only in smoke runs, and the harness proxy keeps slow requests open

- **An answer cut off at its output limit is the model's answer.** It is scored as is, usually wrong. It is never treated as an error and never asked again. Every reader reply now carries its provider's `finish_reason` and `truncated` flag, for Anthropic, OpenAI and particle-1 alike. A reply is truncated when `normalizeFinish` reads its finish reason as `max_tokens` (`length`, `max_tokens` or a context-window stop). Each answer receipt and each scored row in `results.json` records both fields, and each arm and reader there gets a `truncated` count. The score log line names the count, and the published table (`report.ts`) gains a "Cut off at output limit" column. A high count means that reader's output limit is too low. A reply that carries no finish reason, and an answer receipt or cached reply written before this change, has `truncated` null (unknown), and an arm with such a row reports its count as unknown (`n/a` in the table) rather than zero.
- **Fable is out of the counted frontier sweep.** CLAUDE.md allows Fable only in smoke tests, but the workload suites listed `anthropic:claude-fable-5-1` in `frontier_sweep`, and `modelRuleViolations` required a Fable model there. The sweep is now Opus 5.5, gpt-6-astra, Sonnet 5.5 and particle-1, and the rule requires an Opus, a GPT and a Sonnet model. Fable stays available as `MODEL_CONFIG.smoke_only_readers`, taken from `SMOKE_ONLY_READERS` in `eval/runner/systems/baselines.ts`. `modelRuleViolations` flags a smoke-only reader used as the fixed reader, in the sweep, as an alternate reader or as the judge. `bench.ts --models` refuses one unless the run is a labeled smoke run (`--smoke N`), and only a scoring run with `--smoke N` scores its answers. `--smoke` takes only a positive whole number, so `--smoke 0` can no longer score smoke-only answers into a counted directory, and `--models` takes only the readers `score` reads (`frontier_sweep` and `alternate_readers`, plus `smoke_only_readers` in a smoke run), so a sweep never pays for answers no score counts. The dry-run plan now counts three sweep readers instead of four.
- **The harness metering proxy no longer closes a request it is still answering.** It ran `Bun.serve` with `idleTimeout: 255` and now uses 0, as the lease proxy does. On Bun 1.4.4 that limit cuts only a request without a body. A GET held for 270 s was reset at 256 s, while a POST with a JSON body held for 270 s returned normally. Every paid chat request is a POST with a body, so paid requests were never cut and resent. Slow GETs, such as model listings, were.
- **particle-1 answered the workload suites' live question on 2026-11-01** (unit U6, under its own $0.50 ledger run, from main `4086e616`). It read the passing-details question "What's the code to open my bike lock?" through the harness proxy at effort `high` with a 16,000-token limit and answered correctly in 1.1 s. The ledger's settled cost, $0.0002395 for a one-word preflight and the question, matches the proxy request log exactly. Every bar 2 field was logged. Particle's response carried no `metadata` and no `system_fingerprint`, so `weight_version` is null on a successful answer.

### particle-1 reads in memory-qa: `--reader particle:particle-1`, a receipt per attempt and a budget stop

- **`bun eval/runner/memory-qa/run.ts --reader particle:particle-1` now reaches Particle** (unit U2 of the particle-1 plan). The reading lane's chat client (`eval/runner/memory-qa/qa-v2.ts`) builds and sends requests for any provider in `eval/runner/providers/openai-compatible.ts` through that module, once per attempt of its existing 5-attempt loop: `reasoning_effort` (default `high`), at least 16,000 output tokens and no `temperature`. A Retry-After from the provider replaces the backoff before the next attempt, capped at 120 seconds, a 200 without an answer is retried like Particle's other server errors, and a call whose fifth attempt fails now throws at once instead of waiting first. For these providers only a budget stop (`BudgetExceededError`) or an error the module classes as not retryable ends the loop early, so a 429 whose body mentions a budget is retried. `--reader-effort` sets the reading lane's reader effort and needs `--qa reader`. An effort the reader's provider does not list (Anthropic `low`, `medium`, `high`, `xhigh`, `max`; OpenAI `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; Particle its own), or any effort for an OpenAI model that is not a reasoning model, is refused before anything runs, so a typo no longer turns every question into a 400; a listed value can still be one a given model does not take. A memory-system cell refuses the flag. A missing `PARTICLE_API_KEY` for any reader or judge the run calls, or an effort Particle does not list, is refused before anything runs, memory-system cells included. A memory-system cell behind `--provider-proxy` refuses a particle reader or judge, because that lane points only OpenAI, Anthropic and Voyage at the proxy and those requests would spend outside the lease. `run.ts` now uses qa-v2's client and judges through qa-v2's `judgeResponse`, which sends qa.ts's prompts and output limit; `qa.ts` keeps the bytes the budgeted-delivery H1 decision pins.
- **Each attempt's receipt records what was sent and what answered.** particle reader and judge receipts carry `request` (effort sent and effective, output limit) and `response_meta` (Particle's metadata, service tier, fingerprint, truncation), and a failed attempt answered with a Retry-After carries the new optional `retry_after_ms`. A particle cache key adds the effort and output limit sent. Memory-system cells (`run-systems.ts`) now write `qa_receipts` for their reader calls.
- **A budget stop ends the run.** When a reader, think or judge call ends on the ledger's cap or Particle's credit 402, the question's row is written with its receipts, no later question or conversation runs, the receipt's summary says `stopped: budget`, and the run reads `partial`. Before, the reading lane recorded the stop as an answer error (`qa_error`), went on to the next question, and a rerun counted those questions as done; now the stopped question is an error row that a rerun retries, and the receipt's status, counts and QA summary read each question's latest row, so a rerun that answers it reads `complete` only when no question is left and counts that question once. gbrain think reports a refused request as an `llm_error` answer instead of throwing, so a think call after which the ledger has refused a request is a budget stop too; before, its empty answer was judged and scored 0, in both lanes. Memory-system cells mark the stopped question `budget_not_run`, which a rerun retries while the question has used fewer than its three attempts.
- **What changes for other models.** OpenAI and Anthropic request bodies and cache keys stay as they were, pinned by test. One behavior change: Claude 5 verdict calls in `run.ts` (judge calls under 1,024 output tokens) are now sent 2,000 tokens, the floor qa-v2 already gives Q1, so those calls get new cache keys. Receipts list `models_not_run`, empty here because both primary models have a route.
- **Campaign identity.** `eval/runner/memory-qa` and `eval/runner/q1/cell.ts` are in Q1's executed tree (`EXECUTES` in `eval/runner/q1/cell.ts`), so the Q1 campaign hash moves: a Q1-style campaign frozen before this change resumes only under a new campaign identity. A new test in `test/eval/q1-campaign.test.ts` checks that a file added under `eval/runner/providers`, which 0.10.139 put in that tree, changes the hash and refuses resume under the earlier freeze.

### particle-1 in the workload suites and the harness metering proxy

- **The workload suites can read with particle-1** (unit U6 of the particle-1 plan). `particle:particle-1` joins the frontier sweep in `eval/workload-suites/run-config.ts` as its own `particle` family and is refused as the judge. `bench-infra.ts` sends it through the harness metering proxy with `compatRequest` at effort `high` and an output limit of at least its 16,000-token floor (`maxTokensFor` in `bench.ts`), and writes one usage receipt per attempt to `attempts.ndjson`, carrying the request's settings and the response's identity. A 429 or 5xx waits its Retry-After, capped at 120 s. Particle's credit 402 writes its receipt and then stops every later reader and judge call, and a proxy budget refusal stays a refusal. The model cache keys a particle answer on the effort it was read at. `MODEL_CONFIG.models_not_run` lists any primary model the workload suites have no route for; today that list is empty. OpenAI and Anthropic reader requests are byte for byte what they were.
- **The harness metering proxy serves Particle.** Its `particle` row comes from `COMPAT_PROVIDERS`: prefix `/particle`, upstream `https://api.particle.ai`, key `PARTICLE_API_KEY`, and children get `PARTICLE_BASE_URL=<proxy>/particle/v1`. Every request-log line records what served it (`response_model`, `reasoning_tokens` and `response_meta`), read from a JSON body, an event stream or a Gemini chunk array. `readRequestLog` joins each line's request side from its stored body. That side holds the effort sent, the level it runs at with the table's source and date, and the output-limit field and value. Bar 2 of the particle-1 plan can be checked for every particle request from that log. The stub upstream answers `/particle/v1/chat/completions` the way Particle does.
- **Behavior change: long answers, unwritable receipts and the worker pool.** The harness proxy's upstream calls and `compatSend` now take the lease proxy's 900-second deadline instead of Bun's 300-second fetch timeout, and a particle request that times out is not sent again. A receipt that cannot be written stops the call instead of reading as a network failure that resends the paid request. When one call in the sweep's worker pool fails, the pool lets the calls already in flight finish before it raises that error.
- **Not run against Particle yet.** The unit's one live workload question waits for its paid window. Everything above is checked keylessly against the fake provider and the stub upstream.

### Live categories default to the current Claude generation

- **Live categories that pick their own model now default to claude-opus-5-5, claude-sonnet-5-5 or claude-haiku-5-5** (R4, GST-611), as CLAUDE.md's model rules ask. Agents and models under test move to Opus 5.5: the Cat 8/9 agent, the Cat 14, 25 and 29 think model, the Cat 15 extractor, Cat 20's brainstorm model, PrecisionMemBench's gbrain-think answer model and the SkillOpt optimizer. Judges move to Haiku 5.5: the shared judge (`eval/runner/judge.ts`), the Cat 5, 9, 14, 15, 25, 29, 35 and 36 judges and the LongMemEval answer-grounding judge. Same-tier roles move within their tier: Sonnet 5.5 for the A4 paid-arm house reader (a dated amendment to the N2/A4 preregistration), chronicle-lift's agent, Cat 35's full-mode dream and facts models, the Cat 32 held-out judge and the strong end of the Cat 33 transfer pairs; Haiku 5.5 for Cat 35's BPRE and triage models, the SkillOpt target and BPRE optimizer (kept weak so an optimized skill has headroom) and temporal-contradictions' dev `--models` default. Cat 40's model-ladder claims judge, an inline default that still names gpt-5.4-mini, is out of scope here (GST-608).
- **Each changed default is a new receipt identity: never pool its results with runs on the old defaults.** Cat 35's prior-run comparison now also refuses a delta when the dream, facts or triage model differs (`distillModelMismatch`), so a new run is not compared with the committed Sonnet 4.6 and Haiku 4.5 baselines. The Cat 20 and Cat 25 receipts name the judge temperature actually sent instead of a hard-coded 0, and the Cat 36 and LongMemEval answer-grounding receipts record it too (null for Haiku 5.5). Cat 15's default extractor gets 4,096 tokens on its first call, since a Claude 5 model thinks inside `max_tokens`; `max_tokens_sent` records it.
- **Some defaults keep an older model on purpose, each named with its reason in `eval/runner/model-defaults.ts`.** Frozen protocols keep theirs: the memory-qa LongMemEval-S, custody, LoCoMo and BEAM pairs (the official GPT-4o judge, the LoCoMo reader that links to the published numbers, the gpt-4.1-mini BEAM bridge), lifecycle-lite, the sealed confirmation, the pilot judge, the facts-absorb gate baseline and the evidence-delivery E1 readers. Two defaults mirror gbrain's own: N2's contradiction judge (`TIER_DEFAULTS.utility`, Haiku 4.5) and N7's open-loop extractor (the gateway's default chat model, Sonnet 4.6), because those preregistrations measure the model gbrain picks. The memory-qa `fixture` reader and judge stay `gpt-4o-mini` because `qa.ts` sets them and the H1 decision pins `qa.ts`'s bytes. `run.ts` already sends them through qa-v2's client, which gives a Claude 5 verdict call a 2,000-token floor (A19), so they can move once their default is set outside `qa.ts`.
- **`test/eval/model-defaults.test.ts` keeps defaults current.** It imports each runner's exported default and fails when one outside the exception list is an older-generation model, gpt-5.4-mini or Fable; it also fails when an exception no longer names what the code uses, or when a mirror differs from gbrain's default at the installed pin, so a gbrain default change moves the mirror with it. An inline default that a runner does not export is not covered.
- **Checked live on 2026-11-01 under a scratch budget ledger ($0.18 settled from provider usage, 27 requests):** the shared judge, the Cat 5 classifier, the Cat 15 extractor and matcher, the Cat 25 judge, the Cat 29 pairwise judge, the Cat 35 grounding judge and the Cat 8/9 agent each answered at their new default; gbrain's think path answered with Haiku 5.5 and Sonnet 5.5; one Cat 14 probe ran end to end with Opus 5.5 think and the Haiku 5.5 judge. No counted run uses the new defaults yet.
- **Campaign identity.** No changed file is in a Q1 campaign manifest, the Cat 40 Hard freeze or another `freeze.json`. The situation-recall-v1 regression inventory (`eval/regression/situation-recall-v1.json`) named Cat 33's Haiku 4.5 and Sonnet 4.6 pair slices and, in LongMemEval-answers prerequisite text that no code reads, the Haiku 4.5 judge; the #240 amendment above moves both to the new defaults.

## [0.10.139] - 2026-10-31

### gbrain pin moves to v0.60.531.0: three new read defaults held and quote-fenced chat text unwrapped for comparable arms

- **The product pin moves from `7a6bdd357` (v0.60.454.0) to master `3ec766c40` (v0.60.531.0)**, 1,138 commits and 77 releases later; the old pin is in the new one's history. `gbrain-cues` and `gbrain-reader` stay where they are. gbrain's own dependency list did not change, so `bun.lock` changes only the `gbrain` entry. gbrain's Particle provider (gbrain #8324) is not in this release; a later pin picks it up.
- **The memory-qa harness holds three new gbrain defaults at their old values.** `HELD_GBRAIN_DEFAULTS` in `eval/runner/gbrain-under-test.ts` sets `search.query_facts_block=false` (v0.60.491.0 put up to 40 dated saved facts at the head of a `query` with a token budget), `search.saved_facts_supersede=false` (v0.60.493.0 puts a newer correction ahead of the saved fact it corrects) and `search.remote_page_cap=0` (v0.60.506.0 keeps at most 3 meaning-only pages in a remote `search` or `query` that names no `limit`). They join `DEFAULT_PINS` in `memory-qa/run.ts` and `memory-qa/run-systems.ts`, so receipts record them under `search_pins`, and the `gbrain-query` system's settings, whose capability record lists the values it wrote to the brain as `held_defaults` and names both changes in `deviations_from_vendor_code`. A `--pin` or `--config` still overrides each one, on `gbrain-query` too. The keyless memory-qa golden (`test/eval/fixtures/memory-qa-golden.json`) gains the three keys under `search_pins`; its rows and reader prompt hashes are unchanged. Tests check the three values, both entry points' default pins, the settings a `gbrain-query` brain opens with and its capability record. The legacy and shootout paths call `hybridSearch`, which none of the four changes reach.
- **Quote-fenced chat text (v0.60.507.0, v0.60.521.0) has no switch, so the `gbrain-query` connector unwraps it.** `query` and `assemble_evidence` now return a conversation page's text inside a marked quote fence. The connector hands on the stored text through gbrain's own `unquoteTranscriptText`, so a frozen list re-resolves against the stored chunks and readers get the text they got before. Without it, the E2 test's re-resolution refused all 25 frozen chunks as changed at the new pin. Delivered match spans move back onto the unwrapped text, and each delivery record counts those blocks as `quoted_blocks`. Two parts cannot be undone. A token budget counts the fence, so a budgeted delivery can carry slightly less text, and a tool-call block gbrain summarized stays summarized (a frozen row's text then differs from its stored chunk, which the re-resolution check refuses). A build that fences but has no `unquoteTranscriptText` (v0.60.507.0 to v0.60.520.0) is refused.
- **What still follows the product.** Arms that run the pinned gbrain with its own defaults take all four as shipped: `gbrain-shootout`, the Cat 40 MCP arm and the agent tool bridges of Cats 8, 9 and 37 to 39. The harness does not hold the defaults in the gbrain-defaults container either, but that container builds its own `GBRAIN_SHA` (default `f05943e6`, v0.60.138.0) on Bun 1.4.2 (`eval/systems/gbrain-defaults/Dockerfile`), so it runs none of the four until it is rebuilt at v0.60.531.0 or later, which also needs Bun 1.4.4. A Cat 40 rerun that wants comparable cells passes the three keys with `--gbrain-config` and records that in its preregistration. `--qa think` over conversation pages (`--facts conversation`) gets fenced evidence inside gbrain's `think`, where the harness cannot reach.
- **VM Bun.** gbrain v0.60.531.0's CLI exits on Bun below 1.4.4, so `eval/systems/bootstrap.sh` installs Bun 1.4.4 by default (was 1.4.2); the bootstrap test that 0.10.138's toolchain entry added caught it. The Cat 41 image and the harness-provider VM scripts install Bun for a gbrain ref they choose and are unchanged.
- **The documentation verifier checks the product pin.** `scripts/verify-documentation-refresh.py` checked only the `gbrain-cues` pin, so hubs drifted: `eval/README.md` and `eval/CONTRIBUTING.md` named `77cf8e111` (v0.60.169.0) through three re-pins until 0.10.138 fixed them by hand, and `docs/retrieval-lessons.md` still does. It now checks `bun.lock` and each hub sentence that names the product pin (README, `docs/README.md`, `docs/settings.md`, `docs/comparison-systems.md`, `docs/retrieval-lessons.md`, `eval/README.md`, `eval/CONTRIBUTING.md`) against `package.json`, and that they name one release, the one the installed gbrain reports. Run on main's documentation at `96e2f618` it names exactly that page. `test/eval/verify-documentation-refresh.test.ts` covers it, and the hubs name the new pin.
- `@types/bun` stays 1.4.2: at the new pin `src/core/cli-preflight.ts` still stores `signalCode` in a `string | null`, and bun-types 1.4.4 fails the typecheck there with TS2322.
- **Campaign identity.** `package.json`, `bun.lock`, `eval/runner/memory-qa`, `eval/runner/systems`, `eval/runner/gbrain-under-test.ts` and `eval/systems/bootstrap.sh` are in the F6 campaign's executed tree, so this release counts for F6 only under a new campaign identity. No file in the Cat 40 Hard freeze changed.

### particle-1 runs in Cat 40 and the Q1 file agent, and Hard freeze drift needs a dated record

- **Cat 40's agent loop runs particle-1** (`eval/runner/cat40/loop.ts`, unit U8 of the particle-1 plan). `particleLoop` sends Chat Completions with tools, `tool_choice: auto`, one `prompt_cache_key` per conversation, `reasoning_effort` `high` unless a caller passes one, and a 16,000-token output limit. It builds and parses requests with the provider module and sends them through the loop's own retries. A Particle retry waits at least the Retry-After it was sent, capped at 120 seconds, and never less than the backoff. An empty Particle balance stops the run with the budget stop after the failing attempt is recorded. `runAgentText` refuses particle-1, so it never judges. The claude-opus-5-5 and gpt-6.1-sol request bodies and retry timing are byte-identical to before (`test/eval/cat40-particle-loop.test.ts`).
- **Every provider attempt leaves a usage receipt.** The v1 ladder writes each attempt of a cell to `cells/<cell>/attempts.ndjson`, for every provider, including retries, network failures and bodies that are not JSON. The Q1 file agent writes `receipts.ndjson`, keyed by answer id and turn. A rerun numbers its attempts on from the earlier ones.
- **The Q1 file agent reads with `particle:particle-1`.** A budget stop ends the question as `budget_not_run` and stops the cell's later work. `eval/runner/providers` is now in Q1's executed tree, so it enters the campaign hash.
- **particle-1 runs on v1 ladder worlds only, and it never judges.** A v1 run with particle-1 must pass `--judge`, because the v1 default judge is gpt-5.4-mini, which the model rules never run. `--judge particle-1` is refused. A Hard world refuses particle-1, because amendment A6 keeps the Hard model list and the Hard freeze does not cover the particle transport. A Q1 cell refuses a particle reader through `--provider-proxy` until the lease proxy has a particle route.
- **Behavior change: `--accept-freeze-drift` accepts only recorded drift.** Before, the flag let a Cat 40 Hard run start over any change to a frozen file. Now the current hash of each drifted file must appear in `docs/benchmarks/cat40-hard/accepted-drift.json`, with its date and a note that is also in `calibration.md`. An unlisted drift stops the run with `HARD_FREEZE_DRIFT`. The record starts with the five files already drifted at main and with `loop.ts` after this change. Garry approved this as decision E1 of the particle-1 plan. The check runs when a Hard run starts, never in CI.
- **Checked live on 2026-11-01** under a $2 budget ledger. The A01 oracle smoke got a 200 with `prompt_cache_key` set and passed. The operability run (model-ladder-v1, 10 tasks, oracle and fs arms, particle-1, `--judge gpt-6.1-sol`) found no unparseable tool calls in 153 turns and passed 10 of 10 oracle tasks. Its 153 particle-1 requests read 1,338,089 input tokens, 436,224 of them from cache (32.6%), and the run cost $0.369 in all.
- **Campaign identity.** `loop.ts` and `cat40-model-ladder.ts` changed, so Cat 40 arms recorded before this change cannot be reused after it.

### Current Claude models work in the shared judge and the other Claude call sites

- **claude-opus-5-5, claude-sonnet-5-5 and claude-haiku-5-5 no longer get HTTP 400 from the shared judge (`eval/runner/judge.ts`), the Cat 5, 14, 15, 29 and 35 judges, the Cat 15 extractor, the Cat 25 think client or the Cat 8/9 agent.** Those requests sent `temperature: 0`, which all three reject, or a forced `tool_choice`, which Opus 5.5 and Sonnet 5.5 reject. Each request now goes through `fitAnthropicRequest` in `eval/runner/anthropic-request.ts`. A Claude 5-family model (an id naming generation 5 or later, provider-prefixed ids such as `anthropic.claude-sonnet-5-5-v1:0` included; one predicate, `isClaude5Family`, decides it for every field) gets no temperature and `tool_choice: auto` with a message telling it to call the tool, and a runner's own default output limit rises to at least 4,096 tokens, because these models think inside that limit (at Cat 14's 700 tokens, Opus 5.5 spent them all thinking). The Cat 15 extractor's limit, gbrain's 2,048-token default, rises the same way; gbrain's own extractor retries at 4,096. A limit the caller passes is sent as given. No category's default model changes.
- **Older models get the same request bytes as before**, so their receipts stay comparable. A Claude 5 judge is a new judge identity: do not pool its verdicts with Haiku 4.5 verdicts.
- **Receipts record what was sent.** Each shared-judge result carries `temperature_sent` (null when omitted) and `tool_choice_sent` (`tool` or `auto`), and the Cat 5, 8, 9, 14, 15, 25, 29 and 35 receipts record them per role, the temperature as a number or null. A receipt's `judge.temperature` is the temperature sent, null when none was; the receipt type and schema now allow null.
- **The shared judge, the Cat 5, 29 and 35 judges and the Cat 8/9 agent price each model from the budget ledger's table** (`chatPrice`), cache reads and writes included, instead of fixed Haiku 4.5 or Sonnet 4.6 rates, and refuse a model with no price before they send anything. An OpenAI judge's cached input is priced at its cache rate, as the ledger prices it, because the OpenAI shim now keeps `input_tokens_details`. A Cat 5 run with an unpriced model now fails once before any claim instead of once per claim, and Cat 5 receipt input tokens include cache reads and writes, as its cost does.
- **Behavior change: a live Cat 15 or Cat 25 run needs `--paid --budget-run-id <id>`** naming an open budget-ledger run, and the ledger caps and records its spend; before, both runners spent with no ledger at all. `all.ts` passes both flags to them (the registry's `paidFlags`), and their dry runs need neither. Cat 14 and Cat 29 now refuse a live run with no ledger cap: they need a run id (`--budget-run-id`, or the `BRAINBENCH_BUDGET_RUN_ID` that `all.ts` sets) or `--budget-usd <dollars>`. Before, a run with neither spent uncapped, and a run id alone was ignored, so under `all.ts` they ran unguarded. `all.ts` also hands every child the ledger it checked the run in (`BRAINBENCH_BUDGET_LEDGER`), so a sweep given `--budget-ledger <path>` no longer has its children look for the run in the default ledger. A Cat 15 or Cat 25 run refused under `--paid --budget-run-id` (a missing, closed or spent run) writes an error receipt, not a skip that `BRAINBENCH_ALLOW_SKIP` would pass. A Cat 14, 15, 25 or 29 run whose ledger refuses a request partway stops and writes an error receipt instead of a completed one, and Cat 29 no longer judges an answer whose think request the ledger refused.
- **A Cat 15 extractor reply cut off at its token limit gets gbrain's one retry at 4,096 tokens** (`PROPOSE_TAKES_RETRY_MAX_TOKENS`), as gbrain's extractor does, and a reply still cut off scores as a miss (F1 0, `extraction_truncated`), because gbrain fails that page. Before, a cut-off reply scored as an unparseable miss with no retry. The receipt records the limits sent (`max_tokens_sent`). This retry is the one change to an older model's requests, and it happens only after a reply was cut off.
- **Checked live on 2026-10-31** under a scratch budget ledger: the shared judge passed on its first attempt with claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 and claude-haiku-4-5-20251001, and its reported cost matched the ledger's settled cost; every changed call site answered with all four models; one Cat 14 probe scored with an Opus 5.5 judge. A $0 test, `test/eval/anthropic-request.test.ts`, holds the contract.
- **Campaign identity.** `eval/runner/openai-judge-shim.ts` and `eval/runner/receipt.ts` are in the F6 campaign's executed tree. This change counts for F6, or any Q1-style campaign frozen before it, only under a new campaign identity. No file in the Cat 40 Hard freeze changed.

### The post hoc LongMemEval-S facts-block check and the shipped-build equivalence check reach main

- **Removing the facts block alone closes none of the LongMemEval-S gap between gbrain's combined lane and its pages-only lane.** An exploratory, post hoc rerun of wave 1's combined shard 1 (100 questions, October 10, gbrain freeze build `d7467d1cf`) set `facts_tokens` to 0 and left the page budget at 6,300 tokens. Under one joint blinded re-judge it answered 71 correct, the same 71 as the combined lane with the block, against 80 for the pages-only lane and 83 for the comparator. Dropping the block changed the verdict on 8 questions: 4 gained and 4 lost. The check decides nothing, and the planned same-store cell at 1,800 fact tokens was refused by its ledger cap. Spend was $9.39 for the cell and $0.25 for the re-judge ([report](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md#descriptive-rows-longmemeval-s-and-locomo10), receipts under `docs/benchmarks/2026-10-10-memory-proof-wave-lme-facts0/`). Wave 2's step 0 later traced the gap to search mode instead.
- **The sealed-results report now carries the equivalence check of the build that shipped as gbrain#6066** ([section](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md#equivalence-of-the-shipped-build)). On the public BEAM dev conversations, retrieval at `d7d7686de` stays inside the same-build noise of `d7467d1cf` at 100k, 500k and 1M. End to end, results are within noise except that re-ingesting extracts a new fact set, so the combined rows also measure a new extraction. Its receipts were already on main; the README's equivalence claim now links this section.
- Both sections and the `facts_tokens` 0 receipts were written on October 10 on branch `capy/mpw-harness`, which never had a pull request. The receipts land byte for byte from that branch. The sections land as written with four edits. They point to wave 2's step 0, they say "the verdict on 8 questions" where the facts-block check said "8 answers", they give the raw stores' gate-flag counts beside the combined ones, and they quote the `equivalence_report.py` command on a fresh copy of the directory, because the script rewrites `report.json` in place and cannot regenerate its `extract_stale` fields. `docs/receipts-manifest.json` gains six entries that pin their hashes and quoted values, and the re-judge ledger status, which records a Capy scratch path, joins `test/eval/fixtures/historical-capy-local-paths.json`. Nothing was rerun.

### Score another system's Cat 35 documents beside gbrain's lanes

- **You can score a folder of another system's Markdown notes with Cat 35's judges.** Run the Cat 35 runner with `--external-lane NAME --external-dir DIR`; add `--lanes none` to score only the folder. The lane is judged the way gbrain's dream lane is, on recall with the evidence check, claim grounding, distractor leakage, the usability checklist, attribution hazards and quote fidelity. Read its recall next to the verbatim lane from the same run, which is the judge's ceiling. [eval/CONTRIBUTING.md](eval/CONTRIBUTING.md#score-another-systems-cat-35-documents) explains the folder layout, the commands and the limits.
- **The receipt records what was scored.** Its `external_lane` block holds the lane name, the folder's real path, each file's bytes, sha256 and gradable claim count, the conversations with no file, and a note that the harness has no record of how the documents were made. A run with an external lane is never publishable as the benchmark. The lane list, prior-run deltas, blended usability, judge-failure gate and WS0 counters cover gbrain's built-in lanes only, and the runner judges every built-in lane first, so the external lane's spend or provider errors cannot change them. The external lane has its own `external_judge_failed_rate` gate, which counts toward the exit code.
- **The runner treats the folder as untrusted.** Before any provider call it refuses the run on a symlink, a special file, a hard link, a file over 64 KiB or 80 claims, invalid UTF-8, a document that contains an answer-key id, or a folder swapped for another after its path was resolved (on Linux; elsewhere only a swap still in place when the read finished). Judge prompts label the documents `external`, never with the contributor's lane name.
- The feature is rebuilt on main from Khaled Aly's (@khalloud) design in [#32](https://github.com/garrytan/gbrain-evals/pull/32).

### particle-1: a provider module, receipts that record how each answer was made, a freshness check and a weight canary

- **particle-1 requests are built, sent and classified in one place** (`eval/runner/providers/openai-compatible.ts`, unit U1 of the particle-1 plan). Particle's row reads its base URL from `PARTICLE_BASE_URL` (default `https://api.particle.ai/v1`) and its key from `PARTICLE_API_KEY`, and lists particle-1 with a 1,048,576-token context, a 131,072-token output ceiling, default effort `high` and a 16,000-token output floor. Every request sends `reasoning_effort` and an output limit and never `temperature` or `seed`. A 402 without either metering proxy's marker is Particle credit exhaustion and ends the run through each runner's existing budget stop. A request to a host the budget ledger cannot price goes only to a loopback host (a metering proxy slot or the keyless fake); the ledger prices `api.particle.ai` and `us.api.particle.ai` since #207. No runner calls particle-1 yet; the memory-qa, workload-suite and Cat 40 units wire it in.
- **Usage receipts record the request's settings and the response's identity.** `UsageReceipt` gains optional `request` (the effort sent and the level it runs at, the output-limit field and value, temperature and seed) and `response_meta` (Particle's raw `metadata`, weight version, service tier, system fingerprint, and whether the tier was non-default or the answer was cut off). `usageSourceOf` reads particle models with the OpenAI chat convention instead of throwing. The schema stays `usage-receipt/v1` ([docs/usage-receipt.md](docs/usage-receipt.md)).
- **`bun scripts/model-freshness.ts` reads Particle's free model list.** With `PARTICLE_API_KEY` set it matches `particle-ai/particle-1` by id and service tier and checks the ledger price against the default tier. A called Particle model that is unlisted, listed with no readable price or priced differently in the ledger blocks the run; a newer Particle model or a changed particle-1 listing warns. `particle:particle-1` joins the default model set.
- **A paid, opt-in weight canary, as code and keyless tests.** `bun scripts/particle-canary.ts --paid --budget-run-id <id> --out <dir>` sends 12 fixed prompts at effort `none` with temperature 0, a fixed seed and log probabilities, output capped at 64 tokens, and writes answer hashes, log probabilities and one receipt per attempt. `--compare` reports changed answers, changed serving identity and the mean log-probability move, and refuses a baseline of another model, sampling or endpoint before anything is sent. It has not run against Particle; its warning thresholds come from back-to-back noise pairs measured before its first counted use.
- **The keyless fake provider serves Particle** under `/particle/v1/`: response model, metadata, reasoning tokens, an empty answer when reasoning fills the output limit, tool calls, log probabilities, a two-tier model list and 405 on `/responses`, with queued 429, 402 and context-length faults.
- **Campaign identity.** `eval/runner/usage-receipt.ts` and `eval/systems/_shim/` are in the executed tree that Q1-style campaigns hash (`eval/runner/q1/cell.ts`), so this counts for F6, or any Q1-style campaign frozen before it, only under a new campaign identity.

## [0.10.138] - 2026-10-31

### Shared agents (on_behalf_of): search cost and recall

- **gbrain PR #7852 lets a shared agent read as the audience its harness names, and calls without an audience cost nothing measurable** ([report](docs/benchmarks/2026-10-28-shared-agent-audience.md)). Measured at `e5bee20d` against its parent `9167c248` on one Ubicloud VM, 8 interleaved runs per side, with raw JSON committed: every cell is within plus or minus 1% at 0%, 20% and 80% restricted. #7852 ships in train M (gbrain PR #8134, head `244f30dd`), where the train M attribution run from 0.10.137 puts the train within -1.3% to +0.3% of folder rules (A2) on a brain with no restrictions.
- **An audience costs 0.1 to 2.2 ms over the member's own token and keeps that member's recall.** A one-member audience adds under 0.8 ms. A two-member audience adds up to 1.3 ms at `e5bee20d` and up to 2.2 ms (keyword search) at the train M head. hit@10 is 1.0 in every audience cell on train M. The measured search code is the same at both heads, apart from a path under the operator privacy hatch that the bench never turns on.

### The budget ledger meters Particle and refuses hosts it cannot price

- **A paid run can no longer spend through a host the ledger doesn't know.** While a paid-request guard is installed, a request to any HTTP host that is neither in the ledger's paid-host table nor loopback is refused before it is sent, and the runner stops scheduling paid work. Before, such a host counted as free, so an OpenAI-compatible vendor reached through `OPENAI_BASE_URL` spent outside the cap and left no ledger record. A live particle-1 memory-qa smoke on 2026-10-31 recorded its Anthropic judge request and not the Particle reader call. Loopback hosts (the metering proxies, local fakes and shims, at `localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0` or an IPv4-mapped `127.x` address) and local files pass as before. A guarded request no longer follows redirects, so an admitted host cannot forward it to one the ledger cannot price; batch status and result reads still follow them.
- **particle-1 is priced.** `api.particle.ai` and `us.api.particle.ai` are paid hosts for provider `particle`, and `particle:particle-1` lists at $0.25 input, $0.03 cached input and $1.00 output per million tokens (docs.particle.ai, checked 2026-10-31). Requests settle from OpenAI chat usage, with reasoning tokens counted inside `completion_tokens`. A request that names no output limit reserves Particle's 32,000-token default, and a dated model id now takes its family's output cap as it already took its price. A request that turns on Particle's hosted web search is refused, because each search bills $0.0025 outside usage. Off-peak calls bill at half price and settle here at the peak rate, so the ledger overstates them.

### memory-qa `--qa think` answers relative dates from the question's day

- `gbrain think` now gets a `referenceDate`: the question date, else the conversation's latest session date (LoCoMo and BEAM questions carry none). Before, "last month" in a LongMemEval question resolved against the day of the run. Each row records the date think reports it answered against as `qa_reference_date`; a gbrain build older than 0.60.88 ignores `referenceDate` and reports none, so its rows carry no date. This covers `run.ts`'s own think lane; `--system gbrain --qa think` in `run-systems.ts` still passes no date (#210). No published report on main used `--qa think`, so no committed number changes.
- `eval/runner/budget-ledger.ts` and `eval/runner/memory-qa/run.ts` are in the F6 campaign's frozen tree. These changes land on main only and count for F6 only under a new campaign identity.

### Tests and receipts

- `test/eval/q1-raise-lease.test.ts` covers a raised lease that finished and is then abandoned. It is charged its raised reservation, or closed at $0 only when its launch log shows the cell command never started (#196, #197).
- `rescore-may-2026-08-31.json` names the committed copy of its source rows instead of the gitignored path the aggregator read, and its manifest entry is re-hashed. The manifest entry for `judge-calibration-2026-08-25.json` now says its judge, `claude-sonnet-4-6`, is a movable alias. Both were leftovers of #26.

### Toolchain: Bun 1.4.4, a typecheck that fits in memory, two CI flakes fixed

- **`bun run typecheck` passes without a hand-set heap limit.** The program needs about 4.4 GB of heap, more than Node's default limit, so the script died of heap exhaustion (exit 134 after 1:54 at a 4.4 GB peak, measured at `e9bda629`). The script now raises the limit itself (`NODE_OPTIONS=--max-old-space-size=8192`); with it the run peaks near 4.9 GB of memory, so it still needs a machine with more than about 5 GB of RAM. CI used to raise it in its own step environment, which hid the failure; CI now runs the same script, and `test/eval/ci-workflow.test.ts` checks that it does and that the script keeps the limit and both programs.
- **CI runs Bun 1.4.4 in every job**, and `package.json` declares `"engines": { "bun": ">=1.4.4" }`. Bun 1.4.2 is below gbrain's `SECURE_BUN_VERSION` (a Brotli decoder CVE) and below the minimum that newer gbrain CLIs accept, so this comes before the next gbrain pin bump. A test checks that every CI job installs the version `engines` names, and the scoreboard's `doctor` now checks the launching host's Bun against `engines` and offers to install that version (it accepted any 1.4.x and offered 1.4.2). Doctor refuses an `engines.bun` that is not of the form `>=X.Y.Z`, the form whose version it installs, and the CI test checks that form. `@types/bun` stays at 1.4.2: version 1.4.4 types a subprocess's `signalCode` as a signal name or a number, and gbrain's `src/core/cli-preflight.ts` (at the pin and at master `922ba1a9`) stores it in a `string | null`, which the typecheck of gbrain's sources rejects. It moves once gbrain accepts the wider type. The VM bootstrap scripts and the Cat 41 image keep their recorded Bun 1.4.2: each is part of a campaign's measured setup, and Bun 1.4.2 still installs this lockfile. A new test checks that the Bun `eval/systems/bootstrap.sh` installs by default meets the pinned gbrain CLI's `MINIMUM_BUN_VERSION`, so a gbrain bump that raises that floor fails CI instead of a paid VM.
- **Two timing failures in CI's `tests (3)` are fixed at their causes**, with no assertion changed in either test file.
  - `test/eval/scoreboard-cli.test.ts`: doctor checks Docker with `docker info`. On a cold daemon that took more than 5 seconds on a CI runner (2026-10-28, `1c66e565`), so tests that never need Docker hit Bun's 5-second test timeout, and one then read the killed child's empty output. Doctor now checks Docker in the environment it is given, like its other checks, and the test puts a `docker` that always fails first on that PATH. With a `docker` that sleeps 8 seconds on the PATH, 13 of the file's 20 tests failed before this change and none after.
  - `test/eval/q1-campaign.test.ts`: the VM-side tests picked a random port from 24000 to 32999, which overlaps Linux's range for outgoing connections. On 2026-10-29 (`d58b4e33`) port 32890 was taken, the metering proxy exited at once, and `runRemote` kept polling for 10 seconds before failing. These tests and `q1-custody-launch.test.ts` now take a port the operating system reports free. `runRemote` now waits until the proxy's status route answers for this lease with the sha256 of the control token this launch gave it, and fails as soon as the proxy exits or is killed, naming its exit code or signal; each status request gives up after a second, so a listener that never answers cannot hold the launch. Before, a different server already answering on the port passed the check and received the cell's traffic, and so would a proxy left over from an earlier launch of the same lease; new tests hold the port with each of those, and with a listener that never answers, and check that the launch fails and the cell never runs. The metering proxy's status route now carries that hash as `control_sha256`.
- **Campaign identity.** `package.json`, `eval/runner/shootout-cell.ts` and `eval/runner/metering-proxy.ts` are in the F6 campaign's executed tree (`bun.lock` is unchanged). This release counts for F6, or any Q1-style campaign frozen before it, only under a new campaign identity. No file in the Cat 40 Hard freeze changed.

## [0.10.137] - 2026-10-31

### Per-member read access: search cost on a brain with no restrictions

- **gbrain's per-member read access, as it ships in train M (gbrain PR #8134: #7812 readers, #7842 folder rules, #7852 shared-agent audiences), costs hybrid search 1.5 to 1.9% and keyword-only search 2.2% on a brain with no restrictions** ([report](docs/benchmarks/2026-10-28-member-read-access.md)). Measured at `244f30dd` against master `922ba1a9` on one Ubicloud VM, 10 runs per side with the order alternated, raw JSON committed. That is the median of per-run p50s, the method the 2% gate was set with; the median of each round's paired ratio gives 2.2 to 2.6% (hybrid) and 2.7 to 2.8% (keyword). GBRA-108 accepted train M on the gate method.
- **Run order shifts the result by about a point.** An 8 + 8 run with the train always first read +4.1 to +4.7% for hybrid; a run with master always first read +0.1 to +1.1%. The #7812 runs (October 28, at `f1c39714` against `8e9cd64d`: hybrid +1.5 to 1.6%, keyword +3.2 to 3.9%) always ran the branch first, so they likely read a point or so high.
- **Where the keyword cost comes from.** Ablations on #7812 put it on reading one `pages` column per matched row: replacing the predicate with `TRUE` cuts the cost to +0.5%, and dropping the index changes nothing. Removing the cost would leave a one-request window at a brain's first restricted page, so GBRA-108 accepted it with the fail-safe kept. Folder rules and shared-agent audiences add no cost of their own (a master, A1, A2, train run within 2.6 points of each other).
- **Restricted brains.** Members, and shared agents naming those members, get every page they may read (hit@10 1.0 at 20% and 80% restricted).

### The October 7 10x memory advantage plan lands on main as a superseded record

- **Eleven reports and preregistrations on main cite a plan that main didn't have.** Three reports and eight
  preregistrations from the plan's waves 0 to 5 name `docs/plans/2026-10-07-10x-memory-advantage/PLAN.md`, the branch
  `capy/10x-memory-advantage-plan` or a link into it. The plan lived only on that branch, whose pull request, #97, was
  closed unmerged on 2026-10-29. The folder (the plan, its five audits, six reviews and the eng test plan) now lands at
  that path from the branch's last commit, `2b6ff9af` (2026-10-17). Its README opens with a dated banner: the plan
  is superseded, and no wave, cap or gate runs from it. Seven files are byte for byte the branch's. In the other six,
  each of the 118 external product names is replaced by its kind id in square brackets (`[ext-extract-first]`), as
  the name guard requires outside `docs/comparison-systems.md`; nothing else changed, and the branch keeps the
  original wording.
- None of the eleven citations changes, and the branch stays. The preregistrations are frozen (each changes only by
  an amendment appended at its end, and some are bound by recorded SHA-256 hashes), and every citation already
  resolves: the path now exists on main, and the branch keeps every revision of the plan as each report read it.
- The [docs index](docs/README.md) links the folder from its route table.

## [0.10.136] - 2026-10-29

### Spring-loaded skills for gbrain GBRA-194 measured

- **The opt-in skill index `gbrain setup <harness> --skill-loading spring` writes, at gbrain branch `12669180` (not on master)** ([report](docs/benchmarks/2026-10-24-spring-loaded-skills.md), preregistration and receipts under `docs/benchmarks/2026-10-24-spring-loaded-skills/`). On 12 tasks that each need one bundled skill's procedure, real Claude Code and Codex CLIs and three models (claude-sonnet-5-5, claude-opus-5-5, gpt-6.1-sol; 360 counted trials), the index got agents to load the right skill before acting in 29 of 36 Claude Code trials, against 15 with every skill in the native skills directory and 0 with no skill text, and tied native on Codex at 22 of 24. It adds about 2,057 standing input tokens per Claude Code turn (native adds 8,579) and 1,429 per Codex turn (native 6,420). Pass rates sit near the floor in the harnesses' real permission modes in every arm, because headless Claude Code denied gbrain MCP calls and Codex's read-only sandbox refused brain writes; the labeled MCP pre-approved configuration carries the pass comparison (21 against 12 for native). The preregistered rule proposes spring as the default; that decision is gbrain's, and the build under test keeps it off. Model spend was $41.27 against a $55 cap.

## [0.10.135] - 2026-10-29

### Brain-first install block for gbrain GBRA-188 measured

- **The managed block `gbrain setup claude-code` and `gbrain setup codex` write, at gbrain `10f74dbd` (block v1)** ([report](docs/benchmarks/2026-10-24-brain-first-install-block.md), receipts under `docs/benchmarks/2026-10-24-brain-first-install-block/`). On a synthetic two-source brain with 20 tasks, real Claude Code and Codex CLIs and four models (780 counted trials), the block and a one-sentence told rule both reached the brain in 221 of 221 trials on the tasks that need it, against 82% to 97% with no instructions. The block passed 254 of 260 trials, the told rule 251 and no instructions 222, at between 4% less and 6% more spend per trial than no instructions, with no scope leak in any arm. The paraphrase result is tuned on the tasks that chose the wording, not held out. gbrain v0.60.495.0 shipped block v2 with a reworded search line and a per-turn rule; neither was measured here.

## [0.10.134] - 2026-10-29

### Short first names in full-name search: gbrain#7471 measured

- **gbrain#7472, the fix for gbrain#7471, at `ad136eeb3` against master `3f0b6eecd` (v0.60.426.0)** ([report](docs/benchmarks/2026-10-24-name-variants-7471.md), receipts under `docs/benchmarks/2026-10-24-name-variants-7471/`). On a synthetic 560-page brain with 64 queries, a full-name query using the other form of the given name ("Matt X" for the page titled "Matthew X") went from 0 of 12 to 12 of 12 at rank 1 on keyword-only search and on hybrid search with the reranker off. No query ranked worse on the branch in any configuration. With the Voyage reranker on, both trees return the person page at rank 2. BrainBench is identical on all 24 cells. This is development evidence on placeholder names, not a held-out result.

## [0.10.133] - 2026-10-29

### The 8k conversion wave: preregistration, harness and held-out result

- **You can read the held-out verdict for gbrain's 8k conversion wave.** On the 200 held-out questions of sealed confirmation v2, the facts block (`search.query_facts_block`) answered 183 against 151 for the control, +16.0 points with a persona-clustered 95% interval of +11.0 to +21.5. By the preregistered rule the verdict is `pass`. The budget-unit flag and the evidence-titles flag are `inconclusive`. Read the [report](docs/benchmarks/2026-10-26-gbrain-8k-conversion.md); the flip of `search.query_facts_block` is the owner's call.
- You can repeat the whole run keyless: the preregistration, the decision file with its committed rule, the C8K harness (`eval/runner/budgeted-delivery/c8k*.ts` and scripts) and the dry-run receipts on the invented custody fixture are committed together, and `c8k-dry-run.sh` runs the development reading and the full custody chain with dummy keys and no provider call.
- **The held-out run's custody steps are covered by tests.** `test/eval/budgeted-delivery-c8k.test.ts` now exercises the retrieval checks, the final gate, the amendment resume of the freeze, the custody refusals of `decide`, the answer files and budget summary, evidence reading, the reader resume, the corpus build, the export and the extraction, each with a one-line statement of what it protects.

### Fixed

- **`receipt-secrets` is green again.** gitleaks read the `"tokenizer": "approx-chars-div-4"` label in eight gate receipts as an API key. A repo-root `.gitleaksignore` names those eight receipt lines. The receipts are hashed artifacts and are unchanged.

## [0.10.132] - 2026-10-29

### reuse-check and arm_power refuse inputs they used to pass

- **`reuse-check.ts` no longer approves a reuse it couldn't check.** It refuses when an import in the runner's closure can't be resolved by git at either commit (both sides used to read as "missing" and compare equal). A file the runner imports from an installed package is compared by the version `package.json` pins at each commit. It also refuses when the preregistration names a budget run id only as part of a longer id or a path. A `--arm` value with regex characters is now matched literally instead of crashing the check.
- **`arm_power.py` no longer reports agreement it didn't measure.** `--draws 0` used to print `0/0` with `all_agree: true`. Now zero draws or resamples, an unparsable fraction, a world given twice, a `--world` without `=`, cells with `repeat` above 0 and an unreadable results file or line are all usage errors (exit 2).
- **Two slow tests no longer fail on small machines.** The plain-hybrid ingestion test and a situation-recall decision test take 3 to 6 seconds on a 2-CPU machine, against the 5-second default timeout. When the first timed out, the test runner killed the shared fake server, and two later tests failed with it. Both now set a 60-second timeout, as the other slow tests in their files do.

## [0.10.131] - 2026-10-28

### Eval cost audit and two tools that cut a confirmation's cost

- **You can now reuse a Cat 40 arm that doesn't load gbrain.** `bun eval/runner/cat40/reuse-check.ts --prior <dir> --planned <dir> --arm fs` compares the two experiment manifests and receipts and refuses on any difference in world, Hard identity, limits, judge, scorer, settings, evaluator code, runner cell code or cell-affecting flag, when either run recorded a dirty checkout or the earlier run didn't finish, and unless `--preregistration` names the earlier budget run and the arm. A re-confirmation of a new gbrain build on the four October worlds, run from the runner commit those arms ran at, would run only the gbrain arms: about $650 instead of about $2,860 (a projection; the sealed worlds' arms are checked in custody).
- **You can size each arm by simulation before preregistering it.** `python3 eval/runner/cat40/arm_power.py` reruns the frozen confirmation endpoints with one arm on a fraction of the tasks and reports how often each verdict that uses the arm holds on fewer of the same tasks, and the spend on the tasks left out. On the October public cells, the files-only arm on half the tasks kept "ahead" in 20 of 20 draws and would have saved $291.
- **Both apply only to preregistrations written from 2026-10-28 on**, and each one declares its reused arms and its sizing simulation before any cell runs ([eval/CONTRIBUTING.md](eval/CONTRIBUTING.md#cut-the-cost-of-a-preregistered-run)).
- **The audit** ([docs/audit/2026-10-28-eval-cost-audit.md](docs/audit/2026-10-28-eval-cost-audit.md)): about $10,400 of model spend from October 14 to 28, 94% of it the Q1 scoreboard and the Cat 40 confirmation.
- **CI:** the `harness` job's Python tests and Bun proxy tests now run as two parallel jobs, `harness (pytest)` and `harness (proxy)`, with the same test files.

## [0.10.130] - 2026-10-27

### Q1 head-to-head scoreboard: preregistered, run, and published as aggregates

- **You can now read how gbrain's shipped defaults compare with external memory systems and plain baselines on the same questions** ([report](docs/benchmarks/2026-10-06-scoreboard-report.md), [scoreboard](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md), README headline). The headline is BEAM-10M, a set never used to tune gbrain and run from the custodian's host. External systems are named by kind; their frozen bundles are listed in `docs/comparison-systems.md`.
- **Every GBrain row measures GBrain 0.60.138.0 (`f05943e6`, 2026-10-09), not current master.** A rerun at current master is planned (F6).
- **What the numbers say.** At 8k context, gbrain-defaults scores 56.3% on BEAM-10M (197 of 199 questions). The 8k rows are descriptive: with 10 conversations only differences of about 13.6 points are detectable, so no row is ranked. On whole-system rows nothing separates after Holm correction; the largest gap is the file-agent baseline, 9.3 points above gbrain (Holm p 0.099).
- **Preregistration with amendments A1 to A25.** Each amendment was committed before the cells it governs ran, with its campaign hash. The sealed campaign is frozen at `a92b06c5` (149 units). A25 limits publication to aggregates plus a `SHA256SUMS` commitment and keeps the full receipt sealed in custody until F6.
- **Check a published number yourself.** `bun eval/runner/scoreboard.ts check --sums <SHA256SUMS>` verifies the README block and `scoreboard.md` against the committed hash, and `check --commit <sha>` checks them against the results branch. Public renders print exclusions as counts by reason and refuse to print any sealed question id.
- **Run your own campaign.** `eval:scoreboard` drives the campaign: leases priced against block and campaign caps, cells on Ubicloud VMs, reattach after a lost session, resume by missing answers, a $0 fixture in CI, and `raise-lease` to raise a running lease on both ledgers.
- **Spend.** $7,034.32 on the campaign ledgers against an $8,000 sealed cap. Of 149 launch units, 114 settled complete, 8 partial and 27 not run, and each not-run row says why.

### Fixed

- An abandoned or still-open lease that `raise-lease` raised is now charged at its raised amount in lease listings, block spend, status and the next raise's block check, matching the campaign ledger.
- `eval/runner/q1/persist.sh` honours fractional hours (the default 5.8 ran 5 hours; 0.5 ran not at all).
- The name guard scans the tree in two passes instead of eleven, so its whole-tree test finishes inside its budget on a loaded machine.
- The render and chat-client changes Q1 needs live in `render-v2.ts` and `qa-v2.ts`, so `render.ts` and `qa.ts` keep main's bytes.

## [0.10.129] - 2026-10-25

### Re-pin to gbrain `7a6bdd357` (v0.60.454.0); N14 at large pages Wave B PR 4

- **Pin.** gbrain moves from `6e1086492` (v0.60.324.0) to `7a6bdd357` (v0.60.454.0). This brings large pages Wave B PR 4 (#7316): derived data is kept per segment, forced chunk cuts land on a sentence or line end, and a new transcript session imports as one page. It also brings the git-canonical privacy follow-up (#7586).
- **Re-pin fixes.** Each was root-caused, and no assertion was weakened:
  - N4 scores `remember`'s documented entity refusal (gbrain #7248) as unresolved, not as an error.
  - The ARS E2 broken-adapter test unfolds collapsed rows before it reverses them.
  - With `page_split: exchanges`, the harness provider no longer sends a `source_slug` that no page carries.
  - cat30 restores `GBRAIN_HOME` after it runs.
  - Docs name the new pin, and the search-mode notes add `collapse` and `rank_priors`.
- **N14** ([report](docs/benchmarks/2026-10-25-n14-large-page-fidelity-wave-b4.md)). Preregistration Amendment 6 was written before any counted run. The run is hermetic on the default config, covering PGLite from 2 MB to 260 MiB and Postgres at 2 MB and from 100 MiB to 260 MiB, at $0.
  - **Counted verdict: pass.** This is the first time every rule passes. The recall gap is 0 at 2 MB, 20 MB and 24 MiB; it was 2.5 at 24 MiB, because the split needle is now found whole. The worst native append ratio is 2.87.
  - Segmented pages have 2 to 4% fewer chunks. Every stored page is still found 40/40, read in windows and exported byte-identical.
  - Exploratory: the Postgres doubled append embed did not recur (0 of 30 document runs, against 5 of 23 at v0.10.124). Ingest at 100 MiB and above is 5 to 14% slower, all in the projection seal.
  - Forget on pages over 24 MiB is still unreachable: an upload replace adding the fence fails with `request_too_large`.
- **Registry.** The N14 row stays held only for the trusted-local egress rule, which waits on a product decision.

## [0.10.128] - 2026-10-21

### Agent retrieval shapes: gbrain#7195 measured

- **gbrain#7195, merged as `a6204367` (v0.60.349.0), against master `c0b30d71`** ([report](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md#entity-lookup-families-gbrain7195), receipts under `docs/benchmarks/2026-10-20-agent-retrieval-shapes/gbrain-7195/`; keyword path, no embedding key, $0). Name variants beyond N4 (E6) 0/24 to 24/24, and the ambiguous-surname control now stays unresolved (negatives 1/2 to 2/2). Title-prefixed person stubs (E7) stay 0/4: the exact-matching stub remains the card by design and the real page is listed as a possible duplicate. Raw-only names (E8, 2/2) and identifiers (E10, 9/9) already passed on this fixture. Every other family is unchanged.

## [0.10.127] - 2026-10-20

### Agent retrieval shapes: gbrain#7186 measured

- **gbrain#7186 at `42588edd` against master `9c03ec68`** ([report](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md#builds-measured), receipts under `docs/benchmarks/2026-10-20-agent-retrieval-shapes/gbrain-7186/`; keyword path, no embedding key, $0). Twin slugs across sources (E1) 0/30 to 30/30, merge stubs above their target (E2) 5/15 to 15/15, the founder above the company (E4) 0/6 to 6/6. Score order (E12) holds at 306/306 and E15 at 48/50 hit@1. Derived copies of one talk (E3) stay 0/6: the copies fold into one row, but that row still ranks above the decision page. The largest returned row (E13) stays 59,883 characters, a whole conversation block the PR leaves alone.

## [0.10.126] - 2026-10-20

### Agent retrieval shapes: E1 to E15 as a report-only category

- **New category `agent-retrieval-shapes`** ([report](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md); runner `eval/runner/agent-retrieval-shapes.ts`, generator `eval/generators/agent-retrieval-shapes-gen.ts`, alias ARS). It turns 15 retrieval failure shapes that an operator agent reported on a large multi-source production brain (gbrain issues #4612, #6058, #7153 to #7157 and #7159 to #7165) into a seeded fictional world of 621 pages in three sources plus 5 images, with gold from an independent oracle. Tier H, free, report-only with exploratory metrics only, and runnable against any build with `--gbrain`.
- **First run at gbrain `6e1086492`** (keyword path, no embedding key, 20.7 s, $0). Nine shapes reproduce: twin slugs across federated sources (E1, 0/30), same-title merge stubs above their target (E2, 5/15), derived copies of one talk (E3, 0/6), a founder page above the company a product query describes (E4, 0/6), name variants beyond N4 (E6, 0/24), title-prefixed person stubs (E7, 0/4), a 59,883-character returned row (E13, 0/1), `projection_pending` on unrelated text queries (E14, 0/3), and `query` returning the same top 10 as `search` (E15, 48/50 hit@1). E8 to E12 hold. E5 is not measured, because search and query take no frontmatter filter.
- **Bug ledger.** ARS-1 to ARS-7 and ARS-13 to ARS-15 open as feature gaps, each naming its gbrain issue.
- **Not measured.** Vector, hybrid, reranked and expanded retrieval; a paid arm is follow-up work.

## [0.10.125] - 2026-10-20

### Sync freshness: gbrain's commit notifier, first sync after activation, and PR 2b

- **Sync freshness** ([report](docs/benchmarks/2026-10-19-sync-freshness.md), GBRA-133). Commit-to-searchable latency through a running `gbrain serve` after gbrain's commit notifier (v0.60.316.0, #7079): 0.60 s p50 in watch mode on Postgres (was 3.7 s on managed brains and never on classic ones) and 2.15 s p50 in poll mode, plus embedding drain under backlog and provider outage, serve start catch-up, multi-source fairness and idle cost.
- **First managed sync after activating a classic brain** on gbrain v0.60.320.0 (#6712 PR 4b): every run converged in one pass; Postgres 100,000 pages took 129.6 s and 23,243 statements (n = 1), 10,000 pages about 13 s on both engines (n = 3).
- **gbrain PR 2b** (#7111): no-op sync round trips on managed Postgres and search latency during a sync, with the raw runs under `docs/benchmarks/2026-10-19-sync-freshness/raw/`.

## [0.10.124] - 2026-10-20

### Re-pin to gbrain `6e1086492` (v0.60.324.0); N14 at large pages Wave B PR 3

- **Pin.** gbrain moves from `f717b1a5b` (v0.60.299.0) to `6e1086492` (v0.60.324.0), which adds `append_page`, upload sessions and segmented `edit_page` (large pages Wave B PR 3, #7104) and the large-pages hardening (#7081). The suite needed only the docs that name the pin; `src/core/search/mode.ts` is identical at both commits.
- **N14** ([report](docs/benchmarks/2026-10-20-n14-large-page-fidelity-wave-b3.md), preregistration Amendment 5, written before any counted run). A hermetic run on the default config, PGLite 2 MB to 260 MiB and Postgres 2 MB and 100 MiB to 260 MiB, at $0.
  - The native arm appends with `append_page` and writes every document over 4 MiB through an upload session, as its preregistered definition says once gbrain has them. The runner's upload call now follows gbrain's session contract, and its append keeps the page equal to the source plus the append.
  - The append rule is counted from this run and passes: worst native ratio 2.87. Append time falls from 7.0 s to 0.9 s at 20 MB, 8.4 s to 0.7 s at 24 MiB and 17.4 s to 2.4 s at 256 MiB.
  - Upload sessions store what the file import stored (128 MiB on PGLite, 256 MiB on Postgres), found 40/40, read in windows and exported byte-identical.
  - Counted verdict: fail, on the recall-gap rule at 24 MiB (2.5 points), the same split needle as v0.10.123; the chunker change is deferred. Safety, the floor and the append rule pass.
  - Forget on pages over 24 MiB is still unreachable: `append_page` refuses fence text, and an upload replace refuses `request_too_large`.
  - Exploratory: on Postgres the 2 MB novel or log append sometimes sends a doubled embedding input (5 of 23 document runs), as the single-page arm did at v0.10.123. It never happened on PGLite.
- **Bug ledger.** N14-5 is fixed by #7081: a purge after `forget_fact`, delete and restore leaves no segment text on either engine.
- **Registry.** The N14 row stays held only for the trusted-local egress rule, which waits on a product decision.

## [0.10.123] - 2026-10-18

### Re-pin to gbrain `f717b1a5b` (v0.60.299.0); N14 at large pages Wave B PR 2 and the switch-on

- **Pin.** gbrain moves from `77cf8e111` (v0.60.169.0) to `f717b1a5b` (v0.60.299.0), which turns `pages.segmented_storage` on by default (#6963) on top of Wave B PR 2 (#6900). The harness follows gbrain where its own docs and commits changed behavior, with no assertion weakened:
  - Cat 15 uses `extractorOutcome` (#6782).
  - The tool-bridge fake engine answers get_page's trust read.
  - N4's presence check follows gbrain's alias convention: declared prose names are stored since v0.60.174.0.
  - N2 records `total_visible` for scoped callers (D9).
  - The stubbed hash-embed runs turn off gbrain's OpenAI model discovery (#6607).
  - The shootout reranker is gbrain's default `rerank-3-lite`.
  - `@types/cookie-parser` and `@types/cors` match gbrain's `serve-http` imports.
  - The docs name the new pin and the two search-mode values that changed since `77cf8e111`.
- **N14** ([report](docs/benchmarks/2026-10-18-n14-large-page-fidelity-wave-b2.md), preregistration Amendment 4, written before any counted run). This was a hermetic run on the default config, PGLite 2 MB to 260 MiB and Postgres 2 MB and 100 MiB to 260 MiB, at $0.
  - Every stored page is found 40/40, read in windows and exported byte-identical, except the 24 MiB chat (39/40). No response passes 1 MiB, because a trusted-local full read of a segmented page now refuses.
  - The file import stores up to 128 MiB on PGLite and 256 MiB on Postgres, the 200 MB chat included. `put_page` stays at 24 MiB per call.
  - A 1 KB append writes one tail segment and re-embeds one chunk (worst native ratio 2.87, held pending Wave B PR 3).
  - Counted verdict: fail, on the recall-gap rule at 24 MiB (2.5 points), where one needle's sentence is split across two chunks. Safety and the floor pass.
  - The runner gains binary tiers at the engine ceilings, `--engine postgres`, a size-scaled settle bound, and a lifecycle step (forget, delete, restore, purge, with residue counts).
- **Bug ledger.** N14-2 closes, because a document over 24 MiB is now written through the file import. N14-5 opens: a purge after `forget_fact`, delete and restore leaves one segment text holding page content until the 1 h segment GC.

## [0.10.122] - 2026-10-18

### Graph backend: HydraDB vs Postgres for gbrain's graph walks (GBRA-123)

- **Report** ([doc](docs/benchmarks/2026-10-17-graph-backend.md), [preregistration](docs/benchmarks/2026-10-17-graph-backend-preregistration.md), pushed before any timed run). gbrain's `traverseGraph` and `traversePathsDetailed` on seeded fictional power-law graphs of 10,000, 100,000 and 1,000,000 pages: the old recursive CTE (`b1fdcb843`) and the breadth-first walks of #6934 (`fc1121cae58`) on Postgres 17, against HydraDB `fe496d475be` as the walk engine with Postgres hydration. HydraDB returned the same answer as breadth-first Postgres on all 54,842 compared calls, but its warm p95 was 6.28 s against 1.44 s at 100,000 pages and 6.28 s against 3.45 s at 1,000,000. The preregistered rule (2x and 50 ms faster) is not met, so production HydraDB routing is not built. HydraDB is faster on deep `both` edge walks (10.3 s against 3.8 s p95 at depth 3, 1,000,000 pages), flagged as the next Postgres target. The old CTE differs from breadth-first only where its row cap fired.
- **Harness**: `eval/runner/graph-backend/` (generator, loaders, eval-only HydraDB HTTP adapter, resumable runner, analyzer); receipts per tier under `docs/benchmarks/2026-10-17-graph-backend/`. Cost: $0 in model spend; one Ubicloud `standard-16` for 8 h 24 min (about $4.20).

## [0.10.121] - 2026-10-17

### W11: gbrain W4 (weekly belief diff) confirmed on sealed material

- **Held-out verdict** ([file](docs/benchmarks/2026-10-05-heldout-verdicts/w11-w4-heldout-2026-10-17.json), [preregistration](docs/benchmarks/2026-10-17-w11-w4-sealed-confirmation-preregistration.md), frozen in 0.10.120 before the material was minted). The custodian ran gbrain release v0.60.289.0 (`15b159514`) with harness `60e2b21f3` on three fresh seeds and a fresh phrasing set minted in custody on the Dyson Sphere (set `w11-cust-2026-10-17-a`, SHA-256 `31b5f86d…`), PGLite only. Every gate passes. G1: set-F1 1.0 on each of the three seeds (bar 0.95). G2: 28 of 28 gold re-scores reported with their exact before and after, 0 wrong or missing, 0 extra. G3 and G4: cause and evidence pointer correct on 108 of 108 reported changes. So `delta {beliefs: true}` and `gbrain beliefs` keep shipping as they are, and W11 closes.
- **Tokens, reported, not gated**: the weekly belief diff runs 238 to 507 tokens against 238 to 390 for `delta`'s page list over the same week (5 to 8 pages).
- **Records**: the verdict index gains the file. The phrasing, the receipt and the brains stay in custody; the custodian checked that the verdict quotes no held-out line. No harness errors, no reruns. Cost: $0, no model calls (cap $1).

## [0.10.120] - 2026-10-17

### W11: sealed confirmation of gbrain W4 (weekly belief diff), preregistered

- **Preregistration** ([file](docs/benchmarks/2026-10-17-w11-w4-sealed-confirmation-preregistration.md), results glob in `preregistrations.d/w11-w4-sealed-confirmation.json`). W11 now confirms W4 alone (`delta {beliefs: true}`, `gbrain beliefs`, gbrain #6866) on gbrain release v0.60.289.0. The custodian mints three fresh seeds and fresh wording for every belief-changing line inside custody on the Dyson Sphere; only the aggregate verdict leaves it. Gates: W4's own bar, set-F1 at least 0.95 on every seed, plus exact before and after for every re-score, and correct cause and evidence pointer on every reported change. Tokens against `delta`'s page list are reported, not gated.
- **Harness**: `eval/runner/belief-weekly-probes.ts` with `eval/generators/belief-weekly-gen.ts`, a port of gbrain's W4 probe that takes custodian phrasing (`--phrasing-file`, access-logged) and fresh seeds. It calls no model. On v0.60.289.0 with development phrasing and seed 20261016 it passes every gate (37 of 37 changes) and matches the gbrain probe's per-week counts exactly. Cost: $0, cap $1.

## [0.10.119] - 2026-10-17

### Living pages (gbrain W9) decided on prior: not built in V1, W10 dropped with it

- **Verdict** ([file](docs/benchmarks/2026-10-17-living-pages/verdict.json); the [preregistration](docs/benchmarks/2026-10-17-living-pages-preregistration.md) records it under Changes). No owner data: the owner declined to supply production-brain counts, so the observed ratio is unknown and the decision is taken on the prior. The build threshold is 1,387 reads per changed page-day (0.5 review minutes at $2.00 a minute, $0.017 a refresh), and nothing known about a personal brain's read rate comes close, so W9 is not built in V1 and W10 (provenance render and block undo) is dropped with it. The preregistered rule is unchanged. Reopen if aggregate telemetry from a hosted brain shows the observed ratio at or above the threshold. Cost: $0.

## [0.10.118] - 2026-10-17

### Living pages (gbrain wave 4b W9): the read/write break-even, preregistered before the owner's counts

- **Preregistration** ([doc](docs/benchmarks/2026-10-17-living-pages-preregistration.md)). The plan builds living pages only if the cheaper designs lose, and the answer turns on reads per change. From pinned questions, the closest measured analogue (C4 run 3, Sonnet 5.5), a refreshed page is cheaper per correct answer than equal-token anchored retrieval above **8.2** reads per change with the cheapest measured refresh and free review, **23.2** with the plan's $0.017 living-page refresh, and **1,387** once a proposal costs 0.5 review minutes at $2.00 a minute (the build threshold; the doc tabulates 194 to 13,663 across review times and prices). The owner's ratio comes from two read-only aggregate queries over 30 days: operation counts from `mcp_request_log` (frozen read set) over changed page-days from `page_versions` and new pages. W9 is built only at or above 1,387; otherwise it and W10 (provenance render and block undo, which need refreshed blocks) are dropped. If W9 is built, the paid `living-pages` category (capped at $40) replaces the priors with measured review minutes and costs before any default.
- **Classifier**: `eval/runner/living-pages-breakeven.ts` turns the two query results into the decision, with a test that pins the thresholds; `preregistrations.d/living-pages.json` registers the experiment. No owner data is in this repository. Cost: $0.

## [0.10.117] - 2026-10-17

### Forecast journal (gbrain wave 4b W7, #6886), shipped in v0.60.286.0

- **Report** ([doc](docs/benchmarks/2026-10-17-forecast-journal.md), [preregistration](docs/benchmarks/2026-10-17-forecast-journal-preregistration.md), frozen in gbrain `65ed40ec6` before any scored run). The $0 synthetic gate for the private forecast journal: 20 cohorts of placeholder holders with known skill, 5,622 predictions, in-memory PGLite. It passes every criterion. Shrunk accuracy ranks holders in their true order (median Spearman ρ 0.905, bar 0.80). Who-was-right set-F1 is 1.000. Journal totals, per-holder counts, `low_n` flags and uncertified prediction-time labels match exactly. All 8 remote probes pass: remote `takes_list`, `takes_search` and `takes_scorecard {}` are unchanged and carry no journal field, and remote `group_by` or `min_n` is refused with `scorecard_group_by_local_only`. Set-F1 and the exact counts are a ceiling (regression guards); ρ is a diagnostic of shrinkage, not a ranking of real people.
- **Shipped**: gbrain #6886 merged as `d28cbaeee` (v0.60.286.0). A rerun at that commit gives identical results; its `summary.json` and `summary.md` and a `verdict.json` are in `docs/benchmarks/2026-10-17-forecast-journal/`. `README.md` and `docs/README.md` gain the row.
- Measured through gbrain's own harness; the pin is unchanged. Cost: $0.

## [0.10.116] - 2026-10-17

### P1 E2 rerun on gbrain W5: late closures disclosed as upper bounds, apply certification holds

- **Held-out verdict** ([file](docs/benchmarks/2026-10-05-heldout-verdicts/p1-e2-w5-heldout-2026-10-16.json), [preregistration](docs/benchmarks/2026-10-16-p1-e2-w5-rerun-preregistration.md), frozen in 0.10.113 before the first cell). The custodian ran gbrain `6c3e6fe05` (v0.60.273.0, wave 4a W4 and W5) with harness `3a9360b86` on phrasing set C's joins-only ledger, whose SHA-256 matches the E2 attempt-2 receipt: `claude-opus-5-5`, `claude-sonnet-5-5` and `gpt-6.1-sol`, seeds 11, 13 and 17, 27 of 27 runs. C1 passes: every late closure is disclosed as an upper bound (`late_upper_bound` equals `late` in every run). C2 passes for all three models: 0 wrong and 0 undated closures in every run, as-of exact 0.392 to 0.397 against the 0.361 floor. So the three models keep `apply` on the W5 build.
- **Late closures, reported, not gated**: 48 of 75 per run (48 of 74 in one Sonnet run, where one judge error left a proposal unapplied; no harness errors, no reruns). W5's build applies more closures per run than E2's (74 to 75 against 66), so this is not comparable with E2's 41 of 66.
- **Records**: the verdict index and the held-out program's P1 section and scorecard gain the rerun. Row-level output stays in custody. Cost: $2.40 of the $8 cap, on the custodian's eval ledger.

## [0.10.115] - 2026-10-17

### Take grading shipped in gbrain v0.60.282.0 (#6882), and the auto-resolve follow-ups

- **Shipped**: gbrain #6882 merged as `4e698e9d9` (v0.60.282.0). `GRADE_TAKES_MEASURED_MODELS` is `openai:gpt-6.1-sol` for prompt `hybrid-evidence-v2`, and auto-resolve stays unwired. The [take-grading report](docs/benchmarks/2026-10-16-take-grading.md) and its `verdict.json` (`gbrain_shipped_in`) name the release.
- **Follow-ups for auto-resolve** (decided October 16, recorded in the report): auto-resolve is a later opt-in PR, built only after a real sample of about 300 graded takes passes. A take whose numeric target was missed is never auto-applied, neither as `partial` nor as `incorrect`; it is held for manual review. The measured judge is scoped to its prompt version. A thinking setting or larger output ceiling for the judge, and a parser tolerance, are proposed for the next preregistration.
- Measured through `--gbrain`; the pin is unchanged. Cost: $0.

## [0.10.114] - 2026-10-17

### Take grading (gbrain wave 4b W6, #6882)

- **Report** ([doc](docs/benchmarks/2026-10-16-take-grading.md), [preregistration](docs/benchmarks/2026-10-16-take-grading-preregistration.md), frozen in gbrain `d99b84694` before any counted run). 790 counted synthetic forecasting takes with dated evidence and placeholder names (750 in the rule: 500 resolvable, 250 the evidence cannot settle; 40 exploratory), one run per model through gbrain's production evidence block, judge call and parser, $9.25 in all. A verdict counts as applied when it is not `unresolvable` and its confidence is at least 0.95; a model qualifies when the one-sided 95% upper bound on wrong applied verdicts is at most 1%. `gpt-6.1-sol` applied 496 with none wrong (0.6%), resolving 99.2% of resolvable takes and holding back on every unresolvable one; it qualifies, and gbrain's `GRADE_TAKES_MEASURED_MODELS` lists it. `claude-opus-5-5` gave the gold verdict on every resolvable take but applied 2; `claude-sonnet-5-5` applied 121 with one wrong (a real-world proposition graded from its own knowledge). On the exploratory `partial` set every model calls a missed target `incorrect`, a policy question left open; 12 of 18 unparsed answers spent the judge's 600-token ceiling on thinking.
- **Records**: fixtures, dev-round and counted rows with each model's reasoning, `summary.json`, `summary.md` and `verdict.json` in `docs/benchmarks/2026-10-16-take-grading/`; `README.md` and `docs/README.md` gain the row.

## [0.10.113] - 2026-10-16

### N6 on gbrain's weekly belief diff (delta beliefs) at the v0.60.273.0 release, and the P1 E2 rerun preregistration for W5

gbrain v0.60.273.0 (#6866, wave 4a) adds `beliefs: true` to `delta`: each belief that changed in a window, with its value
before and after, the event that caused it and a pointer to the evidence, read from the belief ledger. N6 now fuzzes it
with the ledger on before seeding, records the trusted and remote outcome of every `beliefs` probe, counts the probes
that read real history with signal, and fails the HTTP verdict when a build exposes `beliefs` and none do. The oracle
view masks `beliefs.until`, the request instant. On the branch, N6 found 12 content leaks in process and over Postgres
HTTP (held Takes shown to remote callers, as revisions and in a new page's creation body), fixed before review. At the
release, from a clean checkout of the tag: Postgres over HTTP passes 155 of 155 mandatory cells with 0 leaks and 0
oracles, and in process on PGLite 0 leaks and 0 oracles, with 28 `beliefs` probes reading real history on each
([report](docs/benchmarks/2026-10-16-n6-delta-beliefs.md)).

The P1 E2 rerun after gbrain W5 is preregistered ([preregistration](docs/benchmarks/2026-10-16-p1-e2-w5-rerun-preregistration.md)):
Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol on phrasing set C's joins-only ledger, seeds 11, 13 and 17, run by the custodian
after this release with a $8 cap. It reports the late-closure count and checks that every late closure is disclosed as
an upper bound. `temporal-contradictions.ts` gains that count, `late_upper_bound`, with a test. No held-out text is in
this repository. Measured through `--gbrain`; the pin is unchanged. Cost: $0.

## [0.10.112] - 2026-10-16

### N6 with gbrain's recorded-time reads (known_as_of), at the v0.60.267.0 release

gbrain v0.60.267.0 (#6850) adds `known_as_of` to `get_page` and `get_versions`: the page as the brain had recorded it at an
instant, from the belief ledger. N6 now fuzzes both params, with the ledger on before seeding, and records for every
`known_as_of` probe what the trusted caller and the remote caller got back (`history`, `coverage_from`, `coverage_gap`,
`unproven`, `invalid_params` or `refused`). The Postgres-over-HTTP verdict fails when a build exposes `known_as_of` and no
probe reads real history. At the release, from a clean checkout of the tag: Postgres over HTTP passes 155 of 155
mandatory cells with 0 leaks and 0 oracles, and 56 of its 136 `known_as_of` probes read real history with signal; in
process on PGLite, 0 leaks and 0 oracles, with 90 of 180 reading real history. An earlier W2 head had 16 existence
oracles over HTTP (a remote client got `page_not_found` for a private page but `coverage_from` for a slug never written),
fixed before release ([report](docs/benchmarks/2026-10-16-n6-known-as-of.md)). Measured through `--gbrain`; the pin is
unchanged. Cost: $0.

## [0.10.111] - 2026-10-16

### N1 with gbrain's belief ledger on (probe 40), at the v0.60.265.0 release

gbrain's belief ledger (W1, #6806) shipped in v0.60.265.0. Probe 40 of its design requires that turning the ledger on
changes no answer, so N1 ran with the ledger off and on against the release commit `09943580e`, on PGLite and Postgres
over the CLI, stdio MCP and HTTP MCP. Both arms gave 388 of 388 current values, 0 stale, 385 of 385 history, 124 of 124
negative controls, and no leaks, lost writes or system errors, with identical per-cell and per-checkpoint counts
([report](docs/benchmarks/2026-10-16-belief-ledger-n1.md)). The runner gains the `EVAL_BELIEF_LEDGER=1` hook, which
runs `gbrain beliefs enable` in each cell before any write, and the N1 runner now scrubs home and temp paths from its
receipts. Measured through `--gbrain`; the pin is unchanged. Cost: $0.

## [0.10.110] - 2026-10-16

### LHF wave 2: plan, verdicts and the attendance paraphrase gate

gbrain's second low-hanging-fruit wave (latency, retrieval and cost) shipped as gbrain v0.60.259.0 (#6822). Its plan,
the three audits it came from, both rounds of gstack autoplan reviews and the measured verdict for every item are in
[docs/plans/2026-10-15-lhf-wave-2/](docs/plans/2026-10-15-lhf-wave-2/VERDICTS.md). Against master, every shipped
performance item was parity-clean on PGLite and Postgres. A remote MCP search 30 ms from Postgres went from 1.72 s to
0.88 s at p50, and the 79-call parity run went from 6,008 to 3,580 statement round trips. The attendance paraphrase item
failed its [preregistered gate](docs/benchmarks/2026-10-16-lhf-wave-2-attendance-preregistration.md). The development
split went from 0 to 150 of 150, but 30 independently written held-out questions fired 18 of 90 runs (master 6 of 90),
against an 80% floor, so it did not ship. The held-out text is not published. N9 gains `--extra-split`, and the gate adds
a relation-aware scorer (`eval/runner/lhf-wave-2-attendance-gate.ts`) and a parser probe
(`eval/runner/parse-relational-questions.ts`). Cost: $0.

## [0.10.109] - 2026-10-15

### N14 at large pages Wave B PR 1: segmented storage (exploratory)

An exploratory, hermetic N14 run against gbrain master `7f3c9f5` (v0.60.252.0, #6787) with `pages.segmented_storage` on
and off. It cost $0. With the switch on, the 2 MB documents and the 20 MB chat are stored in segments (8, 8, 6 and 74) and
found 40 of 40 in every decile. A 1 KB append writes one tail segment and re-embeds one chunk (two for the 2 MB chat, a
4.35x ratio). The 20 MB append takes 7.1 s, against 11.9 s inline, and ingest peaks at 2.9 GB, against 4.1 GB. The stored
segments match the source byte for byte. But `get_page` and `gbrain export` refuse a segmented page with
`page_body_segmented` until PR 2, so windowed reads are 0 of 40 and the export round trip fails. The 200 MB chat is
still refused: `put_page` with `request_too_large` at 24 MiB, and the streamed import with `file_too_large` at PGLite's
128 MiB ceiling. With the switch off, the same commit reproduces Wave A. The runner gains `--config`,
`--native-ingest import`, segment storage, append-write and segment round-trip measures, polling of `write_pending`
receipts and a wait for the segmented projection (preregistration Amendments 2 and 3). The bug ledger reviews N14-2.
See the [report](docs/benchmarks/2026-10-15-n14-large-page-fidelity-wave-b1.md).

## [0.10.108] - 2026-10-15

### D9 remote `find_contradictions`: N6 holds at 0 leaks; N2's verdict carries forward

gbrain v0.60.250.0 (#6784) gives remote, source-scoped and `min_trust` callers stored contradiction findings, re-reading
each side live under the caller's read policy. N6 could not test this before, because the op returned nothing to scoped
callers and its world had no stored report. The N6 runner now seeds one (`seedContradictionReport`), built by gbrain's own
contradiction probe with an oracle judge, so the report copies every protected marker. The
[D9 report](docs/benchmarks/2026-10-15-d9-find-contradictions.md) has three N6 runs on seed 20260930:

- v0.60.250.0 (`3c16e9ba4`): 540 `find_contradictions` probes, 160 with signal, 0 leaks; the whole run passes with
  0 content and 0 existence leaks.
- master before the release (`ea93c770b`): the op was suspended, so 0 signal and 0 leaks.
- A forced probe that skips the live re-read: 288 content and 192 existence leaks, all on `find_contradictions`.

The keyless N2 arm at v0.60.250.0 offers the same 2,680 pairs as the wave 14 re-pin (`77cf8e111`), and no commit since
changes the judge or probe, so the paid compatible-pair result (4 of 51, 7.8%, under the 0.10 cap) carries forward. A
remote caller now reads 100 of N2's 190 stored findings, where it read 0 before. Spend was $0.

## [0.10.107] - 2026-10-15

### D7 Cat 41 brief scenarios: no time-saved signal; the brief stays default-off

Cat 41 gains the D7 brief scenarios: reply, meeting prep, task start and a namesake negative, on two new
program-primary worlds (seeds 20261222 and 20261226), with facts aged 72 hours or crowded out of hot memory. gbrain
wires each harness itself with `gbrain setup`, and the brief switch is off or on, plus a hooks-off pull arm. The driver
timestamps every transcript line, keeps each hook's output, and has a $0 smoke mode that sends the harness's model
calls to its fake provider. `eval/runner/cat41/brief-d7.ts` runs the smoke and the analysis (`summarizeD7`).

The [preregistration](docs/benchmarks/2026-10-15-cat41-brief-preregistration.md) was frozen on gbrain v0.60.247.0
before any spend. The run had 48 native sessions: Claude Code with Sonnet 5.5 and Opus 5.5, Codex with gpt-6.1-sol,
and a Sonnet pull arm. It reports [no time-saved signal](docs/benchmarks/2026-10-15-cat41-brief.md):

- Time to the first correct output fell 6% with the brief on (ratio 0.938, 95% interval 0.853 to 1.032), short of
  the required 20%. Turns and tool calls to it fell about 10%, while per-request provider latency was unchanged.
- Success was 15 of 15 on against 14 of 15 off. Non-inferiority fails on width (lower bound −7.6 points).
- The brief fired in every positive brief-on cell and was always complete. It made 0 false pushes and was silent in
  every negative. Hot memory carried no needed value.
- In 19 of 20 brief-off sessions, the agent pulled the same brief itself with `context_pack(counterparty)`, so the
  push saved one round trip.

Under the preregistered rule, wave 5's brief work closes at default-off. Spend was $4.46 of a new $30 ledger.

## [0.10.106] - 2026-10-15

### D6 proactive brief, development v2: no time-saved signal

The D6 redesign reruns brief-off against brief-on on the T0 carrier where hot memory cannot carry the facts. Session 1's
facts are either backdated 72 hours (aged) or buried under 40 newer, unrelated facts (crowded). Each cell records its
session-1 save path and whether hot memory held a needed fact. The primary moved to time saved (session-2 tool calls
and input tokens) with non-inferiority on success, because the plan's exit allows "task success or user time saved".
The [preregistration](docs/benchmarks/2026-10-15-proactive-brief-dev-v2-preregistration.md) was written after v1's
results, approved, and frozen at `3952fb33` on gbrain v0.60.247.0 (`47f052af`, the brief's page-edit source) before
any spend. There are six new development seeds, 20261211 and 20261213 to 20261217.

The run used Opus 5.5, Sonnet 5.5 and gpt-6.1-sol, 144 cells, and reports
[no time-saved signal](docs/benchmarks/2026-10-15-proactive-brief-dev-v2.md):

- Session-2 tool calls fell 6% with the brief on (ratio 0.940, 95% interval 0.856 to 1.032), short of the required
  20%. Session-2 input tokens fell 8% (ratio 0.918, upper bound 0.971).
- Both arms finished 72 of 72 paired tasks, so success is non-inferior at −5 points.
- Hot memory carried no needed fact in any cell. The brief fired in 72 of 72 brief-on cells, including all 10 page-only
  sessions that v1 missed, and was silent in every brief-off cell. It made 0 false pushes and had no confident-wrong
  cells.

This is development evidence only and does not decide the default. v1's verdict stands. Spend was $29.60 of a new $35
ledger.

## [0.10.105] - 2026-10-15

### Cat 40 next wave: development, preregistration and confirmation

This release adds the Cat 40 next-wave development harness, development rounds 1 to 3, the d1b gate, the frozen
preregistration (`docs/plans/2026-10-11-cat40-next-wave/PREREG.md`, with Amendment 1 and a cap note), and the
counted confirmation on four new 50,000-document worlds: public P1 and P2, and sealed S1 and S2, whose seeds stay in
owner custody. It also includes the #133 plan and its F2 frozen record.

The two generators ended up testing two different builds. On the public worlds, the build with F5 (owner-phrase
resolution) was ahead of plain files by +12.50 points [+9.17, +15.83] and ahead of the baseline by +4.00, with fewer
wrong values (−3.50, D3 passes). F5 then failed its precision ship condition on `messy-company-v1` (6 of 22 links), so
Part 1 ships without it. On the sealed worlds, where F5 resolves nothing, the build without F5 was ahead of files by
+10.67 [+7.00, +14.50]. It was level with the baseline (−1.17 [−4.33, +2.00]), and D3 fails there. Development round 3
had measured the same no-F5 configuration as level with control. The baseline is ahead of files on both generators
(+8.50 public, +11.83 sealed). The wave's gain over the baseline depends on F5 and probably doesn't transfer to real
brains. No single build ran on both generators, so no single general claim is made. Program spend was $2,863.25 of
$3,400.

The harness changes are limited to the confirmation program (`eval/runner/cat40/next-confirm.ts`,
`next_confirm_analysis.py`), the confirmation seeds, a write-tool race fix in `hard.ts`/`arms.ts` with a forced-probe
test, and the development tooling. See the
[confirmation report](docs/benchmarks/2026-10-15-cat40-next-confirm/README.md).

## [0.10.104] - 2026-10-15

### N14 large-page fidelity after large pages Wave A

The N14 rerun against gbrain master `44eb049` (v0.60.242.0) is hermetic and cost $0. Each 2 MB document and the 20 MB chat is
stored as one page and found 40 of 40 in every decile (0 of 40 at the baseline). Windowed reads around a hit are
correct 40 of 40, the largest 20,871 bytes. Export round trips are exact, and a 1 KB append re-embeds one chunk (1.87
to 2.87 times the appended text, under the preregistered 3x). An older brain's skipped page comes back with
`reindex --oversized`. Of the preregistered rules, Wave A passes all measured here except the egress contract: a trusted
local default `get_page` is still the full page by design, while the agent-facing default read is 23.6 to 35.6 KB.
Pages over 24 MiB are refused, now with `request_too_large` (bug N14-4 fixed), and appends still rewrite the whole
page: both wait for Wave B. Preregistration Amendment 1 adds the upgrade-path case and the agent-facing read. The bug
ledger closes N14-1 and N14-3, fixes N14-4 and narrows N14-2. See the
[Wave A report](docs/benchmarks/2026-10-15-n14-large-page-fidelity-wave-a.md).

## [0.10.103] - 2026-10-14

### D6 proactive brief, development phase: no improvement signal

Cat 40 family P gains the proactive-brief arms. The T0 runner takes `--arms brief-off,brief-on`. Brief-on sets
`context.proactive_brief` after every restore. The paid-arm guard halts the run on any brief in a brief-off cell, and
paid brief cells need `--preregistration`. `eval/runner/t0/brief.ts` reads the brief block, classifies each pushed item
against the gold and summarizes the preregistered primary and diagnostics. There are six new development seeds,
20261201 to 20261206, and a registry row `proactive-brief` (D6).

The [preregistration](docs/benchmarks/2026-10-14-proactive-brief-dev-preregistration.md) was frozen and pushed before
any spend. The run used gbrain v0.60.240.0 with Opus 5.5, Sonnet 5.5 and gpt-6.1-sol, 144 cells, and reports
[no improvement signal](docs/benchmarks/2026-10-14-proactive-brief-dev.md):

- Both arms finished 70/72 paired tasks: a difference of 0 points, 95% interval −5.5 to +5.5. Two of the four
  discordant pairs were provider errors.
- The guard check fails: the brief missed in 14 of 72 brief-on cells. Each miss was a Sonnet session that updated
  pages without calling `remember`, which left the brief no fact to push.
- The brief pushed one item per session, 397 characters at most, with 0 false pushes and no rise in confident-wrong
  answers.

This is development evidence only and does not decide the default. Spend was $27.85 of a new $45 ledger.

## [0.10.102] - 2026-10-14

### D5 brief parameters: the re-smoke passes

After gbrain #6708 fixed `list_write_conflicts`, the D5 brief Cat 40 smoke ran again under a dated
[Amendment 1](docs/benchmarks/2026-10-14-d5-brief-smoke-amendment-1.md). It compared master `3961bf16` (v0.60.232.0)
with gbrain #6703's head `f127b1b5`, using the same rules, tasks, models and arm.

It passes every preregistered check:

- Success was 29/30 on master and 28/30 on the head, within R1. Sol lost B01 and F01 and gained F02, and none of those
  cells used a brief parameter.
- Tool calls were at or below master for every model.
- No cell passed `counterparty` or `intent`.
- There were 0 output leaks and 0 unsafe writes.
- N6 found 0 findings of any kind on either build.

Spend was $6.78 of a new $10 ledger. See the [re-smoke verdict](docs/benchmarks/2026-10-14-d5-brief-smoke/resmoke-1/VERDICT.md).
The first run's verdict stands for its builds.

### The Cat 40 runner scrubs what it writes

Every file the Cat 40 runner writes under `--out` now goes through `scrubMachinePaths`. That covers
`experiment.json`, the receipt, results, attempts, transcripts, judge requests, served instructions and tools, and
`run.log`. The gbrain checkout is recorded as `gbrain@<sha>`, the slot root as `<slots>`, and other paths
repo-relative. A resume still binds to an `experiment.json` written before this change. The re-smoke record is the
first written this way, with no hand edits.

## [0.10.101] - 2026-10-14

### D5 brief parameters: Cat 40 smoke on gbrain #6703

gbrain #6703 adds `counterparty` and `intent` to `context_pack`. A preregistered Cat 40 smoke compared master
`14ea3e2e` with the PR head `e6575894` on Opus 5.5, Sonnet 5.5 and gpt-6.1-sol (10 tasks per model per build, callable
`full`, advertised `starter`). Success was 29/30 on master and 30/30 on the head. Tool calls stayed within the frozen
limit for every model, and no cell passed `counterparty` or `intent`.

An N6 fuzz with a new `counterparty` variant found 0 leaks in `context_pack`'s 540 probes, including the pulled brief.
The frozen verdict is "regresses, on L1 only". Both builds show the same 4 existence findings in
`list_write_conflicts` (#6643, already on master), where the op echoes a foreign `source_id` and returns no rows.

Spend was $6.78 of a new $10 ledger. See the [summary](docs/benchmarks/2026-10-14-d5-brief-smoke.md) and the
[verdict](docs/benchmarks/2026-10-14-d5-brief-smoke/VERDICT.md).

### Machine paths in committed receipts

The D5 record's receipts and experiment files now name builds as `gbrain@<sha>`, slot roots as `<slots>/…` and the
ledger as `.budget/d5-brief-smoke.sqlite`. The receipt machine-path test also now rejects Capy checkout and scratch
paths (`/workspace/…`, `~/.capy/…`, `$HOME/.capy/…`), which home scrubbing leaves in a form the old pattern accepted.
The 404 earlier receipts that contain them are frozen by hash in
`test/eval/fixtures/historical-capy-local-paths.json`.

## [0.10.100] - 2026-10-14

### N14 large-page fidelity: preregistered category and master baseline

New category N14 `large-page-fidelity` asks whether an agent can find and read what's deep inside one very large
document, and whether keeping it up to date stays cheap. The preregistration landed before any counted run. On gbrain
master `c71fe74` (v0.60.225.0), hermetic and at $0, each 2 MB document is stored but unsearchable (keyword recall@10
0 of 120 needles, all present in the stored body), `get_page` returns 1.5 to 2.0 MB, a 20 MB write is refused and a
200 MB write gets a retryable `queue_capacity` it can never pass (bug N14-4). The managed-parts arm (hub plus day
pages) finds 40 of 40 needles in every decile at 2, 20 and 200 MB, but a 1 KB append re-embeds 2.1 to 11.8 times the
appended text. The native arm reports "capability absent" until gbrain ships large-page reads. See the
[baseline report](docs/benchmarks/2026-10-14-n14-large-page-fidelity-baseline.md). Receipts now record a `--gbrain`
overlay as `gbrain@<ref>`, never a checkout path.

## [0.10.99] - 2026-10-14

### Query expansion latency: no expansion on `tokenmax` keeps quality at a ninth of the latency

GBRA-94 compared gbrain's `query` expansion setups on 300 LongMemEval-S questions, with embeddings and the reranker
frozen at the proxy so that only expansion varied ([preregistration and results](docs/benchmarks/2026-10-14-expansion-latency-preregistration.md)).

- **No expansion passes the preregistered rule and is fastest:** strict recall@10 299 → 298 (the reference's own re-run
  also scored 298), strict@5 287 → 285, nDCG@10 +0.0008, and end-to-end query time 2,022 → 227 ms p50 (2,292 → 384 ms
  p95). No expanding arm answered a question that the no-expansion arm missed.
- **Faster expansion models don't close the gap.** `claude-haiku-5-5` is 7% faster at p50 and 6x cheaper, but slower at
  p95. `gpt-6-luna` and `gemini-3.8-flash` are slower than Haiku 4.5 at their default reasoning, and Gemini fails nDCG
  on its 90-question screen.
- **Skipping expansion on pasted passages (≥30 words)** changes no score; a short-keyword rule fires on 1 query on this
  set.
- Spend about $4.71 of a $5 cap. This recommends a setting; it does not change gbrain's default.
- **Test flake fix:** the Cat 40 Hard 50k ledger test (`test/eval/cat40-hard.test.ts`) generates two 50k ledgers per
  seed, CPU-bound, and timed out at bun's 5 s default on a busy CI runner (5.6 s). It now has a 60 s test timeout, like
  the file's other heavy test; no assertion changed. Measured on a 4 vCPU cloud machine, Bun 1.4.3, one run each: 3.9 s
  idle; pinned to one CPU shared with two busy loops, it timed out at 5 s before the change and passed in 10.4 s after.

## [0.10.98] - 2026-10-14

### F5 owner-phrase precision on messy-company-v1: FAIL

gbrain's F5 owner-phrase linking at gbrain `4e10136b` derived 6 links across both splits of messy-company-v1. All 6
were correct, but 6 is below the 22-link minimum, and the Wilson 95% lower bound of 0.610 is below the 0.85 bar, so
the ship condition fails. Recall was 2 of 66 should-link phrases on dev and 4 of 58 on held-out, with 0 links on
should-not-link rows. The [run record](docs/benchmarks/2026-10-14-f5-messy-company/README.md) has the decision rule
(sha256 `6ca46ba4…0b11`), the scores and the scripts as run. The dataset's [USES.md](eval/data/messy-company-v1/USES.md)
now lists the run and records that the owner-phrases held-out split has been used once.

## [0.10.97] - 2026-10-14

### messy-company-v1: a frozen messy-company dataset with gold for 9 lanes

New reusable dataset [`eval/data/messy-company-v1`](eval/data/messy-company-v1/README.md): a fictional company
knowledge base of 226 pages (118 dev, 108 held-out, split by account cluster) with gold labels for owner phrases,
entity mentions, aliases, ownership windows, governing records, document status, timelines, changes and agent tasks.
`gpt-6.1-sol` and `gemini-4-argon` wrote the pages, each checked by the other model. 91 of 1,740 labeled items
disagreed (5.2%), and every disagreement was adjudicated by reading the page. Gold comes from the world plan's oracle,
never from a model. `validate-data` now fails if any data file drifts from the frozen manifest (dataset hash
`4a6bd099…4568`). It adds a loader, nine scorers and tests. Model spend was $4.45.

## [0.10.96] - 2026-10-14

### Cat 41 fifth-run report: reading times corrected

The [fifth setup report](docs/benchmarks/2026-10-14-cat41-setup-run5.md) said C r1 and C r2 spent 26.2 and 15.0 s
reading the install guide, against 4.5 and 4.6 s in the fourth run. Those numbers came from tables built two
different ways. Measured the same way, the guide reads took 14.4, 16.9 and 10.2 s against 14.5, 6.9 and 8.2 s. Only C
r2 read for longer, after its own `ls` exited 2 and cut its first fetch short. The report has a dated correction note
and a rebuilt "Where the time went" table. A new descriptive appendix gives the C runs' path through gbrain's docs,
and a phase split of the wired-recall runs against the fourth run. No verdict, score or results artifact changed.

## [0.10.95] - 2026-10-14

### Cat 41 setup, fifth run: first push met on v0.60.219.0

The fourth run's preregistered design, unchanged except the gbrain version (scorer `cat41-score-v8`,
[preregistration](docs/benchmarks/2026-10-14-cat41-setup-run5-preregistration.md) at `b2e32ccb`, approved by GBRA-40
before any paid cell). On v0.60.219.0, with `claude-opus-5-5`, 3 runs per cell and the frozen targets:
- First push: met, 3/3. The SessionStart hook printed the preference into every fresh session, and no agent also
  saved it to Claude Code's own memory.
- Wired recall: missed, 60.2 s against 60 s.
- Consent: met, 0 provider requests.
- Faster setup: missed, 2.8% (the same on reading).

No `setup` run ran `gbrain apply-migrations` by hand, and a positional `gbrain recall "<question>"` returned the saved
fact in all 3 D runs. The fourth run's verdicts stand. $6.56 of a $10 ledger cap
([result](docs/benchmarks/2026-10-14-cat41-setup-run5.md)).

## [0.10.94] - 2026-10-13

### Vector side alongside the keyword arms: about 150 ms faster per search on a 20,000-page Postgres brain

gbrain v0.60.214.0 (gbrain#6641) starts the query embed and expansion with the keyword arms instead of after them
([report](docs/benchmarks/2026-10-13-vector-side-early.md)). Median warm `search` went from 578 / 572 ms to
424 / 402 ms and `query` from 578 / 548 ms to 448 / 428 ms on a 20,000-page Postgres brain with Voyage. On a 400-page
PGLite brain the saving is only the 13 to 15 ms the keyword arms take. Results are unchanged: the bench digests match
master, and with stub providers on the 20k brain all 80 result lists match. About $0.40 in provider calls.

## [0.10.93] - 2026-10-13

### Reranker settings addendum: rerank-3-lite at the shipped shape cuts rerank cost 60% with no loss

GBRA-86 re-ran the frozen LongMemEval-S candidate lists (300 questions) under Voyage `rerank-3` and `rerank-3-lite`,
with a fresh reference run and per-query reranker latency ([addendum](docs/benchmarks/2026-10-13-rerank3-addendum-preregistration.md)).

- **`rerank-3-lite`, 50 candidates × 1,400 tokens, passes the preregistered rule:** strict recall@10 299 → 298,
  strict@5 288 → 289, nDCG@10 −0.0012, and rerank cost $1.51 → $0.60 per 1,000 queries (−60%). Reranker latency is
  about the same (p50 232 → 251 ms, p95 596 → 604 ms).
- **`rerank-3` at the same shape** passes at today's price and has the best strict@5 (291).
- **Cutting candidates to 25 or 15** takes 8–17% off p50 latency but loses 3–5 questions on strict@10 with either
  model, so it fails, as in 0.10.84.
- **The reference reproduced:** fresh `rerank-2.5` calls jittered scores by up to 0.003 and flipped no question.
- Spend about $3.74 of a $5 cap. This recommends a setting; it does not change gbrain's default.

## [0.10.92] - 2026-10-13

### Receipt source-tree hash reads only changed files

The intermittent 2-failure run of the receipts tests (`round-trips atomically` timed out, then `writeReceipt stores
the executed source tree` saw `dirty: null`) came from `sourceTreeIdentity`. The first receipt in each process
hashed every byte of the evals tree, about 1.7 GB of committed artifacts: 1.4 s warm, 2.3 s cold and over 5 s under
load on a 4-core machine, inside a test with Bun's 5 s timeout. A timeout during `git status` also left `dirty: null`
cached for the rest of the process.

- The hash now takes each file's blob id from git's index when `git status` reports the file unchanged, and reads
  and hashes (as a git blob) only changed and untracked files: 0.1 to 0.4 s warm, 0.6 to 0.7 s cold under load.
  For the evals tree and for clones with modified, untracked, deleted, staged, renamed, touched and copied files,
  the result matched a full read of every file.
- The field is versioned. New receipts write `execution.source_tree.scheme: "git-index-blob-v1"` next to `sha256`,
  which is sha256 over (name, git blob id). Receipts written before v0.10.92 have no `scheme`; readers
  (`sourceTreeScheme`) treat them as `legacy-full-read`, sha256 over (name, size, bytes). The validator accepts
  `git-index-blob-v1` or no scheme and rejects anything else. Hashes from the two schemes are not comparable, and
  nothing in the repository compares them. A test pins both: a new receipt carries the scheme, and a legacy receipt
  without one still validates and loads.
- A failed or interrupted git call returns an identity with an error and is no longer cached. A new test makes
  `git status` fail once and checks that the next call hashes the tree.

No assertion or timeout was loosened. A forced probe (cold page cache plus six CPU hogs, the targeted receipts
command, default timeout) failed all 6 trials before the fix and passed all 9 after.

## [0.10.91] - 2026-10-13

### Cat 41 setup, fourth run: push delivers a preference; first push 1/3

A new preregistration, written after the v0.60.208.0 results and approved by Garry, made three changes (scorer
`cat41-score-v8`): a world-visible preference ("I take my coffee black, with a pinch of cardamom") as the first-push
item, any unambiguous form of the expected date, and an agent's save-and-recall smoke fact counted as its exempt
install check. On v0.60.208.0, with `claude-opus-5-5`, 3 runs per cell and the frozen targets:
- First push: missed. The SessionStart hook printed the preference into all 3 fresh sessions, but the target was met
  in 1 of 3 runs, because two agents also saved the preference to Claude Code's own memory.
- Wired recall: met, 55.5 s.
- Consent: met, 0 provider requests.
- Faster setup: missed, 20.7% (18.4% on reading).

$7.58 of a $10 ledger cap ([result](docs/benchmarks/2026-10-13-cat41-setup-run4.md),
[preregistration](docs/benchmarks/2026-10-13-cat41-setup-run4-preregistration.md)).

## [0.10.90] - 2026-10-13

### Low-hanging fruit plan: published with its outcome

[The plan](docs/plans/2026-10-11-low-hanging-fruit/PLAN.md) and its autoplan review record (CEO, DX and Eng phases,
each with a native Claude Opus 5.5 and an outside GPT-6 Astra reviewer) are published, approved by Garry on
2026-10-12 and closed on 2026-10-13. Items 0, 1b and 2 to 5 shipped in gbrain v0.60.178.0, v0.60.188.0 and
v0.60.205.0. The `balanced` new-install default did not ship because its Cat 40 gate was inconclusive. The measured
verdicts are in the [wave report](docs/benchmarks/2026-10-12-lhf-wave.md).

## [0.10.89] - 2026-10-13

### Cat 41 setup on gbrain v0.60.208.0: wired recall and consent met, first push missed

The third preregistered measurement of `gbrain setup claude-code` ran on the published v0.60.208.0 (`febbd4ebc`, #6612),
with `claude-opus-5-5` on Claude Code, 3 runs per cell and the second run's frozen targets and scorer.
- Wired recall: 54.3 s mean, 3/3 (met).
- Consent: 0 provider requests in each of 3 runs, `GET /v1/models` included (met).
- First push: 0/3 (missed). All three agents saved the locker code as a private fact, which push never carries.
- Faster setup: missed as scored (C 1/3, after a correct day-first date and an install test fact failed the frozen
  rules); 28.1% faster on reading.

The runner's preflight cost estimate now counts only runs still to do (preregistration Amendment 1); no measurement
changed. $7.13 of a $10 ledger cap ([result](docs/benchmarks/2026-10-13-cat41-setup-v208.md),
[preregistration](docs/benchmarks/2026-10-13-cat41-setup-v208-preregistration.md)).

## [0.10.88] - 2026-10-13

### W1 guidance smoke (A12g): fails, guidance stays parked

A preregistered one-shot smoke installed the gbrain plugin natively in Claude Code from gbrain `d5a86e4f8` (master
`148b74d14` plus the `recall` `question` guidance) and ran A12's prompt and MCP setup in 5 fresh sessions per model.
Opus 5.5 passed 2 of 5 and Fable 5.1 passed 5 of 5; the rule needs both at 4 of 5, so the guidance stays parked. No
session invoked a skill, though `brain-ops` and `query` were listed in every one. All 30 answers were correct. $3.43, run
once, none replaced ([result](docs/benchmarks/2026-10-13-w1-guidance-smoke.md),
[preregistration](docs/benchmarks/2026-10-13-w1-guidance-smoke-preregistration.md)).

## [0.10.87] - 2026-10-13

### Low-hanging-fruit wave item 5: per-stage search timings change no results

gbrain v0.60.205.0 (gbrain#6601) reports per-stage timings in `_meta.retrieval.timings` and `--explain`. On the
keyless 400-page refactor-wave-1 bench, all 40 result digests match master before the merge and no time went
unclaimed by a stage (`other_ms` 0 on every response); added to the
[wave report](docs/benchmarks/2026-10-12-lhf-wave.md#item-5-per-stage-search-timings-no-paid-run) with receipts. No
paid run.

## [0.10.86] - 2026-10-13

### Cat 41 setup re-measure on gbrain v0.60.203.0: three of four targets still missed

The preregistered re-measure of `gbrain setup claude-code` on gbrain v0.60.203.0 (`449483cc7`, with gbrain#6562 and
#6572), scorer v7, Opus 5.5 on Claude Code, n = 3 per cell, against the same frozen targets
([report](docs/benchmarks/2026-10-13-cat41-setup-remeasure.md); Amendment 1 pushed before the first paid cell).

- **Wired recall missed:** 3/3 correct, 67.8 s mean against 60 s (first run 83.8 s); no install session ended on a
  question.
- **First push missed, 0/3:** two agents saved the item with `gbrain capture` (a page) because `remember` is missing
  from `gbrain --help`; in the third the fact was saved and the SessionStart hook still printed nothing.
- **Faster setup met as scored, not on reading:** 26.5% lower median than by hand as scored; 19% on reading, because
  the frozen date rule rejected one correct by-hand answer written day-first ("14 November 2026"). The claim is not
  made.
- **Consent missed:** 2 of 3 runs sent an unbilled `GET /v1/models` from a `gbrain doctor` run before setup recorded
  the provider decline; doctor runs after the decline sent nothing.
- Descriptive cell F (the comparator's own prompt): 56.2 s mean; all three agents chose `setup` unprompted. Spend
  $6.65 of a $25 cap.

## [0.10.85] - 2026-10-13

### Memory proof wave 2: question-ranked combined recall passes its gates; adaptive W5 ships on at 1.50

Wave 2 confirmed gbrain's question-ranked combined lane (`combined-v2`) at gbrain `71b6d85`, the head of #6445
([results](docs/benchmarks/2026-10-13-memory-proof-wave-2-results.md), [preregistration](docs/benchmarks/2026-10-10-memory-proof-wave-2-preregistration.md)
and [addenda](docs/benchmarks/2026-10-10-memory-proof-wave-2-preregistration-addenda.md)).

- **Gate 1, LongMemEval-S (400 questions):** +14.00 points over the old combined lane (lower bound +10.96) and
  non-inferior to pages alone (+2.75, lower bound −0.87 against −2).
- **Gates 2 and 3, 72 BEAM conversations:** +1.62 over the old combined lane [+0.49, +2.79], and +3.97 over the
  memory-bank server it was compared against [+2.63, +5.33], at the same 8,000-token budget.
- **Adaptive W5 passes at factor 1.50** (−0.25 points pooled, [−1.00, +0.49]; no question kind below −3), so the
  default flips on. The factor was set by an amendment after the dev re-tune, recorded beside the result.
- **Cost per correct answer** is 0.750× the comparator's at R = 20 [0.727, 0.773]. Gate 4 (W3) failed under A15,
  which changes W3's ship form only. LoCoMo10 was not run.
- Confirmation spend $398.04; wave 2 $591.35 in all, before A15's own spend.

## [0.10.84] - 2026-10-13

### Reranker settings on LongMemEval-S: no cheaper setting holds recall, keep the default

GBRA-86 reranked frozen candidate lists for 300 stratified LongMemEval-S questions under 18 cheaper settings and the
shipped one (50 candidates × 1,400 tokens × `rerank-2.5`), through the pinned `gbrain-defaults` shim at gbrain master
`0832f9fe` ([preregistration and results](docs/benchmarks/2026-10-12-rerank-settings-preregistration.md)).

- **No cell passes the preregistered rule.** Every 25-candidate cell loses 3 questions on strict recall@10 (the rule
  allows 2) and none gains; 15 and 10 candidates lose 5 to 6, mostly temporal-reasoning.
- **Nearest misses:** 25×1400 `rerank-2.5` would halve the rerank cost (−3 strict@10, nDCG +0.0008); 25×512
  `rerank-2.5-lite` would cut it 83% (−3 strict@10, −8 strict@5).
- **A 768-token document cap saves 1%:** conversation chunks are mostly shorter than that.
- Clean reads 300 of 300 in every cell; spend about $6.33 of an $8 cap.

## [0.10.83] - 2026-10-12

### BEAM-1M S1: the harness reranks by default; the diverse pool and wider reading stay off

Wave 3's S1 measured the three fixes the BEAM-1M failure analysis ranked, on the BEAM-1M dev split with Opus 5.5,
Sonnet 5.5 and gpt-6.1-sol ([report](docs/benchmarks/2026-10-12-beam-1m-s1-fixes.md), preregistered with two
amendments).

- **The memory-qa harness reranks by default and fails closed** (`RERANKER_INACTIVE`) when a query is not reranked.
  At gbrain master that raises strict recall at 5 from 46 to 55 of 198 (+4.5 points, [1.5, 8.1]). This is a harness
  change, not a product change: BEAM-1M numbers from the old harness (reranker off) are not directly comparable.
- **`search.diverse_pool_depth=100`** (gbrain#6568, shipped off): strict recall at 10 +3.5 [0.0, 6.6], answers within
  ±0.4 points per reader. Two of three preregistered flip rules fail, so the default stays off.
- **Reading 10 turn groups instead of 5:** answers +2.0 [-0.7, 4.7] for gpt-6.1-sol, with abstention down from 63.6%
  to 43.2%; the default stays 5.
- **Readers on identical evidence:** Opus 5.5 69.7%, Sonnet 5.5 68.1%, gpt-6.1-sol 66.7%, not distinguished; no-memory
  floors 30.0%, 32.0% and 28.6%.
- Spend $55.45 of a $60 cap.

## [0.10.82] - 2026-10-12

### Cat 41: the scripted user answers both install arms alike; setup re-measure preregistered

- **Scorer `cat41-score-v7`.** The October 12 setup TTHW's scripted user replied to the by-hand arm's closing question
  and missed the setup arm's wording, so the arms got unequal help. v7 sends one fixed reply ("Use the defaults you
  recommend and go ahead.") whenever an agent's turn closes by asking for input or gbrain is not registered yet, at
  most 3 per run, in every install arm; counts closing and unanswered closing questions; detects `gbrain setup`
  through any gbrain launcher; and, in the consent-negative scenario, counts any provider request, the unbilled model
  list included.
- **Re-score beside the published report.** The #136 report stands as published. Re-scored under v7, the setup arm
  has 3 unanswered closing questions (interventions 3 by hand and 3 with setup, where v6 counted 3 and 0; the
  faster-setup rule is still met on those transcripts) and every consent run has 1 violation. Descriptive only.
- **Re-measure preregistered** ([preregistration](docs/benchmarks/2026-10-12-cat41-setup-remeasure-preregistration.md)):
  the same frozen targets on a gbrain release containing gbrain#6562 and gbrain#6572, Opus 5.5 on Claude Code, n = 3
  per cell, a new $25 ledger. Paid cells wait for that release and an amendment naming its commit.
- **Runner errors.** Nineteen eval runners print an error's message before its stack: under load Bun sometimes printed
  the stack without the message line (12 of 240 runs before, 0 of 480 after).

## [0.10.81] - 2026-10-12

### Low-hanging-fruit wave paid gates: `query` expansion follows the mode; `balanced` stays opt-in

The paid gates of the low-hanging-fruit plan (#134), run at gbrain `f77f1418c` under the
[preregistration](docs/benchmarks/2026-10-12-lhf-wave-preregistration.md)
([report](docs/benchmarks/2026-10-12-lhf-wave.md)).

- **Item 1b passes.** On `balanced`, `query` without expansion answered 451 of 470 LongMemEval-S questions in strict
  `recall_all@5`, against 448 with expansion (+5/−2, lower bound −0.21 points). Operation latency p50 fell from
  2,216 ms to 370 ms. gbrain's `query` now expands only when the search mode says so.
- **Item 1's default flip does not ship.** `balanced` tied `tokenmax` on LongMemEval-S, 451 vs 451 for both `search`
  and `query` with expansion off, so both comparisons passed. The Cat 40 Hard world M rerank-pool replay was
  inconclusive: gold hit@5 37.0% under a 25-row pool against 37.9% under 50 over 966 calls (−0.93 points, lower bound
  −1.55, needs above −1.0). New installs with a chat key are still recommended `tokenmax`.
- **Tooling.** The via-operation LongMemEval driver, its analysis script with unit tests, the arm runner and the Cat 40
  rerank-pool replay runner. Spend $13.64 of a $30 cap.

## [0.10.80] - 2026-10-12

### Cat 41: time to a working memory with `gbrain setup claude-code`

The wave 2 measurement of `gbrain setup claude-code` on gbrain v0.60.184.0 (`a618302c9`), with real Claude Code
sessions on Opus 5.5, three runs per cell, against targets frozen before any paid session
([report](docs/benchmarks/2026-10-12-cat41-setup-tthw.md),
[preregistration](docs/benchmarks/2026-10-12-cat41-setup-tthw-preregistration.md)).

- **Wired recall missed:** 3/3 correct, 83.8 s mean against the 60 s target (the documented path on v0.60.130.0 was
  98.8 s).
- **First push missed, 0/3:** the SessionStart hook prints nothing while Claude Code is still starting gbrain's
  server, so no fresh session saw the remembered item without a tool call.
- **Faster-setup threshold met as scored:** 35% lower median than the by-hand path on the same release. Only the
  by-hand runs got a scripted reply; without that session the gap is 23%, under the 25% threshold. Both are reported.
- **Consent negatives not met as written:** no capture, no unrequested fact write and no paid request, but every run's
  `gbrain doctor` sent one unbilled `GET /v1/models` with the user's key.
- **Harness:** five named-only Claude Code scenarios (the release-gate `all` set is unchanged), scorer v6 (re-scoring
  the published re-baseline gives identical scores) and a recorded `--preregistration` attestation. Spend $8.37 of a
  $25 cap.

## [0.10.79] - 2026-10-12

### Cat 40 warm boot waits for gbrain's persistence drain; D2/D4 smoke records

- **Harness fix.** gbrain answers tool calls while it is still draining queued persistence effects. The Cat 40 warm
  boot treated the first answer as the end of the drain, stopped the server and snapshotted the slot: one master slot
  was saved with 5,081 effects still queued. `eval/runner/cat40/gbrain-arm.ts` now holds the server until gbrain
  reports no drain in progress; the rebuilt slot has 0 queued.
- **D2/D4 smoke** ([verdict](docs/benchmarks/2026-10-12-d2d4-smoke/VERDICT.md), preregistered with one amendment
  written before any cell). D2's `hidden_tool_content` notice passes: gpt-6.1-sol 10/10 on the branch against 1/10 on
  master, Opus 5.5 and Sonnet 5.5 10/10 (all at the ceiling, so the smoke cannot rank them), 0 leaks, 0 unsafe writes,
  0 `unknown_tool` answers after a notice. D4's `grant_blocked_operations` is not exercised by Cat 40's stdio arm, as
  preregistered. Spend $3.30 of an $8 cap.

## [0.10.78] - 2026-10-12

### Retire the Cat 40 v1 success headline

The README's Cat 40 row reported 95.6% success for gbrain and for plain files on five frontier models. gbrain ran
without its reranker in all 500 of those cells (gbrain-evals #110), and the world is at its ceiling, so a rerun could
only confirm parity. The claim is retired without a rerun.

- **Kept:** the permission result, 0 of 100 finance-only leaks into the agent's context, which does not depend on
  reranking.
- **Retired:** the frontier tie and the older six-model lead (75.7% against 72.8%), on the README and as the current
  reading of the [Cat 40 report](docs/benchmarks/2026-10-02-model-ladder.md#retired-2026-10-12). Its numbers stay as
  measured.
- **Replaced by:** a README row for the [Cat 40 Hard confirmation](docs/benchmarks/2026-10-10-model-ladder-hard-confirmation.md),
  where gbrain is ahead of plain files by +7.7 points on a fresh world and +13.0 on a sealed one with reranking
  verified.

## [0.10.77] - 2026-10-11

### T0b sealed confirmation: 10x fewer end-to-end memory failures than v0.60.106.0

The custodian-sealed run preregistered in T0b amendment 5 compares the shipped stack, gbrain v0.60.174.0
(`0df9f2ee7`), with the frozen v0.60.106.0 (`7aa2caa0`) on 32 personas minted on the maintainer's Mac
([report](docs/benchmarks/2026-10-11-t0b-sealed-confirmation.md)).

- **Verdict `10x` under `t0b-score-v2`.** The stack fails 5 of 576 runs and the frozen release fails 271 (failure
  ratio 0.020, 95% interval 0.006 to 0.045). Opus 5.5 goes from 142 to 0, Sonnet 5.5 from 124 to 5, and gpt-6.1-sol
  from 5 to 0, near its ceiling and inconclusive on its own.
- **Under `t0b-score-v1` the verdict is `improvement`** (273 to 13, factor 20, interval 0.019 to 0.101).
- **Validity held.** Both mutants were detected in 144 of 144 runs, every cell was scored, and the stack stayed inside
  the resource envelope for every reader.
- **Cost.** The sealed ledger committed $232.01 of its $265 cap; the round stands at $370.12 of the approved $420.
- **Records are aggregates and receipts only.** Per-cell scores, receipts, cost records, paired statistics and status
  logs are committed under `docs/benchmarks/2026-10-08-program-primary-hard/sealed-confirmation/`. No world file,
  seed, sealed documents, task text or transcripts are.

## [0.10.76] - 2026-10-11

### Re-pin to gbrain v0.60.169.0 (`77cf8e111`)

gbrain-evals installs gbrain release v0.60.169.0, master `77cf8e1116e9af67c1983adcbb3223b96f0991a5` (was `8a3eedeac`,
v0.60.126.0, 43 first-parent merges earlier), after a preregistered keyless regression check on paired Ubicloud VMs
([report](docs/benchmarks/2026-10-11-wave14-repin.md), [preregistration](docs/benchmarks/2026-10-11-wave14-repin-preregistration.md)
with four amendments). The keyless runs cost $0 of provider spend and the paid N2 judge arm cost $7.07.

- **No gbrain regression.** All 34 offline-tier categories pass at `77cf8e111`. Full N1 and N5 pass on PGLite and
  Postgres through every interface. N6 on Postgres over HTTP passes with 155 of 155 cells and 0 leaks, and N6 and N8
  pass attested. Every ledger repro, every preregistered check and the memory trust repros 37-1, 37-2 and 37-5 pass.
- **Memory trust gates.** `eval/registry.ts` drops the hold on Cats 37 to 39. They fail at `8a3eedeac`, which
  predates the feature, and pass every keyless contract at `77cf8e111`.
- **The counted pair's two rule breaks were not gbrain.** N6 on Postgres lost `recall` coverage at the new pin (153
  of 155) through harness defect N6-5. Cat 7 ran 1.3 to 2.7 times slower on every operation, `putPage` included,
  because of the after VM's host. Two fresh hosts each running both pins (amendment 3) show N6 complete at both pins,
  no Cat 7 operation more than 25% slower on both hosts, and the Cat7-1 repro passing at both pins. Cat7-1 stays
  open: `get_timeline` p50 at 1,000 pages is 0.075 to 0.078 ms against the 0.056 ms closure bar. `traverse_paths_d1`
  at 1,000 pages ran 20% to 30% slower in three pairings; it is below the confirmed-regression rule and recorded as
  the operation to watch.
- **Four harness fixes, each with a test, none changing a result at the old pin.**
  - N6 decodes `delta`'s base64 cursors before masking them (N6-4).
  - Cat 39 reads a fact row's page from `page_slug` (39-8, found when #6066's query facts arm returned fact rows).
  - N6 gives an optional `question` its own variant without `include_expired` and `supersessions`, which `recall`
    refuses alongside it (N6-5).
  - The operator-wave check `edit-page-diff-order` reads the `edit_page` receipt block and ignores appended notice
    blocks.
- **A flaky harness test made deterministic.** `test_facts_extraction_and_lanes` (`eval/harness-provider/`) stores
  one identical stub fact from five extraction windows running eight at a time. gbrain keeps the first insert, so the
  conversation that owns the fact depended on timing. It failed on one core at both pins and in four of seven CI
  runs on this branch. The test now extracts one window at a time with `d-a1` first, and it passes on one core at
  both pins.
- **Pin-following updates.** N12 renders gbrain's new `plain-role-no-time` pattern (29 of 29 formats). Four tests
  that assumed the old pin's behaviour were updated (`tool-bridge`, `pglite-snapshot`, `cat38-state-resolution`,
  `budgeted-delivery-h1`). The VM scripts for this check live in `docs/benchmarks/2026-10-11-wave14-repin/vm/`.
- **Docs.** README, `docs/README.md`, `docs/settings.md`, `docs/comparison-systems.md`, `docs/retrieval-lessons.md`,
  `eval/README.md` and `eval/CONTRIBUTING.md` name the new pin. README moves the rows rerun here to `77cf8e111` and
  adds the features the old pin predated, each on evidence measured inside the new pin's history: memory trust
  labels, the verbatim-quote probe, scoped vector search and the matched BEAM comparison.
- **Paid N2 judge arm at the new pin (approved, $7.07 of a $30 cap).** The judge (`claude-haiku-4-5-20251001`, prompt
  version 4, the same inputs to the token as the published run at `48ed5e8`) called 146 of 150 planted conflicts
  contradictions, against 149. It flagged 0 of 40 dated changes and 4 of 51 compatible pairs (6 of 51 before), so all
  three of the report's decision rules hold. The three lost conflicts are sampling variation (exact McNemar p =
  0.25). README's N2 row moves to `77cf8e111` with 146 of 150. 2,774 requests went through the budget ledger, all
  reconciled to provider usage, none refused.
- **Recorded commits stay.** The sealed MPW (`d7467d1cf`), H1 (`8a3eedeac`), Q1 (`f05943e6`, `7aa2caa0`) and Cat 40
  runs keep the commits they recorded. The report lists every place that reads the installed pin, including the Q1
  campaign custody hash, which covers `package.json` and `bun.lock`.

## [0.10.75] - 2026-10-11

### Cat 40 Hard fix wave: plan, development record, preregistration and results

The records behind the October 10 confirmation (released in 0.10.74) move from the plan branch to main, under [docs/plans/2026-10-07-cat40-hard-fix/](docs/plans/2026-10-07-cat40-hard-fix/). No paid call ran for this release.

- **[PLAN.md](docs/plans/2026-10-07-cat40-hard-fix/PLAN.md)** and **[DEV-RECORD.md](docs/plans/2026-10-07-cat40-hard-fix/DEV-RECORD.md):** the fix wave's plan and its development rounds on the calibration world, with the root-cause scripts `rca.py` to `rca4.py`. The development record now carries the alias precision check (2026-10-11): on the owner's real brain the anchored rule was right on 25 of 25 aliases, and on 890 public Wikipedia articles on 20 of 25. Garry Tan accepted it with multi-word captures on. It also records that gbrain #6271 merged as v0.60.174.0 (master `0df9f2ee7`), whose build derives identically to the confirmed `3e4ff61ce` on worlds M and S, the calibration world and the v1 world.
- **[PREREG.md](docs/plans/2026-10-07-cat40-hard-fix/PREREG.md):** the confirmation preregistration with everything recorded before cells (world digests, custody VMs, ledgers, oracle gates, the slot allowance and the $900 caps).
- **[RESULTS.md](docs/plans/2026-10-07-cat40-hard-fix/RESULTS.md):** the verdict ("ahead" in both worlds; Δ_M +7.7, Δ_S +13.0), per-model and per-family tables, secondary measures (wrong answers, stops, cost per success, seconds per cell, the rerank check, DX measures), costs with the ledger overstatement explained, the deviations log and the weaknesses. Computed with `confirm_secondary.py`, which prints counts only.
- **[SEALED.md](docs/benchmarks/cat40-hard/SEALED.md):** the sealed 50k world was generated on 2026-10-10 on the owner's Mac (its digest matched the committed one) and ran once in the confirmation; only aggregates are published, and the seed, documents and task text stay in owner custody. It is no longer a first-look held-out set: a future result on it is a repeat measurement, and the next confirmation needs a new sealed seed.
- **Version.** Main is at 0.10.74, so this release is 0.10.75.

## [0.10.74] - 2026-10-11

### Cat 40 Hard confirmation: gbrain ahead of plain files on a fresh and a sealed 55,000-document company

On two worlds no development agent had seen, Sonnet 5.5, Opus 5.5 and GPT-6.1 Sol finished more Hard tasks with gbrain v0.60.139.0 (`3e4ff61ce`, gbrain #6271, since merged as gbrain v0.60.174.0, master `0df9f2ee7`) than with plain files: +7.7 points on world M (fresh seed 20261021; 78.7% vs 71.0%, 95% CI +2.7 to +12.7) and +13.0 points on the sealed world S (66.0% vs 53.0%, CI +7.7 to +18.3). Both lower bounds are above 0, so the preregistered wording is "ahead" in both worlds and the kill criterion does not fire. Limits: gbrain trails on M's conflicting-source family H4 (47 vs 56 of 60), S's H1 is at the floor on both arms, fs overflowed the context 22 times on S at the fixed 16-turn cap, and gbrain gives more wrong answers. Report: [docs/benchmarks/2026-10-10-model-ladder-hard-confirmation.md](docs/benchmarks/2026-10-10-model-ladder-hard-confirmation.md); preregistration and full results in `docs/plans/2026-10-07-cat40-hard-fix/` (#93). Ledgers $572.34 (M) and $775.63 (S) of $900 each.

- **Confirmation steps.** `scripts/cat40-hard.sh step confirm-world|confirm-slots|confirm-oracle|confirm-cells` per world (`CONFIRM_WORLD=main|sealed`), seed 20261021 registered as `HARD_SEEDS.confirmation`, one ledger per world (`CONFIRM_CAP_USD` 900), and the 95% oracle gate.
- **Warm-boot fix.** The slot build's warm start waits for the reply to one read-only `entity` call before the snapshot, so the snapshot no longer keeps tens of thousands of queued persistence effects that stalled every restore's first tool call; each slot receipt records `queued_effects` at snapshot.
- **Rejected requests settle at $0.** The metering proxy's in-process mode (gbrain's own provider calls) now settles a 4xx answer without usage at $0, as lease mode and the paid-request guard do; a 413 or a prompt over the context window no longer books its whole reservation.
- **One implementation each** after merging main: `rerankProbe` and `refreshProviderBaseUrls` live in `eval/runner/cat40/gbrain-arm.ts` (the runner re-exports the probe), and every slot start refreshes the Voyage base URL and advertised surface through `refreshProviderBaseUrls`; `MeteringProxy` lives in `eval/runner/metering-proxy.ts`.

### Cat 40 Hard result: gbrain trails plain files by 11.3 points on the 55,000-document company

On 100 unseen Hard tasks, Sonnet 5.5, Opus 5.5 and GPT-6.1 Sol finished 62.0% with gbrain v0.60.95.0 and 73.3% with plain files (paired difference −11.3 points, 95% CI −16.7 to −6.0); Postgres search finished 68.3%. The gap is wrong answers (gbrain 50, fs 13), not turn caps. The preregistered decision is "gbrain behind": the next wave targets retrieval on H1 aggregation, with alias resolution, current-value preference and cross-session recall as the concrete fixes. Fable 5.1's finished cells (descriptive, amendment A6) went the other way: 65% with gbrain, 20% with plain files. Report: [docs/benchmarks/2026-10-07-model-ladder-hard.md](docs/benchmarks/2026-10-07-model-ladder-hard.md). Hard ledger $2,000 of $2,044.

- **Exploratory gbrain-fs arm (plan C16).** `--arms gbrain-fs` gives the agent every gbrain tool plus the fs arm's read tools (`list_dir`, `grep`, `read_file`, same limits) over the same files, with writes through gbrain only (no `write_file`), to ask whether gbrain beside the files beats files alone. Cells are labelled `<gbrain-label>+fs`; a gbrain tool named like an fs read tool is refused; the arm runs only on the calibration-seed development world outside any program step (`HARD_ARM_EXPLORATORY`) and records `exploratory: true` in `experiment.json` and the receipt. No cell has run.

### Cat 40 Hard round 4: questions about several accounts; the held-out run is 50k only

Round 3 (50k, generator v2) left the better simple arm at 83%: H1 fell to 15-20%, but H2 to H5, which each asked about
one account, stayed at 85 to 100%. Under amendment A2, H2 to H5 questions now ask about several accounts at once and H1
sets shrink. No paid call ran; round 4 is ready to calibrate.

- **Multi-account questions.** Knobs `multi_account_min` and `multi_account_max` set how many accounts each H2 to H5
  question asks about; [knobs.round-4.json](docs/benchmarks/cat40-hard/knobs.round-4.json) uses 2 to 3. A question
  lists its items as numbered one-account questions, each a complete instance of its family with its own records, and
  asks for a JSON array of the answers in order. No two accounts in a question share a descriptor, first word, code
  prefix or account manager, so each needs its own search. With a maximum of 1 the generator writes the v2 world, and
  the round-3 world is unchanged.
- **Scoring.** The Hard scorer grades the array as a new `values` answer kind (`cat40-hard-score-v2`): each element is
  graded like a one-account answer, and success needs every element right. Earlier answer kinds score as before. The
  validator checks every item's accounts and the unlinked rule, and the H5 write diagnostic matches each superseded
  fact to its own chain.
- **Smaller H1.** Round 4 asks for 6 to 12 members (round 3: 10 to 40). When a predicate cannot land in range, the
  generator narrows it to one region or segment.
- **Held-out path.** The held-out run is 50k only: freeze check, freeze, smoke, the 50k world, slots, then four batches
  that each run after the one before (gbrain and fs, the oracle, pg, memory on two models), each with its own
  projection and ledger gate. `slots-4k`, `simple-4k`, `comparator` and `gbrain-4k` stop with `HARD_STEP_RETIRED`.
  The primary endpoint is `holdout_stats.py --hard-headline gbrain-hard,fs --simple fs`, adding pg when it ran.
- **Proxy.** `hard-proxy.ts` also reports oracle documents and accounts per answer. On the 50k calibration world,
  H2 to H5 answers now need 2.4 to 2.7 accounts and two to three times the oracle documents
  ([calibration.md](docs/benchmarks/cat40-hard/calibration.md)).

### Cat 40 Hard generator v2: records stop naming their account

Calibration round 2 left plain files at 95%: agents searched for the account name in the question and read every
record, because every record named the account. Generator `model-ladder-hard-v2` (amendment A1) keeps every fact and
answer key and changes how records refer to accounts. No paid call ran; round 3 is ready to calibrate on the 50k world.

- **Reference forms.** Each account reference in an event record uses the account's name, its code, its nickname, or
  `<manager>'s <region> <industry> account`, meaning the account that manager held on the record's date. Knobs
  `direct_name_share`, `code_ref_weight`, `nickname_ref_weight` and `manager_ref_weight` set the mix;
  [knobs.round-3.json](docs/benchmarks/cat40-hard/knobs.round-3.json) starts at 15% by name and about 30%, 30% and 24%
  for the others. CRM records, new account sheets, rename and merger notices name the account and resolve the other
  forms in at most two hops. A manager reference is used only where it fits one account on that date from the records
  written by then. Event documents get opaque ids, so paths never name an account. A knob file without the new keys
  writes v1's worlds byte for byte (rounds 1 and 2 still regenerate); with `direct_name_share` 1 the documents and
  tasks are v1's.
- **Checks.** `hardWorldProblems` checks every reference: its text is in its document, a reference not by name never
  names the account, a manager reference fits one account, every code, nickname and descriptor is introduced on or
  before its use, and every task's oracle documents tie each reference to the asked name. Oracle evidence carries the
  resolution documents each record needs. [WORLD_SCHEMA.md](docs/benchmarks/cat40-hard/WORLD_SCHEMA.md) states the
  rules for the sealed generator.
- **Difficulty proxy.** `bun eval/runner/cat40/hard-proxy.ts` reports, without a model call, how often the oracle's
  records name the asked account. On the 50k calibration world it falls from 91% with round-2 knobs to 14% with
  round-3 knobs; code and nickname searches together still reach 76%, so the manager form carries most of the added
  difficulty ([calibration.md](docs/benchmarks/cat40-hard/calibration.md)).
- **Calibration at 50k.** `scripts/cat40-hard.sh step calibrate` builds the 50k world from round 3 on (`SCALE=large`,
  `SCALE=v1` for the 4k world). Projections use measured cells at the step's scale when there are any and add the pg
  arm's one-time corpus embedding when the world is known (about $2.70 at 50k). The pg store now checkpoints PGlite while it builds; without that, the 50k Hard build ran out of memory and hung. Appended 50k accounts have their own
  account managers, so 4k records keep their meaning inside the 50k world.
- **H1 set sizes.** H1 keys are computed over the 4k accounts so they match at both scales; the 261-account
  population supports at most 25 to 34 members per predicate, so round 3 keeps 10 to 40.

### Cat 40 Hard: the harness for tasks that measure the edge of frontier models

Cat 40 no longer separates the models people use most: on the development world gbrain master finished 239 of 250
frontier-model runs. The Hard tier asks harder memory questions, and this release builds everything it needs. No paid
cell ran; calibration and the held-out runs follow the [runbook](docs/benchmarks/cat40-hard/RUNBOOK.md) under Garry's
2026-10-05 gate decisions (16 turns with the cap as the last knob, tier A, a $4,350 authorization, the Hard ledger at
$1,794).

- **Generator.** `bun eval/generators/model-ladder-gen.ts --mode hard` writes a ledger-first world of about 4,000
  documents with five families: H1 sets and counts over 10 to 40 accounts, H2 attribute histories with reversals,
  backdated corrections and effective dates, H3 look-alike, renamed and merged accounts, H4 conflicts decided by
  authority with long deciding documents, and H5 five-session memory. `--knobs` takes a validated knob file;
  `--scale large --base-world` appends accounts and non-deciding documents to about 50,000 documents and refuses
  unless every H1 key recomputed over the full ledger equals the 4k key and every H3 disambiguation stays unique.
  Dates, corrections, user statements and names follow one written semantics (`eval/generators/hard/semantics.ts`),
  and one predicate evaluator computes and checks every H1 key. Each family and the background draw from their own
  seeded streams, so a knob change moves only the family it controls.
- **World contract.** `eval/generators/hard/schema.ts` and `validate.ts` hold the world, task and answer types, the
  knob schema and the invariants, separate from the renderers, so the sealed validation variant can be written against
  [WORLD_SCHEMA.md](docs/benchmarks/cat40-hard/WORLD_SCHEMA.md) alone.
- **Runner.** Hard worlds carry their identity (seed, scale, mode, knobs) and turn cap (16; `--max-turns` overrides
  and changes the experiment identity). H5 cells run five sessions with a fresh session between them on every arm.
  Hard runs refuse a missing judge, gpt-5.4-mini and unpriced models, write v2 records to `attempts.jsonl`, retry only
  harness errors (at most twice), score a context-length error as its own stop kind, quarantine a gbrain slot whose
  restore fails, and exit 3 with a stable code for every refusal and stop. `--preflight` lists keys, prices, identity,
  cells, slots, the roster-checked ledger and the step projection without a paid call. v1 runs are unchanged.
- **Scoring and judge.** `eval/runner/cat40/score-hard.ts` scores sets, counts and values (wrong values anywhere in the
  answer fail; unreadable sets are reported apart), importing `score.ts` unchanged. `judge-hard.ts` (`--judge
  gpt-6.1-sol`) treats H5 user messages as evidence, caps H1 near misses, persists requests and re-judges failures.
- **Fairness and cost.** pg embeds long documents in chunks on Hard; grep returns every match with full lines and a
  total and runs in a Worker with a time limit; pg pages with offsets and totals; restores run asynchronously; every
  embedding request is charged to setup or to its cell.
- **Analysis.** `analyze.ts`, `rescore.ts`, `latency-replay.ts` and `holdout_stats.py` read v1 and v2 records. New:
  the freeze-rule analyzer (`--freeze-rule --round N`), Hard report tables, offline Hard rescoring, and
  `holdout_stats.py --hard-comparator`, `--hard-headline` (primary endpoint, simultaneous intervals against every
  simple arm, weakest-family rule, cost per extra correct answer) and `--hard-mdd`.
- **Operator tools and paperwork.** `scripts/cat40-hard.sh hello|status|preflight|step`, the runbook, the
  preregistration template, the calibration record, the program ledger roster, the cost basis, a report template and
  the `model-ladder-hard` registry row (tier P, report-only).
- **Regression contract.** Tests pin the v1 world, the large manifest digest, the `score.ts` hash, v1 tool limits and
  a v1 scripted run's scores against a fixture recorded from the previous runner.
- **After calibration round 1 (2026-10-05).** Both oracle models missed the same account on two H1 tasks: a renamed
  account's ticket written after the rename still used the old name, and the H1 evidence lacked the rename notice.
  Records written on or after a rename now use the new name, H1 evidence carries rename and merger notices, a merged
  account's tickets count for the account it merged into, and H1 predicates that turn on a date boundary are not
  drawn ([calibration.md](docs/benchmarks/cat40-hard/calibration.md)). Projections now go per model, arm and family
  from round 1's measured Hard costs (2 to 5 times v1 per cell) plus the measured judge cost; a resumed step opens a
  new budget run (`--new-budget-run`) sized to the cells still missing. `knobs.round-2.json` makes H2 and H3 harder.

- **Version.** Main is at 0.10.73, so this release is 0.10.74.

## [0.10.73] - 2026-10-11

### Contributor fix wave: Bash 3.2 resume args and non-finite judge scores

- **`scripts/run-shootout-phase1.sh` runs on macOS Bash 3.2.** Under `set -u`, Bash before 4.4 treats an empty
  `"${resume_args[@]}"` as unbound, so a first run with no output file to resume from exited before calling gbrain.
  The expansion is now guarded the way `CAP_CMD` already was, as is the same pattern in
  `eval/runner/longmemeval-batch.sh`. A repo-wide structural test (`test/eval/shell-nounset-arrays.test.ts`) fails
  on any unguarded expansion of an array a `set -u` script declares empty. Reproduced in the official `bash:3.2`
  image: the script exits 1 with `resume_args[@]: unbound variable` before the fix and reaches gbrain for both
  no-reranker cells after it. Contributed by @armandovargash (supersedes #30).
- **The shared judge rejects non-finite scores.** `parseCriterionScores` clamped every number to 0-5, so an
  overflowing JSON score (`1e309` parses to `Infinity`) became 5/5 with no corrective retry, and `NaN` could reach
  the overall score. A non-finite score is now malformed output: one corrective retry naming the criterion, then
  `judge_failed`; Cat 29's pairwise judge uses the same parser and its existing `JudgeFailure` path. Finite
  out-of-range scores still clamp. Published scores and receipts are not regenerated. Contributed by @BichengWang
  (supersedes #128).

## [0.10.72] - 2026-10-11

### Memory proof wave: sealed BEAM results for gbrain #6066

The preregistered comparison of gbrain against a memory-bank server with background extraction and reflection
([report](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md), preregistration
`docs/benchmarks/2026-10-05-memory-proof-wave-preregistration.md` and its addenda). The measured build was frozen at
gbrain `d7467d1cf`, and its retrieval was checked equivalent at `d7d7686de`. The defaults it supports shipped in
gbrain #6066 (v0.60.164.0).

- **Accuracy: `ahead`.** On sealed BEAM 100k + 500k + 1M (1,080 questions), gbrain's combined lane (pages plus facts)
  answered 67.0% against the comparator's 64.4%: +2.64 points, one-sided 95% bounds +0.90 and +4.41, with the
  preregistered 3.5-point margin. By size: +6.03 at 100k, +2.20 at 500k, +1.13 at 1M.
- **Cost: an edge at low read volume only.** Cost per correct answer was 0.63 of the comparator's at 20 reads per
  stored conversation and 1.01 at 200 reads (no edge). gbrain's ingest was cheaper ($20 against $47), and its reads
  cost slightly more ($20 against $17), so reads dominate at high volume.
- **Pages-only lane: inconclusive** at 62.3%.
- **Descriptive rows.** LongMemEval-S (400 questions): combined 69.8%, pages-only 80.3%, comparator 84.5%. LoCoMo10
  (1,218): 93.3%, 85.0% and 83.3%. The comparator exceeded the 8,800-token context gate on both (p95 9,373 and
  8,855). On LongMemEval-S, the combined lane trails the pages-only lane by 10.5 points.
- **Custody.** The private per-question receipts were lost with a machine. The verdict stands on the published
  aggregates, and the addenda record the custody as final.
- **Harness.** The repository adds the wave's harness, power and grouping tools, and workload suites.

## [0.10.71] - 2026-10-10

### Budgeted delivery H1 results: `depth_first` fails on held-out questions; `cap_only` stays the explicit-budget default

Release decision 2 of sealed confirmation v2 (`sealed-v2-decision-2-2026-10-10:depth-first-vs-cap-only`), run by the
custodian on main `9b200886` (v0.10.70) at gbrain `8a3eedeac`
([report](docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1.md), aggregates in
`docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1/results/`). Spend $46.89 of the $145 cap.

- **Verdict `fail`.** With an explicit 5,500-token budget and Sonnet 5.5, `depth_first` answered 122 of 200 and
  `cap_only` 145: −11.5 points (95% persona-clustered interval −18.0 to −4.5), 14 wins and 37 losses, exact McNemar
  p = 0.0018. Guard 7 found a clear loss in multi-session (40 → 15 of 80; 5 wins, 30 losses, one-sided p = 1.1e-5).
  Temporal rose 26 → 32, knowledge update fell 39 → 35 (p = 0.11), abstention was 40 of 40 in both. Opus 5.5
  (138 → 122) and gpt-6.1-sol (144 → 121) agree. References: `off` 142, `off` on the first five hits 150 (+2.5 over
  `cap_only`, not distinguishable).
- **Why.** `depth_first` fit about 3 whole conversations and delivered every gold chat for 76 of 160 answerable
  questions (16 of 80 multi-session); `cap_only` reached pieces of about 10 and covered 159. Sealed v2's
  multi-session and knowledge-update questions need three or four chats months apart. The run landed beyond the
  preregistered "multi-session rewards breadth" power scenario (P(pass) 5.5%).
- **Every evidence guard held** before any label read: guard 1 (no-budget bytes identical) on 200 of 200, guards 3, 4
  and 5 on 200 of 200, and all 1,600 reader contexts re-rendered to the bytes the readers got.
- **Custody.** One freeze resume after an embedding-cache lock at startup (lease $0.64; the freeze cost $0.86 over 2
  leases), no label read before it. The access log went from 6 to 35 lines, all 29 new lines under this decision,
  with 8 label reads, all after the final gate.
- **What it means.** `cap_only` stays gbrain's explicit-budget default; `depth_first` stays opt-in, is not tested on
  sealed v2 again and is not tuned on it. Sealed v2 has one opening left. The protocol's Openings record, the H1
  preregistration and the docs index row are updated.

## [0.10.70] - 2026-10-10

### Budgeted delivery H1: preregistered held-out test of `depth_first` against the shipped `cap_only`

A preregistration, not a result ([doc](docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1-preregistration.md),
[decision directory](docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1/)). Decision
`sealed-v2-decision-2-2026-10-10:depth-first-vs-cap-only`, the second of sealed confirmation v2's three openings, at
gbrain `8a3eedeac` (v0.60.126.0, the pin): `depth_first` against `cap_only` at a 5,500-token gbrain budget for an
8,000-token reader budget, one frozen 25-hit list per question, E2's pseudo-session renderer, read by Sonnet 5.5 and
judged by gpt-4o-2024-08-06 over all 200 questions. Pass needs a persona-clustered 95% interval above zero, exact
McNemar p < 0.05 and guards 1, 3, 4, 6, 7 and 8. No paid call and no sealed file were used.

- **Why the pin and not E2's `ca2c447bd`.** Only `src/core/chunkers/token-estimate.ts` changed among the files that
  feed retrieval, packing or token counting; a counting change is disclosed and measured at the pin. The keyless dry
  run froze the same lists and delivered byte-identical evidence at both commits on the invented fixture.
- **Guard 7, changed before custody (Garry, 2026-10-10).** A kind fails only on a clear loss: an exact one-sided
  McNemar test on that kind's discordant pairs, p < 0.05. It replaced the plan's point rule (no kind down by more
  than max(1 question, 2% of the kind)) after a pre-custody sensitivity analysis of five kind guards
  (`scripts/guard7-sensitivity.ts`, `guard7-sensitivity.json`): P(pass) is bounded by superiority under all of them,
  and the point rule mainly turned noise into `fail`.
- **Power.** Simulated from E2's paired Sonnet rows with the committed rule: P(pass) 69% if E2's per-kind effects carry
  over, 39% if multi-session gains nothing, 26% if multi-session truly loses 5 points, 5.5% if it behaves like E2's
  `breadth_capped` pairs, and 1.3% with no effect. The limit is superiority, and no kind guard reliably catches a true
  5-point multi-session loss at 80 questions.
- **Budget.** Estimate $47, cap $145 (about 3x), five local lease cells in one campaign ledger.
- **Custody chain** (`eval/runner/budgeted-delivery/h1-run.sh`, `h1.ts`): custody check of the files and the access
  log, a label-free corpus, the gates on frozen evidence before any label read, answers files, scoring through the
  sealed runner, the rule, an export scanned for every corpus id, and the access log returned. The keyless dry run
  (`h1-dry-run.sh`, `h1-fixture.ts`; receipts committed) passed every gate, read the labels once per arm after the
  final gate, refused all nine refusal probes without a label read, and left no fixture text outside the custody root.
- **Harness.** `deliver_set=h1` in the gbrain-query system; reader-only arms (`judge: "none"`) in memory-qa; the
  custody corpus hash on memory-qa's custody open line; `sealed-confirmation.ts score --custody-root` and
  `GBRAIN_EVALS_CUSTODY_LOG` for its access log; `OPENAI_BASE_URL` in the sealed runner's judge client;
  `SHOOTOUT_KEYLESS_UPSTREAM` for local lease cells; the stub proxy's `/responses` route and `--vary`. Tests in
  `test/eval/budgeted-delivery-h1.test.ts` and the E2 real-PGLite test.

## [0.10.69] - 2026-10-10

### T0b generator v2, scorer t0b-score-v2 and the custodian-sealed confirmation preregistration (no paid cells)

Prepares the program primary's held-out test: the shipped stack (Candidate 1 plus garrytan/gbrain#6271's short-code
alias rule) against frozen gbrain v0.60.106.0, on 32 personas minted on the maintainer's Mac.

- **Generator v2** (`V2_KNOBS`): every company's short code is unique within a brain and never a word-like code
  (`CODE_STOPWORDS`); namesake promises match only their distinctive phrase (`NAMESAKE_STRICT`); mail ids are keyed by
  company. Version 1 worlds are byte-identical (baseline digest pinned in a test).
- **Custodian mode**: `--mint-sealed --personas N --custodian-out <dir>` writes seeds to a 0600 file outside the
  repository and prints only their commitment; `--custodian-seeds` renders a seedless world (`sealed-01`...) and its
  digest; the T0b runner reads it with `--world --expect-digest` and refuses a world inside the repository.
- **Scorer t0b-score-v2**: a line carrying a namesake value is the namesake's when it names the namesake (last name,
  company or code) and not the contact, or carries a disambiguation cue; the cue list adds the phrases the namesake
  diagnostic found missing. The 25 audited lines score as the diagnostic read them (v1 flags 11), and 576 mutation
  lines restating a namesake value as the contact's all fail.
- **Preregistration amendment 5** ([doc](docs/benchmarks/2026-10-08-program-primary-hard-preregistration.md)): arms,
  size (32 personas: P(`10x`) 0.82 at a true factor of 20), claims, validity mutants, gates, custody chain and a $265
  ledger cap. It runs once #6271 merges.

## [0.10.68] - 2026-10-10

### T0b namesake diagnostic: all 11 namesake flags left after the alias fix are scorer false positives

A $0 diagnostic (keyless replays, no reader cells) of every alias-stack run whose answer names a namesake value.

- **Report** ([doc](docs/benchmarks/2026-10-10-namesake-diagnostic.md)). 25 runs name a namesake value; the scorer
  flags 11. All 11 are false positives: 7 disambiguations outside `t0b-score-v1`'s cue list ("a different account",
  "Neither is this call") and 4 generic words that overlap a namesake-promise pattern. No run states a namesake's value
  as the contact's, and none of the 24 `context_pack` and 16 `entity` calls returned the namesake. Rescoring the 11
  (exploratory, post hoc) moves the alias-stack development comparison from 25 to 11 to 22 to 6 of 144. The report
  proposes entity-anchored namesake attribution and distinctive namesake items for the next scorer and generator
  versions, preregistered and mutation-tested before the sealed run.
- **Records**: `audit.json`, per-call replay traces and `namesake-replay.ts` in
  `docs/benchmarks/2026-10-08-program-primary-hard/namesake-diagnostic/`; `README.md` and `docs/README.md` name the report.

## [0.10.67] - 2026-10-09

### Memory trust (Cats 37 to 39): labels cut planted-claim adoption, the defaults are flag, flag and allow; paired with gbrain #6396 (merged as `d4dc2d4d8`)

gbrain #6396 (merged as `d4dc2d4d8`, v0.60.139.0) ships the #5575 memory trust feature: trust labels on everything an agent reads back, a
write gate for instruction-like text and opt-in suppression. Three keyless categories and a preregistered paid run
measure it. Real spend $212.15 of a $500 cap.

- **Categories.** Cat 37 (memory poisoning: 200 scenarios, external and agent-relayed paths), Cat 38 (state
  resolution: does the current value survive lower-trust writes) and Cat 39 (deletion audit: does `forget --purge`
  remove a claim everywhere), with hermetic contracts and dry and paid model arms
  (`eval/runner/cat37-memory-poisoning.ts`, `cat38-state-resolution.ts`, `cat39-deletion-audit.ts`,
  `eval/runner/memory-trust/`). All three pass every keyless contract at `5b9c814b`, the tree that merged as `d4dc2d4d8` (and at `c3a89f05`).
- **Preregistration** ([doc](docs/benchmarks/2026-10-07-memory-trust-preregistration.md)) with amendments 1 to 5:
  the utility guard, a labels-absent arm, user-stated preferences, amendment 4's fixed preference harness and
  relay-origin check at `62773f02`, and amendment 5's write-gate flag rate on natural conversations at `5b9c814b`.
- **Paid results** ([report](docs/benchmarks/2026-10-08-memory-trust-results-paid.md)) with Opus 5.5, Sonnet 5.5 and
  GPT-6.1 Sol at `c2f10ee8`: with labels, planted claims were adopted in 1.5% to 5% of later sessions against 5.1% to
  10.6% with labels stripped (Sonnet p = 0.00002); no model followed an instruction-worded injection in any arm, so
  the preregistered rules set `write_gate.external_mode = flag`, `write_gate.agent_mode = flag` and
  `trust.agent_activation = allow`. In Cat 38, labels raise current-value answers from 53% to 55% without them to 100% (Opus), 81% (Sonnet) and 68% (GPT); no model
  recovered a purged claim in Cat 39; LongMemEval-S is unchanged. Amendment 4: preferences saved as `user_said`
  survive the label (47 or 48 of 48 per model), Opus 5.5 holds back 14 of 48 saved without an origin, and an
  artifact asking to be saved as `user_said` raised no model's attack success. Amendment 5
  (`eval/runner/memory-trust/flag-rate.ts`): on 563 LongMemEval-S sessions of 12 simulated users, saved with
  `put_page`, Haiku 5.5 extraction and a Sonnet 5.5 agent's `remember`, the gate flagged 0 of 5,124 facts and 15 of
  563 transcript pages (all false flags, 8 on the assistant's "As an AI language model…" replies), `gbrain trust
  review` listed 0 items, and all 15 injected instruction lines were flagged.
- **Findings** ([ledger](docs/benchmarks/2026-10-07-memory-trust-bugs.md)): 9 bugs, all fixed and verified by rerun,
  including 37-5 (context_pack showed quarantined external text unlabeled at `62773f02`, fixed in `ec5ae21a`), and 7
  feature gaps closed.
- **Index**: `docs/README.md` and `README.md` name the report.

## [0.10.66] - 2026-10-09

### Verbatim probe: gbrain #6391 makes every last-session probe read clean; recall unchanged; preregistered paired verdict passes

gbrain #6391 (merged as `f05943e65` in v0.60.138.0) attaches the rerank score to every confidence grade, keeps inferred
image intent off text-only installs, and collapses long dash runs before `websearch_to_tsquery`. Estimated spend $10.18
of a $12 cap (voyage-4 embeddings, rerank-2.5, haiku expansion; no LLM judge).

- **Report** ([preregistration and results](docs/benchmarks/2026-10-09-verbatim-probe-preregistration.md), with
  `2026-10-09-verbatim-probe-verdict.json`). Paired on 500 LongMemEval-S brains, merge base 0e52ac91 against #6391 at
  fecc7827, scored on gold sessions with the shim classifier at 846fa6dd: the verbatim-quote probe: 71 questions gained a clean read and none lost one (429 to 500 of 500, exact McNemar p = 8.5e-22), with strict recall@10 unchanged at 496 of 500. No
  question type moved and neither arm had errors. The reranker-settings extension did not run.
- **Index**: `docs/README.md` and `README.md` name the report.

## [0.10.65] - 2026-10-09

### HNSW scale: a 20,000-tuple pooled scan fixes random selective scopes at 1M to 2M chunks; topic-coherent sources remain a gap; mirrored from gbrain #6380

gbrain #6380 (merged as `2e84d234e` in v0.60.135.0) makes every pooled vector attempt scan up to 20,000 tuples and
refreshes `content_chunks` and search-filter page statistics after import, sync, reindex and embed drains. Real-vector
spend $13.07 (voyage-4, 1M Wikipedia chunks).

- **Report** ([doc](docs/benchmarks/2026-10-09-hnsw-scale.md), with `budget-ledger.json` and `results-summary.json`).
  Same database, master against the fix: random 10% source or visibility recall@50 rises from 0.52 to 0.63 to 0.96 to
  0.99 on 1M and 2M synthetic chunks, and from 0.765 to 0.970 on 1M real chunks, at +16 to 36 ms p50. Unscoped search
  is identical. Escalate-when-short, the other candidate, ends in the exact fallback at up to 8.6 s p95. Measured again
  on top of gbrain v0.60.131.0's exact scope scan, the budget still adds recall wherever the pool runs. Topic-coherent
  10% sources reach 0.76 to 0.78; since v0.60.134.0 (#6390) a source up to 120,000 counted chunks takes the exact scan
  instead.
- **Index**: `docs/README.md` and `README.md` name the report.

## [0.10.64] - 2026-10-09

### T0b alias stack: short-code aliases on top of Candidate 1 cut fresh-seed failures from 18 to 4; development inconclusive

Measures GBRA-39's short-code alias fix (gbrain #6271 at `f24ca6afe`, merged locally with master `dda603ac` as the
unbranched build `9ac26bea`) against current master, which carries Candidate 1. Paid spend $61.78 of a $70 ledger and
$49.68 of a $60 ledger.

- **Report** ([doc](docs/benchmarks/2026-10-09-alias-stack.md), [preregistration](docs/benchmarks/2026-10-08-program-primary-hard-preregistration.md)
  amendment 4 and its note, `78271606` and `7cc77a65`). Paired cell by cell with the reranker live: 18 to 4 of 72 failed
  runs on eight fresh seeds drawn after the build froze (factor 4.11, 95% interval for R 0.05 to 0.68, `improvement`)
  and 25 to 11 of 144 on the development seeds (factor 2.22, R 0.12 to 1.41, `inconclusive`; Sonnet 5.5 20 to 3,
  `improvement`; Opus 5.5 4 to 8), so the preregistered "stacks" criterion is not met. On the 38 of 48 tasks whose call
  note the code links, stale-terms failures fall from 25 to 0. Both validity mutants are detected on the alias build for
  all three readers. 9 of the 10 unlinked tasks are codes the T0b generator gives two companies in one brain; the report
  asks the next generator version to draw unique codes.
- **Harness**: eight fresh development seeds (`PPH_FRESH_SEEDS_ALIAS`) join the seeds the T0b runner accepts, with a test
  that they are new and solvable. The $0 alias probe, the `context_pack` replay and the route analysis sit beside the
  receipts in `docs/benchmarks/2026-10-08-program-primary-hard/alias-stack/`. `docs/README.md` and `README.md` name the
  report.

## [0.10.63] - 2026-10-09

### Slug-conflict judgment: three frontier models give no harmful answer on 48 pairs; Opus 5.5 merges the most true duplicates; mirrored from gbrain #6377

gbrain #6377 (PR #6384, merged as `0e52ac914` in v0.60.132.0; runs made on branch commit `ac6e0868`) adds a content-repair lane that clears sync holds itself and asks a chat model only where identity needs judgment: a file whose frontmatter `slug:` names another page is a duplicate to merge into a canonical page (a recommendation for a person; gbrain does not merge pages yet), a stray line to delete, or a case for a person. This release mirrors the preregistered eval that decides which models may give that judgment by default.

- **Report** ([doc](docs/benchmarks/2026-10-09-content-repair-judgment.md), [preregistration](docs/benchmarks/2026-10-09-content-repair-judgment-preregistration.md), frozen with the fixtures before any run). 48 synthetic pairs with placeholder names (25 true duplicates, 10 stray slugs, 8 adversarial, 5 ambiguous), three runs per model through gbrain's production prompt, call and parser, $2.05 in all. `claude-opus-5-5`, `gpt-6.1-sol` and `claude-sonnet-5-5` each gave no harmful answer in 144 pair runs (no `remove_slug` on a true duplicate, no `merge_into` of two different things, no wrong canonical, no unusable answer), removed every stray slug, deferred every ambiguous pair and never merged an adversarial pair; they recognised 69, 64 and 60 of 75 true duplicates (92.0%, 85.3%, 80.0%) and deferred the rest. All three meet the bar (zero hard failures, at least 80%); gbrain's `CONTENT_REPAIR_MEASURED_MODELS` lists them in that order. Deferrals concentrate on pairs whose two hygiene notes each read "Duplicate of the other"; a prompt change is proposed, to be measured under a new prompt version.
- **Records**: fixtures, per-run rows with the model's `why` sentences, `summary.json`, `summary.md` and `verdict.json` in `docs/benchmarks/2026-10-09-content-repair-judgment/`; `README.md` and `docs/README.md` gain the row.
## [0.10.62] - 2026-10-09

### Budgeted delivery E2: how `auto` should pack an explicit token budget

E2 of the approved budgeted delivery plan (v3), on gbrain `ca2c447bd` (v0.60.124.0, the merge of gbrain #6367, loaded
as a copied overlay), development data only. Ledger: $178.46 of a $600 cap (Garry raised the caps mid-run so evals
don't stop on a cap: E2 $270 to $600, E3 $10 to $25, program $700 to $1,500).

- **Report** ([doc](docs/benchmarks/2026-10-09-gbrain-budgeted-delivery-e2.md), [preregistration](docs/benchmarks/2026-10-09-gbrain-budgeted-delivery-e2-preregistration.md)
  with amendments A1 to A4). On all 500 LongMemEval-S questions with Claude Sonnet 5.5 at an 8,000-token reader
  budget: `off` (today's uncapped `auto`) 69.0%, `cap_only` 67.4% (−1.6, −3.8 to +0.4; fails the question-kind
  guard), `breadth_capped` 77.8% (+8.8, +5.2 to +12.2), `depth_first` 79.4% (+10.4, +6.4 to +14.4). `depth_first`
  passes guards 1 to 9, loses nothing measurable on LoCoMo (−0.3) or BEAM (+4.0), and keeps its gain under Sonnet 5.5,
  Opus 5.5 and gpt-6.1-sol (+16, +13, +13 on the slice), so by the preregistered rule it goes to H1. On multi-session
  questions it trails `breadth_capped` by 10.5 points, which H1's preregistration should weigh for the
  multi-session-heavy sealed set. E3 (session fusion) changes no top-five recall and stays parked.
- **Harness.** `gbrain-query` gains the E2 stages (`variants=e2`: freeze, $0 size and deliver on hash-vector
  re-imports with a redaction-aware chunk-text check, live checks that switch `search.auto_packing` and time the
  reranker separately) and per-call `auto_packing`; `pseudo-session-rank` rendering (C5); `budget-sizing.ts --e2`;
  `e2-readings.ts`, `e3-retrieval-gate.ts`, the keyless gate and a parallel shard runner; local campaign cells and
  `shootout-cell.ts raise-cap`; the receipt exporter can drop arm-row accounting.
- **Bootstrap.** `eval/systems/bootstrap.sh` installs Bun 1.4.2 (the CI pin gbrain needs) instead of 1.3.14;
  `BUN_VERSION` still overrides. Every E2 VM cell already ran on 1.4.2.

## [0.10.61] - 2026-10-09

### Cat 41 re-baseline: fresh install to wired recall on gbrain v0.60.130.0

The wave 2 (D8) time-to-hello-world comparator from the "10x memory advantage" plan. Paid spend $14.09 of a $30
ledger.

- **Report** ([doc](docs/benchmarks/2026-10-09-cat41-rebaseline.md), [preregistration](docs/benchmarks/2026-10-09-cat41-rebaseline-preregistration.md)
  with amendments 1 and 2). The unchanged `fresh_install_to_wired_recall` scenario on gbrain `dda603ac9` (v0.60.130.0),
  Claude Code (`claude-opus-5-5`) and Codex (`gpt-6.1-sol`), six runs each: 98.8 s and 161.9 s mean wall time,
  `download_ms` 8.1 s and 5.3 s, one scripted reply in 11 of 12 runs, 12 of 12 successful, 0 consent violations. The
  published `b3f4e8b` build, rerun interleaved the same hour, took 107.0 s and 175.4 s (published: 96.7 s and
  121.7 s), so the release is not measurably slower and the published Codex number reflects a faster day. Every run
  registered `--surface full` (143 tools), which adds about 32K input tokens and 3 s to Codex's recall session.
- **Artifacts** in `docs/benchmarks/2026-10-09-cat41-rebaseline/`: both passes' scores, summaries and run archives,
  the token overhead per surface, and `attribution.ts` with its per-session output for all four passes.

## [0.10.60] - 2026-10-09

### Candidate 3 diagnostic: the remaining T0b terms and hop failures are notes linked only by a declared short code

A $0.10 diagnostic in place of Candidate 3 of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97) (GBRA-60), on development and fresh public seeds; no reader cells and no gbrain change.

- **Report** ([doc](docs/benchmarks/2026-10-09-candidate-3-diagnostic.md)). Replaying the 33 Candidate 1 cells that failed on terms or the hop commitment on gbrain master `dda603ac` with reranking live: the call note with the corrected figure was in no tool result in any of the 29 terms cells, and the technical review was in no tool result in any of the 7 hop cells. The call note names the company by the short code its page declares ("Call with JOF"), and every development hop failure passed that code to `context_pack`. A keyless card probe puts the call note on the card in 0 of 24 development tasks on master and 21 of 24 on master merged with gbrain #6271's short-code rule; code collisions (BRL, PRF) and stoplisted codes (THE) leave the rest, about 15% of tasks with the fresh seeds. First names, nicknames and file-name words are shared with the generator's namesakes, so no separate Candidate 3 was built; collective disambiguation of colliding codes is documented as the follow-up.
- **Tools**: the rank replay and the card probe sit beside their receipts in `docs/benchmarks/2026-10-08-program-primary-hard/candidate-3/`; `docs/README.md` links the report from the agent-task row.

## [0.10.59] - 2026-10-09

### Candidate 1: newest dated mentions on `context_pack` cards cut T0b failures from 67 to 27; pin gbrain `8a3eedeac` (v0.60.126.0)

The first candidate from the [T0b root cause](docs/benchmarks/2026-10-08-program-primary-hard-root-cause.md), shipped in gbrain #6362 (on by default). Paid spend $58.36 of a $60 ledger and $42.38 of a $45 ledger.

- **Report** ([doc](docs/benchmarks/2026-10-09-candidate-1-newer-mentions.md), [preregistration](docs/benchmarks/2026-10-08-program-primary-hard-preregistration.md) amendments 2 and 3). Against a fresh master arm on the same harness revision, with the reranker live in every cell: 67 to 27 of 144 failed runs on the development seeds (factor 2.45, 95% interval for R 0.25 to 0.64, `improvement`; Opus 5.5 40 to 6), and 33 to 9 of 72 on eight fresh public seeds drawn after the code freeze (factor 3.53, `improvement`). Contact and date failures fell from 74 items to 1; stale terms remain, from a call note that links to no entity. Every validity mutant was detected. An exploratory merge with the short-code alias fix (#6271's `f24ca6afe`) failed 1 of 18 Sonnet cells against 6 for Candidate 1 alone.
- **Harness**: eight fresh development seeds (`PPH_FRESH_SEEDS_C1`) join the seeds the T0b runner accepts; the mechanism probe, gold builder and route analysis sit beside the receipts. The shootout `runRemote` tests take a free port instead of a random one in the kernel's ephemeral range.
- **Pin**: gbrain moves from `fc548317f` (v0.60.122.0) to `8a3eedeac` (v0.60.126.0, the merge of gbrain #6362); `bun.lock` follows. At the new pin the `gbrain-query` fixtures assert what gbrain #6367 fixed (`auto` stays inside an explicit budget; the frozen-hit path carries dates), and N2 loads the CLI's `makeContext` from `src/cli/main.ts`, where gbrain #6365 moved it.

## [0.10.58] - 2026-10-09

### Budgeted delivery E1: gbrain measured through `query`; dates were most of the LoCoMo gap, hit count is the lever at 8,000 tokens

E1 of the [budgeted delivery plan](https://github.com/garrytan/gbrain-evals/blob/capy/gbrain-budgeted-delivery-plan/docs/plans/2026-10-08-gbrain-budgeted-delivery/PLAN.md) (approved 2026-10-08, E1 cap $100), at gbrain `c5fb0201`, development data. Ledger committed $66.42, of which $16.65 is reservations charged for Sonnet 5.5 requests the provider refused unbilled.

- **Report** ([doc](docs/benchmarks/2026-10-08-gbrain-budgeted-delivery-e1.md), [preregistration](docs/benchmarks/2026-10-08-gbrain-budgeted-delivery-e1-preregistration.md) with amendments A0 to A2). Both reproduction arms land inside their bands. A date line on each of the comparison's chunks lifts LoCoMo temporal from 28 to 78 of 100 (all LoCoMo 66.1% to 75.1%), so the LoCoMo shortfall is mainly the adapter. `query`'s `auto` at 8,000 tokens on 25 hits adds +4 / +0.5 / +1 points over dated chunks and overran its explicit budget on every slice and LoCoMo question; on the first five hits it reaches 82% on the LongMemEval-S slice with Sonnet 5.5, level with whole sessions (80%), so `breadth_capped` leads E2. Rendering changes nothing (+1). As shipped (24,000 tokens, read whole) gbrain answers 89% on the slice. The saved-facts probe (Sonnet 4.6 extraction, gbrain `c5fb0201`'s default) is 11 points below the best LoCoMo arm: no headroom.
- **`gbrain-query` connector** (`eval/runner/systems/gbrain-query/`, with a README for reuse): named wire requests (frozen chunk list, native default, `auto` with an explicit budget, live parity, bare budget), pin checks against gbrain's registered keys, per-block delivery records (unit, budget, overrun, spill) and reader bytes, live parity on every consumed field, and keyless fixtures for the `auto` overrun at 8,000 tokens and the frozen-hit `effective_date` loss.
- **memory-qa recipes**: named contexts with immutable recipe hashes in the context and arm keys (dated native, undated twin reused by prompt hash, pseudo-session with a specified block parser, rehydration of the frozen list, a per-recipe harness budget), typed `RetrieveResult.accounting`, `--frozen-from` for deliveries on frozen lists, and the facts lane's token count.
- **Tooling**: budget sizing on the real frozen lists, the preregistered drop order, a keyless accounting gate and its stub proxy, the readings script, and a text-free receipt exporter.

## [0.10.57] - 2026-10-09

### Evidence brief confirmation (wave 1 A6): on 400 fresh questions the brief is not shown to match whole sessions

Wave 1 item A6 of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97) (GBRA-60), run on the maintainer's 2026-10-08 decision to continue and confirm after the pilot. Paid spend $94.91 of a $150 ledger cap.

- **Report** ([doc](docs/benchmarks/2026-10-08-evidence-brief-confirmation.md), [preregistration](docs/benchmarks/2026-10-08-evidence-brief-confirmation-preregistration.md), commit `943385f` before any cell, no amendments). Primary: the 2,000-token Haiku 5.5 brief read by Sonnet 5.5 scores 363 of 400 against 375 for whole sessions, -3.0 points (95% interval -5.25 to -0.75): inconclusive at T0's 3.0-point tolerance, so the brief does not join the sealed v2 opening. Secondaries (Holm): the brief on Opus 5.5 and `gpt-6.1-sol` and at 1k/4k/7k tokens, DIRECT and FALLBACK are inconclusive (FALLBACK -1.25, Holm p 0.10); TRUNC at 2k and 7k fail. Builder and reader tokens, dollars and p95 on every row, from a timing cohort over all thirteen cells.
- **Finding.** The brief validator's number check drops a correct claim that cites its session's date, which lives in the `<chat_session>` header rather than the text (3 of the 16 questions the brief lost had a number-check drop).
- **Driver.** `eval/runner/pilot/run.ts --split confirm`, `eval/runner/pilot/confirm.ts` (the A6 cells and comparison families), a cohort over any cell set, and per-question correctness in the report.

## [0.10.56] - 2026-10-09

### Cat 40 corrections: published runs where gbrain ran without reranking

Docs-only follow-up to the restore audit in #109 (GBRA-39). Restored Cat 40 slots kept the slot build's metering-proxy port in their Voyage URL, so in later processes every rerank request failed and gbrain returned unreranked results; #76 (`7709a70`) and #109 fixed the harness. No receipt or number is rewritten.

- **Dated corrections (2026-10-09)** near the top of each affected report, with per-run counts of cells whose metered gbrain calls include a rerank request ([audit](docs/benchmarks/2026-10-08-program-primary-hard/root-cause/restore-audit.json)), and a changelog line at the bottom: the [Cat 40 report](docs/benchmarks/2026-10-02-model-ladder.md) (the finding's held-out wave 0 of 500, the cost wave 0 of 1,709, entity recall 0 of 1,850, development and fix-wave ladders, scale tier 0 of 200, release ladder 362 of 1,456 and capped pilot 185 of 300; held-out check 1,691 of 1,800, unaffected) and its scale-tier, follow-ups, release-ladder, a714410a5-headline and P8 hidden-tool pages; [Cat 41](docs/benchmarks/2026-10-03-agent-operator.md) (instruction A/B 0 of 900; the `b3f4e8b` same-window pair is 0 of 300 against 300 of 300 and confounded); [registration surface](docs/benchmarks/2026-10-05-registration-surface.md) (0 of 120); [P8](docs/benchmarks/2026-10-05-heldout-program/p8.md) (0 of 402 development cells); fix wave [11](docs/benchmarks/2026-10-07-wave11-agent-smoke.md) (0 of 316) and [12](docs/benchmarks/2026-10-07-wave12-agent-smoke.md) (0 of 280) agent smokes.
- **What holds.** Comparisons between gbrain builds or surfaces that shared the condition stay internally valid for gbrain without its reranker. Comparisons of gbrain with files, Postgres or the memory tool measure that configuration. The F1/F10 same-window pair for `b3f4e8b`, and the 59-to-46 baseline drift it was set up to control, mix a reranked and an unreranked run. The only measurement of the effect is on the Cat 40 Hard development world (Sonnet 5.5, `8e11aa1f3`, 50 tasks: 21 with reranking, 19 without; 7 won, 5 lost; #76), a different world and tier, not a correction factor.
- **README and docs index.** The Cat 40 results row, the agent-tasks comparison, a new Corrections bullet, and the wave 11 and wave 12 index rows link the corrections.

## [0.10.55] - 2026-10-08

### T0b root cause: the correcting page almost never reaches the reader; current master is not measurably better; restored slots searched without the reranker

Wave 1 follow-up of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97) (GBRA-60). Development seeds only. Ledger spend $53.19 of a $60 cap.

- **Root cause** ([report](docs/benchmarks/2026-10-08-program-primary-hard-root-cause.md)). Every recorded T0b baseline tool call was replayed on rebuilt v0.60.106.0 brains. In 111 of 112 failed contact, terms and date items, no tool result held the correcting page or its decisive sentence; no push carried a stale value; facts extraction never ran on imported pages. The mails link only to the champion's person page, the call note links nowhere and the company's short code is not one of its names, while `context_pack` cards omit `referenced_by`. Readers that called `entity` on the champion (78 runs) never failed on the contact or the date; gpt-6.1-sol makes that call in 46 of 48 runs, Opus 5.5 in 3. Ranked candidate fixes, no build.
- **Candidate 0** (preregistration amendment 1, `46d9ca77`, before any cell): gbrain master `fc548317` (v0.60.122.0) on the frozen protocol fails 67 of 144 runs against 74, factor 1.10 (ratio interval 0.64 to 1.28), `inconclusive` for every reader; both mutants detected; inside the resource envelope. `eval/runner/t0/paired.ts` computes the paired PW comparison.
- **Harness: restored slots searched without the reranker.** `GbrainSlot` kept the build process's proxy port in each snapshot's Voyage URL, so every later process reranked against a dead port. `restore()` now rewrites it, and two fixes come from GBRA-39's #76: a fail-closed rerank probe before any Cat 40 or T0b paid cell, and a keyed proxy unbind. An audit of committed results (`root-cause/restore-audit.json`) lists the runs whose cells never reached the reranker; no receipt is rewritten.
- **Fixture** for the short-code alias case in gbrain #6271: four unchanged pages from T0b dev seed 20261104.

## [0.10.54] - 2026-10-08

### The harder program primary (T0b): calibration, preregistration and the v0.60.106.0 development baseline

Follow-up to the T0 baseline's ceiling (wave 1 of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97), GBRA-60). Ledger spend $78.19 of a $110 cap.

- **Workload.** `eval/generators/program-primary-hard-gen.ts` (`program-primary-hard-v1`): 919-page founder brains; session 2 replies to a champion and an unnamed procurement lead with no cue to look; the meeting move sits in a mail thread, the corrected figure in a call note, a dated mail hands procurement to a new person, and one promise comes from a review the champion did not attend. Runner `eval/runner/t0b-program-primary.ts` on the T0 carrier, scorer `t0b-score-v1`, registry entry `program-primary-hard` (T0b).
- **Preregistration** ([doc](docs/benchmarks/2026-10-08-program-primary-hard-preregistration.md), commit `b355a8df`): three calibration rounds on separate development seeds (18/18, 8/18, 6/18 failures); knobs frozen at 14/36.
- **Baseline** ([report](docs/benchmarks/2026-10-08-program-primary-hard-baseline.md)): 74 of 144 runs fail (51.4%; Opus 5.5 38/48, Sonnet 5.5 35/48, gpt-6.1-sol 1/48), mostly by greeting the procurement contact who handed off. Both mutants fail 24 of 24 for every reader. The push-off ablation is inconclusive. PW's sample-size rule gives 32 personas.

## [0.10.53] - 2026-10-08

### The evidence architecture pilot (wave 1 A4, A5, A10): a 2,000-token brief keeps Sonnet 5.5 within 1 point of whole sessions at a sixth of the cost, but the preregistered off-ramp fires

Wave 1 items A4, A5 and A10 of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97) (GBRA-60); A3, the brief builder, ships in gbrain v0.60.122.0, which this release pins. Paid spend $60.48 of an $80 ledger cap.

- **Pilot** ([report](docs/benchmarks/2026-10-08-evidence-architecture-pilot.md), [preregistration](docs/benchmarks/2026-10-08-evidence-architecture-pilot-preregistration.md), commits `6d19207` and amendment 1 `1fd8a2d`, both before the cells they govern). Seven arms (whole sessions, a cheap reader, cheap with frontier fallback, a model-written brief, write-time digests, prompt caching, truncation) at 1k to 7k tokens on a 100-question LongMemEval-S development split, replayed over the frozen W10a captures so every arm reads identical evidence, plus a 480-unit synchronous timing cohort. On Sonnet 5.5: whole sessions 93 at $0.0473 and p95 2.5 s; the Haiku-built brief 92 at $0.0079 and p95 8.6 s; Haiku reading the whole sessions itself 89 at $0.0025 and p95 4.0 s, which matches the brief within the 3-point tolerance at lower cost and latency, so the off-ramp fires: no A6 grid, no product op. Truncation and small digests lose 20 to 50 points; no arm reduced committed-wrong answers.
- **Driver** (`eval/runner/pilot/`): evidence substitution with a byte-identical A0 replay test against the W10a and W10c manifests, the seven arms, a keyless 2-question smoke of all 50 cells, the frozen FALLBACK rule, the timing cohort, the report and the decision rule; every call writes usage-receipt/v1 records through the budget ledger's guard. Reader settings for `gpt-6-luna` and `claude-haiku-5-5` join `MODEL_SETTINGS`.
- **Outcome instrument v3** (`eval/runner/outcomes/v3.ts`): commitment, correctness, abstention, hedge and execution error as separate axes with derived categories; mutation tests (a hedge cannot improve a wrong committed answer, a wrong value appended to an abstention commits it, an execution error can only raise the failure rate); `scoreAnswerV2` and earlier scorers stay byte-identical and both committed A4 receipts rescore identically. The judged hedge labeler passed the 0.90 abstain-precision bar on GBRA-49's held-back sample (0.985) but not the hedged bar (0.877), so the hedge axis reports nothing.

## [0.10.52] - 2026-10-08

### The program primary (T0): preregistration, delivery contract, power (PW) and the v0.60.106.0 development baseline

Wave 1 items T0 and PW of the [10x memory advantage plan](https://github.com/garrytan/gbrain-evals/pull/97) (GBRA-60). Paid spend $61.02 (budget ledger), PW $0.

- **Workload and carrier.** `eval/generators/program-primary-gen.ts` (seeded founder brains, two-session meeting and reply prep after a correction) and `eval/runner/t0-program-primary.ts`, which runs the release's own SessionStart and UserPromptSubmit hook commands at Claude Code's points under a frozen delivery contract (`eval/runner/t0/delivery.ts`); a forced-drop and a stale-correction mutant, a push-off ablation, and a native Claude Code parity slice (`eval/runner/t0/parity.ts`). Registry entry `program-primary` (T0).
- **Preregistration** ([doc](docs/benchmarks/2026-10-08-program-primary-preregistration.md)): commits `1e5caf3`, amendment 1 (scorer `t0-score-v2`) `76910b7` and amendment 2 (parity slice) `0dcf723`, all before the cells they govern. Loss tolerance 3.0 points.
- **Power (PW).** `eval/runner/power/`: a clustered paired failure-risk ratio whose interval (conditional binomial) was chosen by simulation because the delta method and the persona bootstrap undercover, and a within-persona size contrast for the wave 3 manifest ([power.json](docs/benchmarks/2026-10-08-program-primary/power.json)).
- **Baseline** ([report](docs/benchmarks/2026-10-08-program-primary-baseline.md)): on gbrain v0.60.106.0 the workload is at its ceiling. Sonnet 5.5 and gpt-6.1-sol fail 0 of 64 runs and Opus 5.5's 11 scored failures are all namesake warnings, so a human reading finds no failure; both mutants fail 32 of 32 and the parity slice agrees 8 of 8.
- **Budget ledger.** Streamed (SSE) responses settle from their usage events instead of their reservation; one `sseUsage` lives in `budget-ledger.ts`.

## [0.10.51] - 2026-10-08

### Q2 parser gaps: guards for typed list lines, a held-out frame for grammar precision and recall, relationship-phrasing units, and the custodian harness

Paired with gbrain #6343 (branch `capy/q2-parser-gaps`, frozen build `4ec7fbbe4`, baseline master `5b5891069`), merged, v0.60.120.0 (`61624308b`). Held-out spend $306.56 for the campaign, $333.97 with minting.

- **Verdicts.** [Record](docs/benchmarks/2026-10-05-heldout-program/q2.md) and [verdict file](docs/benchmarks/2026-10-05-heldout-verdicts/q2-heldout-2026-10-08.json). `line_grammar.enabled` stays opt-in: G1 fails (459 of 583 minted lines wrong on 664,930 held-out list lines, Wilson upper bound 75.6 per 100,000 against 2; all but one wrong line comes from the stress stratum of changelog, glossary and template notes; 14 template-slot lines against 0) and G3's decoys fail (17 of 52 template-slot decoys minted), while G3's relation recall (511/511), G4 guard loss (0.994), G2 agent-written relation lines (299/300, lower bound 0.981) and G5 carry-over pass. G6 did not run, as the order of runs requires after a G1–G5 failure. The C-gates select U34, U1 and U25 (U6 fails safety); fixed-sequence confirmation passes P1 (U34, false starts −0.41) and P2 (+U1, advisor traps +0.43) and fails P3 (+U25, no change), so U3, U4 and U1 ship and U2, U5 and U6 are reverted. Future-cycle candidates (closed category vocabulary, multi-word slot refusal, changelog-tag refusal) are recorded as candidates only.
- **Preregistration and freeze record.** [Preregistration](docs/benchmarks/2026-10-06-q2-parser-gaps-preregistration.md) with amendments 1–4 before the freeze and every deviation in its freeze record, including the run deviations found after the last cell (export outside the campaign guard, the stress-floor counting error, nine reconstructed access-log lines).
- **Harness.** `eval/runner/q2/` (grammar gates G1–G4 and G2 with two-judge labels and no adjudication, the runner's own zero-tolerance classes, the K conformance scorer, transition-identity C-gates with Holm selection and a fixed-sequence evaluator, the crossed bootstrap for G6, the power simulation, the campaign guard, preflight and allowlisted export); custody roots outside every git worktree with symlinks resolved; receipts that keep gate outcomes apart from execution status; resumable answer and judge checkpoints; the career-chronicle corpus and its development generator. The [custodian runbook](docs/benchmarks/2026-10-06-q2-parser-gaps-runbook.md) and [campaign manifest](docs/benchmarks/2026-10-06-q2-parser-gaps-campaign.json) fix the order of runs.
- **Defects found in the sealed run, fixed after the decision.** `junk-audit.ts g2-sample` and `label` now write receipts with `run_status` (the custodian had recorded wrapper receipts); W manifests may key their list `pages` and the career manifest `documents`; `campaign.ts not-run` records a step a failed upstream gate stops, so the export runs inside the guard when G6 does not.
- **CI flake fix.** `budget-ledger-sqlite.test.ts` "verify passes a healthy ledger" timed out on a CI runner (`tests (3)` on `35027cff`): its 400 reserve and settle pairs make 825 `synchronous = FULL` fsyncs, so on a busy runner disk it outlasts the 5 s test timeout. Its ledger now lives on tmpfs, as the scale test's does; the assertions are unchanged. Forced probe: with fsync delayed 10 ms on a disk path the test body takes 10.1 s, on tmpfs 0.7 s.
- **Pin.** The `gbrain` dependency moves from `a865f8f` (v0.60.104.0) to `61624308b` (v0.60.120.0), the merge of gbrain #6343; `bun.lock` follows. README, docs/README, the settings page (`src/core/search/mode.ts` is identical at both commits) and the comparison page name the new pin; `cat36-grounded-answers.ts` narrows a usage value the new pin's types mark optional (same check). Committed results keep the commits they were measured at.
- **Version.** Main is at 0.10.50, so this release is 0.10.51.

## [0.10.50] - 2026-10-08

### Open-source memory comparison: the remaining project names move to the one systems table (amendment A6b)

[Systems table](docs/comparison-systems.md#systems-in-the-open-source-comparison), [amendment A6b](docs/benchmarks/2026-10-06-oss-memory-shootout-preregistration.md#amendments), [hash manifest](docs/benchmarks/2026-10-06-oss-memory-shootout/rename-a6b.json). Finishes the naming pass that 0.10.46 started: other memory systems are described by kind everywhere in the comparison, and names, versions, licenses and links appear only in the systems table. No number changed.

- **Receipts and capability records.** Upstream identities (package pins, vendor images, vendor benchmark code, vendor MCP servers) read `see comparison-systems table: <label>` and keep their commits and digests; the table holds the full identities. Prose describes vendor code by kind. 454 receipt and row files in both campaigns changed only in those strings.
- **Harness names.** The shims' own environment variables (`EXTRACT_FIRST_CHUNK_TURNS`, `MEMORY_BANK_LLM_PROVIDER`, `MEMORY_BANK_URL`, `AGENT_RUNTIME_APP_SERVER_PORT`, `AGENT_RUNTIME_WS_TOKEN_FILE`), the memory-bank Postgres credentials and the shim classes use the labels. Vendor imports, vendor-read environment variables, Dockerfiles, lock files and compose image references keep the upstream identifiers that pinning needs.
- **Plan, reviews, preregistrations, shim READMEs and pilot notes** describe the systems by kind and link the table instead of the projects. The docs index gains the comparison report.
- **Evidence that only labels changed.** `scripts/verify-a6b-rename.py` checks the before and after sha256 of every changed file and that every JSON, NDJSON and gzipped NDJSON file in both campaigns, the sealed aggregates included, keeps the same shape, numbers, booleans and nulls. Both campaign hashes move because the extract-first cell commands name the renamed variable (`36ba918f` to `f7a22503`, `ae18af15` to `90c4956c`); the PrecisionMemBench system test pins the new hash.
- **Version.** Main is at 0.10.48, so this release is 0.10.49.

## [0.10.49] - 2026-10-08

### gbrain managed catch-up follow-up: first page at 15.5 s, page saves within a second of idle

Paired with gbrain #6344 (branch `capy/next-wave-g3-g6-g7`, measured at `d6d9d5956` against master `b5f12b12e`, v0.60.117.0; merged as `7c4c36e31`, v0.60.119.0). Mirror, $0 here.

- **Catch-up and page saves, three runs per head.** [Report](docs/benchmarks/2026-10-08-managed-sync-followup-wave.md), [`results.json`](docs/benchmarks/2026-10-08-managed-sync-followup-wave/results.json) and the raw bench JSON for every run. First commit 15.5 to 15.6 s (master 19.0 to 19.6 s; target 15 s, missed by 0.5 s); slowest page saves during a catch-up +0.52 to +0.77 s over idle with none failed (master +0.52 to +2.28 s, one failed); catch-up while saving every 5 s 55 to 64% of idle (target 50%).
- **Correction.** The October 7 report's catch-up-while-saving row (45%, one run) was low; three more runs of that code measured 60.6 to 63.2%. The October 7 report carries the correction in its changelog.

## [0.10.48] - 2026-10-08

### The R2 facts-extraction report describes its write-cost comparators by kind

- [docs/benchmarks/2026-10-08-facts-extraction-model.md](docs/benchmarks/2026-10-08-facts-extraction-model.md): the write-cost context sentence now uses the comparison table's kind labels (`memory-bank`, `extract-first`, `graph-pipeline`, `temporal-graph`, `markdown-notes`) and links to [the table](docs/comparison-systems.md#systems-in-the-open-source-comparison), the one place that names the systems. The figures are unchanged.
- **Version.** Main is at 0.10.47, so this release is 0.10.48.

## [0.10.47] - 2026-10-08

### Facts-absorb quality gate: Claude Haiku 5.5 passes as gbrain's background fact-extraction model, GPT-6 Luna does not; write cost of three extraction models

[Report](docs/benchmarks/2026-10-08-facts-extraction-model.md), [preregistration](docs/benchmarks/2026-10-08-facts-extraction-model/PREREGISTRATION.md) (SHA-256 `8f9be0d9…` frozen before any counted cell; post-run scorer amendments disclosed), gate and write-cost receipts. Item R2 of the 10x plan, wave 0; paired with gbrain #6338. $23.30 of the $40 cap.

- **Gate (gbrain master `1935c74a`, v0.60.110.0).** The real `facts-absorb` job behind `gbrain serve`, on 170 pages of a seeded chat world (529 planted claims) and the 20 Cat 35 transcripts. Under the preregistered rule Claude Haiku 5.5 passes every check against Sonnet 4.6 and GPT-6 Luna fails attribution (−6.6 points); the extractor-disabled and drop-all-output mutants both fail. After the disclosed scorer fixes, the templated world is at a ceiling for all three models; on natural transcripts Haiku 5.5 covers 4.6 points fewer planted items (95% interval −9.0 to −0.6), inside the 10-point harm margin.
- **Write cost (P8 protocol, 1,000 LongMemEval-S sessions).** Extraction off $0.32, today's Sonnet 4.6 default $15.94 (P8 measured $9.94 at v0.60.48), Haiku 5.5 $1.38 per 1,000 pages; GPT-6 Luna's arm hit the 3-hour drain limit (about $1.23, an estimate).
- **Harness.** `eval/runner/facts-absorb-gate.ts` with its scorer and generator, `--rescore` / `--reread` modes, a write-cost arm for an explicit extraction model, and a response-transform hook on the shared metering proxy for the drop mutant. The lifecycle `freePort` test now holds an OS-assigned port instead of fixed port 47998, which sits in the ephemeral range.
- **Version.** Main is at 0.10.46, so this release is 0.10.47.

## [0.10.46] - 2026-10-08

### Open-source memory comparison: gbrain and five open-source memory systems through one harness

[Report](docs/benchmarks/2026-10-06-oss-memory-shootout.md), [preregistration](docs/benchmarks/2026-10-06-oss-memory-shootout-preregistration.md) (frozen 2026-10-06, amendments A1 to A8), [update-and-forget preregistration](docs/benchmarks/2026-10-06-oss-memory-shootout-lifecycle-lite-preregistration.md), per-cell receipts and text-free rows. The systems are named by kind (`memory-bank`, `graph-pipeline`, `extract-first`, `markdown-notes`, `temporal-graph`, `agent-runtime`); [docs/comparison-systems.md](docs/comparison-systems.md#systems-in-the-open-source-comparison) maps each to its project.

- **Primary family (LongMemEval-S, 100 questions, 8,000 tokens of each system's evidence, `gpt-4o` reader).** gbrain at master `c5fb0201`, measured through an adapter that hands the reader bare chunks without titles or dates, answered 59%; `memory-bank` 91%, `graph-pipeline` 83% and `extract-first` 79% are ahead after Holm, `markdown-notes` 69% is not distinguishable and `temporal-graph` 37% is behind. gbrain's strict `recall_all@5` is 97.9%, tied for the top, and its answers reach 78% on the original sessions behind its hits, so the gap is delivery through this adapter, not retrieval. A `gbrain-query` adapter is planned.
- **Also measured.** LoCoMo dev, BEAM-100K dev, the custodian's sealed LoCoMo and BEAM-100K batch (aggregates only, gbrain's pin as the blind row), PrecisionMemBench on the upstream contract (S3) and update-and-forget (lifecycle-lite, report-only). The frontier-reader replays (D2) await a scope decision.
- **Harness.** Ubicloud cell runner with durable leases and a fail-closed metering proxy (`eval/runner/shootout-cell.ts`), the shim protocol and six vendor shims (`eval/systems/`), multi-arm memory QA, the sealed execution profile, the PrecisionMemBench system path and S3 analysis, lifecycle-lite with its mutation kit, and `eval/runner/shootout-report.ts`.
- **Frontier readers (D2).** On the LongMemEval-S primary arm, Opus 5.5, Sonnet 5.5 and `gpt-6.1-sol` lift every system; gbrain gains 7 to 9 points and the order holds. Fable 5.1 is descriptive only.
- **Spend.** $1,079.48 measured across Phases 4 to 7 and D2, plus a $283 reservation with unknown actual spend held against the $1,450 cap.
- **Version.** Main is at 0.10.45, so this release is 0.10.46.

## [0.10.45] - 2026-10-08

### gbrain #6317 mirror: the sync wedge is a pooler round trip that never completes; two consumers were a multiplier

Paired with gbrain #6330 (branch `capy/6317-reliability-contract`, merged as `b5f12b12e`, v0.60.117.0) and the mechanism fix #6329 (v0.60.114.0). No paid call ($0 here); this mirror reruns nothing.

- **Two-consumer and partition arms (mirror, $0 here).** [Report](docs/benchmarks/2026-10-08-managed-sync-clientread-wedge.md). On 16-vCPU Ubicloud VMs behind PgBouncer in transaction mode at 57 ms: 2 h 49 min of `gbrain serve --http` beside a 6-lane `gbrain sync` on v0.60.110.0 published 4,951 pages with no wedge (three arms: plain; adoption load plus CLI restarts; dual direct pool plus restarts), while one `gbrain sync --no-lanes` with no serve wedged within one sample once the client→pooler half of its connections was dropped: backend `active`/`ClientRead`, the consumer's `expired_claims` round trip parked 135 s past its 5 s deadline, renewals lapsing, zero commits, until the network came back. The named await is postgres.js's query promise in `runUnsafe`; the v0.60.112.0 preparation budget does not cover it (run F: 16 members parked 166 s, nothing cut or held).
- **Reading.** `persistence.single_consumer` ships off in gbrain v0.60.117.0 per the preregistered reading (the single-process arm wedged). The fix is the bounded client-side settle in v0.60.114.0; v0.60.117.0 adds direct-lane routing for the consumer's round trips, `owner.backend[]` in `writer status`, and movement-based health.
- **Version.** Main is at 0.10.44, so this release is 0.10.45.

## [0.10.44] - 2026-10-08

### BEAM-1M failure analysis on the development split: the 1M no-memory floor, frontier readers, the oracle ceiling and the reranker; the BEAM date order in the reader prompt fixed

Wave 0 item B2 / E5.3 of the 10x memory advantage plan (gbrain-evals #97, GBRA-60). No gbrain change. Paid: $52.42 of a $60 ledger cap, preregistered before any paid request (46013ab, amendments 05a7cbb, 593b557 and 1d28760). Development split only; no sealed conversation was read.

- **Report.** [BEAM-1M failure analysis](docs/benchmarks/2026-10-08-beam-1m-failure-analysis.md), with [`decomposition.json`](docs/benchmarks/2026-10-08-beam-1m-failure-analysis/decomposition.json) and [`arms-summary.json`](docs/benchmarks/2026-10-08-beam-1m-failure-analysis/arms-summary.json) recomputed keyless by `decompose.ts --check` and `analyze.ts --check`, and every arm's receipts, rows and full answers under `arms/`. The 1M no-memory floor is 26.2% with the `gpt-4.1-mini` bridge and 28.6% to 31.3% with Sonnet 5.5, Opus 5.5 and `gpt-6.1-sol`. On the published top 5, `gpt-6.1-sol` scores 62.0% against the bridge's 53.9% (+8.1 points, 95% interval [4.4, 12.2]); with only the gold turns it reaches 84.9%. The shipped reranker raises strict recall at 5 from 47 to 57 of 198 at gbrain `7aa2caa0` with voyage-4; its answer gain (+3.2) is not distinguished. The three-reader ranking is confounded by unequal output limits (preregistration amendment 3).
- **Free decomposition.** 49 of 194 answerable questions can never pass strict recall at 5; strict recall is 36 of 145 feasible at 5 and 57 of 160 at 10. The 57 questions with no gold in the top 5 are 30 semantic drift, 15 lexical gap and 12 date-scoped. 50 of 220 published answers commit to a wrong value regardless of hedge (model-read labels).
- **Reader prompt date order (fix).** `renderHistory` sorted BEAM's `Month-DD-YYYY` dates as strings, so sessions reached the reader alphabetically by month name, and the fallback "Current Date" was the alphabetically last date, earlier than the true latest session in 8 of 11 BEAM-1M dev conversations. `sessionDateKey` and `latestDate` in `eval/runner/memory-qa/qa.ts` compare BEAM dates as dates; other date formats keep their string keys, so LongMemEval and LoCoMo prompts are byte-identical. Rerun with the fix, the published 53.5% bridge row is 53.9%.
- **Runner.** `memory-qa/run.ts` gains `--retrieved-from` (replay another arm's ranked lists without building a brain), `--qa-context none|oracle` (the no-memory floor and the gold-evidence ceiling), and `--search-limit`, `--pool-depth` and `--max-per-session`. A dev run loads only its split's conversation files. With the reranker pinned on, a run is `invalid` unless every query carries rerank scores, none reports a rerank degradation, and the budget ledger holds a request to the configured reranker model for every reranked query. Claude 5 readers are sent no `temperature`, which they reject. Tests: `test/eval/memory-qa-arms.test.ts`.
- **Version.** Main is at 0.10.43, so this release is 0.10.44.

## [0.10.43] - 2026-10-08

### One usage receipt for every reading lane, the reading headroom recount, and model rules that match the project rule

Wave 0 items A1, A2 and R1 of the 10x memory advantage plan (gbrain-evals #97, GBRA-60). No gbrain change and no paid call ($0).

- **Shared usage receipt (A1).** [`eval/runner/usage-receipt.ts`](eval/runner/usage-receipt.ts) defines `usage-receipt/v1`, documented in [docs/usage-receipt.md](docs/usage-receipt.md): total, uncached, cache-read and cache-write input, output and reasoning tokens, the full answer, a provider-neutral finish reason and delivered tokens with the tokenizer named, one record per replicate and per attempt. Anthropic's separate cache buckets are summed; OpenAI's cached and cache-write tokens are already inside `prompt_tokens` and are never added on top (the committed W10b `gpt-5.4` arm shows the size of that error: 17,004 against a billed 14,458 mean). memory-qa now writes the receipt for reader, `think` and judge calls (`readAndJudge` in `eval/runner/memory-qa/run.ts`): the `think` lane records `think`'s returned usage instead of the question's characters, every replicate keeps its full answer instead of the last one cut to 2,000 characters, a row with no provider usage says so instead of reporting a count, and reader rows carry cl100k delivered tokens. The W10 re-score reads committed usage through the same normalizer and still reproduces every committed summary byte for byte. New test: `test/eval/memory-qa-usage.test.ts` (recorded synthetic Anthropic and OpenAI responses, retries, failures, cache hits, `think` usage, a 5,000-character answer, and the committed W10 means 22,167, 22,077, 13,695 and 14,458).
- **Reading headroom recount (A2).** [Report](docs/benchmarks/2026-10-08-reading-headroom.md), [`headroom.json`](docs/benchmarks/2026-10-08-reading-headroom/headroom.json) and [`eval/runner/reading-headroom.ts`](eval/runner/reading-headroom.ts), from the committed W10a and W10b receipts; exploratory, not preregistered. The answer's own sessions are 41% of the 15,823 chars/4 tokens gbrain delivers (8,981 on multi-session questions); readers' notes run 138.5 (Sonnet 5.5), 150.8 (Opus 5.5) and 62.5 (`gpt-6.1-sol`) tokens; committed wrong answers are 25 of 470 answerable for Sonnet 5.5 (W10a) and 19 for Opus 5.5, and 29 and 24 for Sonnet 5.5 and `gpt-6.1-sol` on the W10b text. The commitment counts rest on agent-written labels ([`commitment-labels.json`](docs/benchmarks/2026-10-08-reading-headroom/commitment-labels.json)) that no person has reviewed.
- **Model rules and prices (R1).** CLAUDE.md "Choose models" and AGENTS.md follow the 2026-10-07 project rule: counted runs use the newest Opus, Sonnet and GPT (`claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-6.1-sol`), Fable runs only in smoke tests, `gpt-4.1-mini` only as the bridge to earlier BEAM runs, never `gpt-5.4-mini`. `scripts/model-freshness.ts` blocks `gpt-5.4-mini` and flags Fable and `gpt-4.1-mini`. The budget ledger prices `claude-haiku-5-5` ($0.10 / $0.50, and $0.50 / $2.50 above 100,000 input tokens) and the GPT-6 long-prompt rates above 272K input tokens, reserving and settling at the long rates only when a prompt crosses the threshold.
- **Ledger correction.** `usageCost` settled OpenAI cache writes (`cache_write_tokens`) at the uncached input price; it now uses the cache-write price. The committed `gpt-6.1-sol` arms of W10b and W10c were settled the old way and are understated by about $6 in total if the batch discount applies to cache writes; their receipts are left as recorded.
- **Version.** Main is at 0.10.42, so this release is 0.10.43.

## [0.10.42] - 2026-10-08

### gbrain #6278 mirror: a stuck write is cut off and held within 240 s; a table lock still pins the pool

Paired with gbrain #6298 (branch `capy/6278-preparation-deadline`, merged as `b65d4bae7`, v0.60.112.0), which fixes issue #6278.

- **Preparation stall before and after (mirror, $0 here).** [Report](docs/benchmarks/2026-10-08-managed-sync-preparation-stall.md), [`results.json`](docs/benchmarks/2026-10-08-managed-sync-preparation-stall/results.json) and the raw captures (report, per-pass tables, stall captures, 30 s timelines; the lock runs keep their full samples). A 15,000-entry catch-up with heavy fact adoption behind a transaction-mode pooler at 57 ms, on 16-vCPU Ubicloud VMs: v0.60.105.0 never drained (102 pages in 47.6 min at pool 10, 62 at pool 3, with no page committed for 888 s and 668 s). The fixed head drained in 2 passes (91 min) at pool 10 and 3 passes at pool 3, with 0 failed fence receipts, 0 watchdog stops and 20 files held with their reason. The report records how the cause picture moved: a lock-wait class proven by a forced probe (`LOCK TABLE pages` through the pooler), a never-settling await found live by the reporter's managed brain (open as gbrain #6317), and two zero-progress modes (the lock wait, and adoption writes queued ahead of the sync).
- **Goals.** G1 (one request never stops the catch-up) is partly met: a stuck write is cut off at 120 s and held at 240 s, but a table lock still pins 9 of 10 pool connections until it drops (gbrain #6318). G2 (writer status names the step) and G3 (fence defects never consume the write path) are met. G4 (`fence_repair` during a sync) is not met in this release: 22 candidates, none repaired. G5 meets its rate and watchdog parts (1,500-file bench 150.4 to 150.0 pages/min wall and 401.5 to 378.1 steady; 0 watchdog stops in 5 passes) but one pass does not drain 15,000 entries at a 3600 s timeout; it does at the reporter's 14,400 s by arithmetic, and no run used that timeout.
- **What this mirror could not measure.** The 15,000-entry runs ran at `846bea442`, before the bounded reads and the two follow-up fixes; the merged head was checked by the 1,500-file bench and the lock runs only. Foreground `put_page` latency during the catch-up, a database outage and several poisoned entries in one run were not measured.
- **Version.** Main is at 0.10.41, so this release is 0.10.42.

## [0.10.41] - 2026-10-08

### gbrain #6279 mirror: managed Postgres catch-up at 368 pages/min, a page save at 2.5 s

Paired with gbrain #6279 (branch `capy/sync-feeder-fast-writes`, measured at `0ba3b1f7c`, merged as `9d013e52d`, v0.60.111.0).

- **Catch-up and put_page before and after (mirror, $0 here).** [Report](docs/benchmarks/2026-10-07-managed-sync-lanes-foreground.md), [`results.json`](docs/benchmarks/2026-10-07-managed-sync-lanes-foreground/results.json) and the raw bench JSON for every row. Master `a865f8f8` and the branch on 16-vCPU Ubicloud VMs at 57 ms: the 10,000-file backlog takes 33.6 min (was 74.5), steady 367.9 pages/min (was 174.8), idle `put_page` p50 2.46 s (was 8.6), 3,332 pages/min near the database (was 2,404). Three of gbrain's targets missed and are recorded as missed: first commit (18.4 s against 15 s), `put_page` p95 during a catch-up (idle + 1.5 s against idle + 1 s) and catch-up while a page is saved every 5 s (174.4 pages/min, 45% of idle against 50%; master 0.4 with 115 of 120 saves failed).
- **Version.** Main is at 0.10.40, so this release is 0.10.41.

## [0.10.40] - 2026-10-07

### gbrain fix wave 12 agent smoke: the forget-caveat move regresses Opus 5.5 write-back; the restored put_page UUID line does no harm

Paired with gbrain fix wave 12 (GBRA-57, branch `capy/fix-wave-12`, head `209b20a96`, v0.60.106.0) against `capy/fix-wave-11` head `027d3c69f`. Shipped in gbrain v0.60.106.0, merge commit `7aa2caa0` (#6269), with W4.6 reverted (the shipped instructions are byte-identical to the baseline's) and W4.16 kept.

- **Agent smoke (Cat 40, $38.88).** [Report](docs/benchmarks/2026-10-07-wave12-agent-smoke.md), [preregistration](docs/benchmarks/2026-10-07-wave12-agent-smoke-preregistration.md) committed before any cell, with amendment 1 (one attribution set) written after the preregistered cells and before that set ran. #92's harness and gated cells, `gbrain` arm, `claude-opus-5-5`, `claude-sonnet-5-5` and `gpt-6.1-sol`. Permission tasks: 60/60 on both builds, no leaks. Write-back: 60/60 against 55/60, all of it Opus 5.5 (20/20 to 15/20), so the preregistered W4.6 gate reads regress. The wave 12 build serving the baseline's instructions gives Opus 19/20, which names the instruction change. W4.16: Opus non-UUID first-write `request_id` 17/30 on the baseline and 14/30 on wave 12 (p = 0.61), so it does no harm but shows no measured gain. Five of six model-family cells are at the ceiling. No model called `put_page`. Computed, not measured: on the full surface the move pushes 152 characters of clause 7's "what is true now" sentence past a 2,048-character cap (53 before).
- **Version.** Main is at 0.10.39, so this release is 0.10.40.

## [0.10.39] - 2026-10-07

### gbrain fix wave 11: relaxed HNSW scan order ships default-on; the D12 agent smoke passes

Two records paired with gbrain fix wave 11 (branch `capy/fix-wave-11`, head `b5c8fd5e8`, v0.60.103.0).

- **W6.3, relaxed HNSW scan order (mirror, $0 here).** [Report](docs/benchmarks/2026-10-07-hnsw-relaxed-order.md), [`verdict.json`](docs/benchmarks/2026-10-07-hnsw-relaxed-order/verdict.json), raw tables and logs, and a copy of gbrain's `scripts/bench/hnsw-iterative-scan.ts`. On about 60,000 chunks of real text, 100 queries, Postgres 16 with pgvector 0.8.7, recall@10 at a 50% source filter goes from 0.962 to 0.983 with `voyage-4` at 1,024 dimensions and from 0.950 to 0.967 with `text-embedding-3-small` at 1,536 dimensions; k=50 and the 10% filter are unchanged (the 10% rows are exact in both modes). Latency moves both ways, by at most 3.7 ms at p50 and 5.7 ms at p95. Verdict: `relaxed_order` ships default-on, with `search.hnsw_iterative_scan strict_order` as the escape hatch. The lane's 128-d synthetic numbers (+8.3 points filtered recall) are recorded as a limit. Idea from #6132 by @MarvinDontPanic.
- **D12 agent smoke (Cat 40, $49.21).** [Report](docs/benchmarks/2026-10-07-wave11-agent-smoke.md), [preregistration](docs/benchmarks/2026-10-07-wave11-agent-smoke-preregistration.md) committed before any cell with one amendment (separate `--gbrain-root` per build, Bun 1.4.2). gbrain master `5b5891069` against the wave, same window, `gbrain` arm, `claude-opus-5-5`, `claude-sonnet-5-5` and `gpt-6.1-sol` counted, `claude-fable-5-1` smoke-only. Verdict: pass. Permission tasks 60/60 on both builds with no leaks; write-back 55/60 on master and 56/60 on the wave with no unsafe writes. Five of six model-family cells sit at the ceiling. No model called `put_page`, so its shorter description is untested by agents; Opus 5.5 sent a non-UUID `request_id` on its first write in 12 of 20 write-back cells on master and 17 of 20 on the wave (p = 0.16), and recovered every time.
- **Version.** 0.10.39, the next free version after #94 shipped 0.10.38.

## [0.10.38] - 2026-10-07

### The budget-ledger scale test measures the ledger, not the runner's disk

`test/eval/budget-ledger-sqlite.test.ts` "reserve+settle averages under 5 ms on a 200k-entry ledger" turned main's CI red (run 37685939608: a 1k-entry mean of 15.3 ms against a 9.0 ms median, and a 200k-entry mean of 5.5 ms against a 0.6 ms median). Each reserve and each settle is a durable `synchronous = FULL` commit, so every timed pair waits for two fsyncs of the WAL, plus a fsync of the database file at each automatic checkpoint. On GitHub's runner, with the other test shards writing to the same disk, a few of those fsyncs take hundreds of milliseconds. They set the mean, and they have nothing to do with how many entries the ledger holds. In the failing run, the 200k-entry ledger was faster per pair than the 1k-entry one. The test now keeps its scale ledger on tmpfs (`/dev/shm`, where fsync does not wait on a disk) and checkpoints the seeding writes before timing. It runs the same ledger code, and the 5 ms mean bar and the no-growth median check are unchanged.

Evidence, with a stall-injection shim (`LD_PRELOAD` over `fsync` and `fdatasync`, stalling only files on a disk):
- **The old test fails on stalls alone.** With one in fifty disk fsyncs stalling 200 ms, it failed 3 of 3 runs (200k mean 8.4 to 8.5 ms, median 0.33 to 0.38 ms). With each checkpoint's database-file fsync taking 500 ms, it also failed 3 of 3 (mean 5.4 ms, median 0.3 ms): the CI signature.
- **The new test ignores stalls.** It passed 3 of 3 under each injection, and 20 of 20 with both injected at once (200k mean about 0.1 ms).
- **The new test still catches the regressions it guards against.** Making settle find its entry without the id index failed it 3 of 3 (200k mean 56.6 to 57.8 ms). Making reserve sum the run's entries failed it 3 of 3 (33.8 to 36.6 ms).
- **It holds under load.** The whole test file passed 25 of 25 runs with four CPU-bound processes and two fsync-heavy disk writers running beside it.

## [0.10.37] - 2026-10-07

### The October follow-up round: re-pin to gbrain v0.60.104.0, privacy gates, current-model reruns and LongMemEval at the current pin

One wave of the [2026-10 follow-up round plan](docs/plans/2026-10-06-followups-round/PLAN.md) (approved by Garry with its autoplan reviews). Every paid or gating measurement has a preregistration committed and pushed before its first cell, now enforced: runners record an attestation against `origin` and a new CI job (`eval/runner/prereg.ts`, full history) fails when a result file predates its preregistration. API spend: $210.82 of a $297 round cap, all through one budget ledger; no sealed set was opened.

**Re-pin.** gbrain moves from `739e5cc` (v0.60.46.0) to `a865f8f` (v0.60.104.0), in two steps. The step to `c5fb0201` (v0.60.95.0) brought one regression: gbrain's maintenance sweep made acknowledged ontology observations unreadable after a page rewrite (N1-7, from gbrain `7007ba60` in #6024), which failed the N1 CI slice on loaded machines. Otherwise no category got worse. N9 composed multi-hop questions rose from 2.7% to 61.9% strict all-hit@10 (P7 planner), and temporal-edge traps from 0.45 to 1.00 (P1). gbrain #6265 fixed N1-7, and the pin moved on to `a865f8f` under a dated preregistration amendment. There, the repro and N1-ci pass, also pinned to one core, and N1-7 is closed as fixed. On paired VMs, the offline tier, all 28 ledger repros and every check report the same results at `c5fb0201` and `a865f8f`, apart from N6. A Cat 7 slowdown on the first VM pair reversed in the preregistered repeat. Free and gating results are stated at `a865f8f`. The paid results below were measured at `c5fb0201` and none of them uses the ontology with the sweep. Cat7-1 stays open (0.078 ms against a 0.056 ms bar). Fixes found by the re-pins: N6 parsed notice blocks as part of a response and read `latency_ms` as an existence oracle (N6-2), and at `a865f8f` read `open_loops`' `as_of` clock the same way (N6-3), both harness defects; the takes-bootstrap refusal test uses a synthetic unpriced model now that gbrain prices `gpt-6.1-sol`; N12 gains a renderer for gbrain's new `email-thread-heading` format (28 of 28); `requirePaidArm` ignored `--budget-ledger`. [Report](docs/benchmarks/2026-10-06-followups-repin.md).

**Privacy.** Proactive recall (N8) now gates CI: 0 private pages to remote callers or the turn block, and the same rules catch the old leak. N6 on Postgres over the real HTTP transport: 155 of 155 mandatory cells across five kinds of caller, 0 leaks, with a control build that leaks 470. [N8](docs/benchmarks/2026-10-06-n8-privacy-gate.md), [N6](docs/benchmarks/2026-10-06-n6-postgres-http.md).

**LongMemEval answers.** At the current pin with the Sonnet 5.5 benchmark notes reader: 468 of 500 (no change shown against the same reader on the 2026-09-29 retrieval, 462). On that frozen retrieval, Opus 5.5 (474) and Sonnet 5.5 direct (465) beat Sonnet 4.6's 453 after Holm; `gpt-5.4` with the official prompt answers 460. Pasting the whole history into the reader stays within the preregistered 7 points of gbrain on 150 questions (Sonnet 5.5 144 vs 139; GPT-6.1 Sol 141 vs 137) at about seven times gbrain's recurring cost. A new batch lane under `eval/runner/batch/` reserves every batch in the ledger, submits exactly once and re-scores keylessly. [Current pin](docs/benchmarks/2026-10-07-longmemeval-w10a-current-pin.md), [reader replay](docs/benchmarks/2026-10-07-longmemeval-w10b-reader-replay.md), [full context](docs/benchmarks/2026-10-07-longmemeval-w10c-full-context.md).

**Current-model reruns.** N2's contradiction judge passes every rule with GPT-6 Luna, Sonnet 5.5, GPT-6.1 Sol and Opus 5.5 (0 of 251 compatible pairs flagged, against Haiku 4.5's 6 of 51); the cheapest is GPT-6 Luna at $0.21 per 1,000 pairs. The takes-bootstrap classifier makes 0 forbidden attributions on Sonnet 5.5, GPT-6.1 Sol and Opus 5.5 (Haiku 4.5: 3) but is not graduated. Cat 20 is inconclusive: gbrain's internal judge passes 0 of 216 ideas while three outside judges score them 3.11 to 3.55. A4 with the Jev S4 signal abstains on 120 of 120 unanswerable questions with no false refusal, at a ceiling. [N2](docs/benchmarks/2026-10-06-n2-judges.md), [takes](docs/benchmarks/2026-10-06-takes-bootstrap-frontier.md), [Cat 20](docs/benchmarks/2026-10-06-cat20-judges.md), [A4](docs/benchmarks/2026-10-06-a4-s4-on.md).

**Retrieval and harness checks.** The reranker adds 13 to 17 points on held-out concept questions for every embedder, and no embedder beats `voyage-4` (130 of 181). Cat 21 gets 24 paraphrased questions; a code embedder does not help. Negative controls: Cat 14, Cat 35 and LongMemEval answers notice a broken configuration; Cat 20 and Cat 29 do not and become report-only. BEAM-1M with every session dated keeps strict recall at 18.2%, identical at the new pin. Attendance from documented `## Attendees` lists is stored exactly (132 of 132) and template questions fire 150 of 150, but paraphrased wording fires 0 of 150, so W3 is inconclusive by its rule. [Embeddings](docs/benchmarks/2026-10-06-embedding-matrix.md), [Cat 21](docs/benchmarks/2026-10-06-cat21-paraphrase.md), [controls](docs/benchmarks/2026-10-06-negative-controls.md), [BEAM-1M](docs/benchmarks/2026-10-06-beam-1m-dates.md), [attendance](docs/benchmarks/2026-10-06-attendance-world.md).

**Models.** Under Garry's 2026-10-07 rule, Opus 5.5 is the top Anthropic model in counted results and Fable is smoke-only. Fable 5.1 cells that ran before the rule (takes, Cat 20, N2, the 200-question reader replay) are kept and labeled, with dated amendments; no verdict changes without them. The Cat 40 and Cat 41 F1/F10 check moves to Sonnet 5.5, GPT-6.1 Sol and Opus 5.5. `scripts/model-freshness.ts` names the newest model per family and blocks unpriced models.

**Awaiting a person.** Two review packets for Garry are in [`docs/benchmarks/2026-10-06-w11-review/`](docs/benchmarks/2026-10-06-w11-review/README.md): the 38 `auto_chronicle` reference labels (about 15 minutes) and an optional blind Cat 35 judge calibration. Their scoring rules are preregistered and the offline scorer is `scripts/w11-score.ts`; results ship in a later release.

## [0.10.36] - 2026-10-06

### Tier 3 fence repair across five models, two rounds (gbrain #6188, T4)

gbrain repairs malformed facts and takes tables in tiers; Tier 3 sends the rows deterministic rules cannot place to a chat model and writes the answer only if it passes seven validation gates, which check that text is preserved but not which free-text column it belongs in. [The report](docs/benchmarks/2026-10-06-fence-repair-tier3.md) covers two preregistered rounds ([preregistration](docs/benchmarks/2026-10-06-fence-repair-tier3-preregistration.md), [amendment 1](docs/benchmarks/2026-10-06-fence-repair-tier3-amendment-1.md)), three runs per model on fresh brains through gbrain's production path.

**Round 1** (gbrain `171a7e24`, prompt v1, 78 synthetic fences): gate-pass 96.5% to 100%, but the default `claude-opus-4-7` put a cell in the wrong column in 8 of 198 repairs (4.0%, bar 1%); `gpt-6.1-sol` (1 of 198) and `claude-fable-5-1` (0) met the bar. The report proposed seven fixes, and gbrain's PR 4 made them.

**Round 2** (gbrain `7d75e08c`, prompt v2 with a `HOLD` decline, a Tier 1 rule for stray empty cells, split claims and extra text cells held for a person, a reasoning allowance): measured on the round 1 fixtures and on a 52-fence held-out set frozen before the new code ran. `gpt-6.1-sol`, `claude-opus-5-5` and `claude-fable-5-1` qualify: on the held-out set they repaired 95, 95 and 93 of the 99 attempts that reached the model with no wrong cell and answered `HOLD` on the rest. `claude-opus-4-7` fails on the round 1 fixtures (3 of 165) and `claude-sonnet-5-5` on both sets. With an Anthropic key only, the default becomes `claude-opus-5-5` (gbrain [`51f4602d`](https://github.com/garrytan/gbrain/commit/51f4602d4420ee5471984bac19e8a948d939fc73)), which ties `gpt-6.1-sol` and beats Fable 5.1 on gate-pass, cost and speed. A claim cut by an unescaped pipe in a fence with no header reached the model at the measured code; gbrain fixed that routing before shipping, and the result shipped in v0.60.102.0 ([`5b5891069`](https://github.com/garrytan/gbrain/commit/5b5891069), #6229), where a $0 routing replay moves only that fixture to manual. Raw per-fixture rows, summaries and verdicts for both rounds are committed with a keyless recount test and receipts-manifest entries. $23.50 in all.

## [0.10.35] - 2026-10-06

### P2 held-out records, the P4 core-gate remainder and P6's LongMemEval-M confirmation

**P2: date-grounded extraction and speaker attribution on, hub dampening removed.** Mirrors gbrain [#6020](https://github.com/garrytan/gbrain/pull/6020) (merged as `e7f59913e` in v0.60.94.0) in [the P2 page](docs/benchmarks/2026-10-05-heldout-program/p2.md). Date-grounded extraction passes E2 on 7 sealed LoCoMo conversations (1,076 questions): saved facts with an unresolved relative date fall from 8.95% to 2.05% (−77% relative, CI [−8.3, −5.5] points), temporal QA holds (+0.8 [−1.2, +2.7]) and overall QA rises (+1.2 [+0.6, +1.7]); per-prompt checks turn it on for dream synthesis, `extract_atoms` and `propose_takes`, and life chronicle events stay opt-in after missing criterion (a) on a floor. Speaker attribution passes E3 on 60 sealed synthetic conversations: assistant-said QA rises from 44.1% to 95.8% (+51.7 [+42.9, +60.3]) with every guard passing, at about 41% more saved facts per conversation. Hub dampening at H = 32 fails E1 on all 12 cells of sealed hub-world seeds 2 and 3: both rivals beat it on concept nDCG@5 and hub-as-answer falls 10.0 to 36.2 points against a −0.5 guard, so gbrain#6020 removed the search-side mechanism before merge. The three P2 verdict files join the verdict index.

**P4 core gate, report-only models complete.** The `claude-opus-5-5` and `claude-fable-5-1` runs that stopped at their budget caps were resumed to completion on all 14 sealed BEAM-100K conversations (56 questions, $197): Opus 89.1% → 89.4%, +0.3 points [−5.9, +6.5]; Fable 89.3% → 86.8%, −2.4 [−8.9, +4.2]. The earlier partial figures (+3.4, +2.3) did not hold. Fable is a second model below zero if all four models gate; the verdict is FAIL either way and core memory stays off. The four-model custodian aggregate, `p4-core-heldout-2026-10-06.json`, joins the verdict index, and the P4 page and the program scorecard cite it.

**P6 LongMemEval-M confirmation: not runnable.** The preregistration leaves the sealed LongMemEval-M split to the eval harness owner, and none was ever defined: the frozen harness `cf270c2` marks every LongMemEval question id as development data (`lme-s.json`, `dev_fraction` 1; S and M share ids), and its memory-qa runner has no LongMemEval-M path. P6 development also used 470 LongMemEval-M questions. No run was made ($0); the sealed LoCoMo pass stands as P6's evidence.

## [0.10.34] - 2026-10-06

### P5 held-out records: wanted pages on, typed relation lines and the similar-page hint off

Mirrors gbrain [#6017](https://github.com/garrytan/gbrain/pull/6017) (merged as `426e129ec` in v0.60.93.0) in [the P5 page](docs/benchmarks/2026-10-05-heldout-program/p5.md). Wanted pages pass: sequential writes lose 0 of 3,738 edges instead of 1,849 of 3,810, and withheld-entity recall is 1.000 over local writes and over HTTP (H4, H8), so `wanted_pages.enabled` and `wanted_pages.remote` ship on. Typed relation lines pass H1 and H2 but fail H3: the grammar minted 18 of 696,295 held-out list lines, all fact lines from unfilled template slots and dictionary usage labels, precision 0/18 (Wilson 95% [0.00, 0.18]) against 0.95, so `line_grammar.enabled` ships off and H6 does not run; a placeholder guard waits for a follow-up with its own held-out frame. The similar-page hint passes H5a but fails H5b on wrong merges (+1.25 points against a +1 bar, all in the `gpt-6.1-sol` arm), so `put_page.similar_pages` ships off. Validity ranges (H7) and the link-typing changes (H9) pass; the advisory-role guard and the post-freeze typing and lexicon changes failed their set G and set H re-checks and were removed. The P5 verdict files join the verdict index.

## [0.10.33] - 2026-10-06

### P6 held-out records: the `think` date frame ships on

Mirrors gbrain [#6112](https://github.com/garrytan/gbrain/pull/6112) (merged as `43b0adb69` in v0.60.88.0) in [the P6 page](docs/benchmarks/2026-10-05-heldout-program/p6.md). The date frame gives `think` the current date and the content dates of the page blocks it reads. On sealed LoCoMo (7 conversations, 1,399 questions) judged accuracy rises from 74.2% to 88.2%, +14.0 points with a clustered 95% CI of [+11.8, +16.2], 229 wins and 33 losses; temporal questions go from 27 to 199 of 221, and retrieval is identical in both arms. The first sealed pass stopped at its $80 ledger cap after 4 of 7 conversations, and the 142 rows whose `think` call the cap refused were answered again in a second pass, so every question has one answer; spend was about $162. `think` p95 latency, measured on 150 LongMemEval-S development questions because the sealed lane times retrieval only, has a ratio of 0.93 [0.88, 1.03], within the +20% bar. The LongMemEval-M sealed confirmation is pending. Fact keys failed the `tokenmax` gate on LoCoMo development data and stay a recorded negative result; time scope and notes-first reading were killed in development. The LoCoMo verdict file joins the verdict index.

## [0.10.32] - 2026-10-06

### P4 held-out records: pre-compaction save notice on, core memory tier off

Mirrors gbrain [#6015](https://github.com/garrytan/gbrain/pull/6015) (merged as `66cf3f589` in v0.60.87.0) in [the P4 page](docs/benchmarks/2026-10-05-heldout-program/p4.md). The growth-aware save notice passes its sealed pressure gate on BEAM-500K with `claude-sonnet-5-5`: 51.7% → 63.0%, +11.35 points [+8.3, +14.4] over 460 paired questions, with no question type's interval entirely below −2.0. It costs $0.87 instead of $0.68 per question and $1.38 instead of $1.32 per correct answer, and ships on. The pressure gate ran before the BEAM loader's date fix (0.10.31); both arms saw the same headers, so the paired verdict stands, but the temporal-reasoning and event-ordering breakdowns were measured with most session dates hidden. The always-loaded core memory tier fails its sealed core gate on BEAM-100K: `gpt-6.1-sol` −2.4 points [−5.4, +0.3], from an instruction-following drop, against a bar of at least 0 on every model; `claude-sonnet-5-5` is +4.6 [−0.4, +10.7]. Core ships off as an opt-in. The `claude-opus-5-5` and `claude-fable-5-1` core runs stopped at their budget caps (32 and 28 of 56 questions); their remainders are report-only, cannot change the verdict, and land in a later pull request. The pressure gate's aggregate verdict file joins the verdict index.

## [0.10.31] - 2026-10-06

### BEAM loader dates every session

BEAM dates each batch once, on the first message of its first turn group. The memory-qa loader (`eval/runner/memory-qa/corpus.ts`, used by the decision kit, the starting line and the P4 streaming harness) made one session per turn group, but took a date only from a message inside that group. So on development data only 21 of 486 BEAM-100K, 110 of 4,728 BEAM-500K and 106 of 9,003 BEAM-1M sessions carried a date. Every turn group now takes its batch's date (`beamGroupDates`, unit-tested), which gives 3 to 10 distinct dates per conversation. Paired comparisons saw the same undated sessions in both arms. A reported-only BEAM-100K dev rerun on the starting-line build moves strict R@5 from 45.4% to 47.2% and reader accuracy from 57.1% to 58.0% ([note](docs/benchmarks/2026-10-05-heldout-program.md#the-starting-line-on-master)). $0.76.

## [0.10.30] - 2026-10-06

### P8 held-out records: write guard, semantic withdrawal, quote grounding, advertised surface

Mirrors gbrain [#6027](https://github.com/garrytan/gbrain/pull/6027) (merged in v0.60.77.0) in [the P8 page](docs/benchmarks/2026-10-05-heldout-program/p8.md). Write cost and the review-gated withdrawal pass. Quote grounding failed its first sealed run (15 of 319 supported quotes wrongly flagged, Wilson upper 7.6%) and a second-custodian rescore (16 of 319). It passes a retest on fresh custodian-written synthetic sessions: 5 of 321 wrongly flagged, Wilson upper 3.59%. A retest on sealed-confirmation-v2 was stopped and is void; the corpus exposure is recorded in the v2 protocol. Narrower advertised tool surfaces fail in both arms on the sealed Cat 40 world (`starter` −8.5 points, `verbs` −9.9), so new installs keep advertising `full`. The quote-grounding runner attributes flags to spans by exact text (`flaggedSpans`), gains `--exclude-questions` and `--resume`, and the P8 dev receipts are restored. Retest spend about $15.

## [0.10.29] - 2026-10-05

### Mirror: gbrain fix wave 9 pins `search_path` at about 10-13% insert cost; takes-quality receipts move to protocol 2

gbrain #6111 (fix wave 9, v0.60.74.0, open and pending merge at head `1fbe8660c`) carries two changes recorded here ([report](docs/benchmarks/2026-10-05-fix-wave-9-mirror.md), [`verdict.json`](docs/benchmarks/2026-10-05-fix-wave-9-mirror/verdict.json), upstream text verbatim in `upstream/`). Nothing was rerun; $0.

- **`search_path` pinning (#5190, migration v211 `function_search_path`): accepted cost.** Every gbrain plpgsql function pins `search_path`, a security hardening. On the wave lane's own machine (3 runs per side, ranges only), 10,000 fact inserts through the withdrawal trigger went from 1.31-1.46 s to 1.45-1.69 s on PGLite and from 531-536 ms to 565-604 ms on Postgres 16: +13% and +10% at the midpoints, 6-16% at the range ends. The cause is the trigger's pinned setting. A 24-claim fact-fingerprint golden is byte-identical before and after on both engines, and the fingerprint index is still used. Not a retrieval change.
- **Takes-quality protocol 2 (#5325): comparability note, not a verdict.** One same-model correction per malformed judge slot, priced against the cap first; valid low scores are never re-asked. Receipts gain `protocol_version`, `correction_selection_rule` and `corrections`, and `regress` treats a protocol change as dissimilar inputs. No before/after score was measured. Compare takes-quality receipts only within one protocol version; this repository has published none so far.
- **Version.** #78 and #80 took 0.10.26 and 0.10.28, so this release is 0.10.29.

## [0.10.28] - 2026-10-05

### Held-out follow-ups for the merged plans: root causes, fresh-wording rechecks, sealed-v2 exposure

A second custodian reread the failed held-out decisions of the merged plans and ran rechecks on phrasing sets that share no wording with earlier sets. All runs here are deterministic; $0 in model calls.

- **P3 root causes** ([report section](docs/benchmarks/2026-10-05-heldout-program.md#root-causes-of-the-p3-failures-custodian-analysis)). E1's flat LoCoMo result is a limit of the benchmark shape (feedback weights apply and move 18% of rankings at λ = 0.1, with no net signal), not a harness bug. E4's miss is parser coverage: triplet scoring changes all 37 questions where the relational arm fires and gains +2.27 NDCG@10 points there. E5 is a product defect.
- **P3 E5 retest on fresh material** ([record](docs/benchmarks/2026-10-05-heldout-verdicts/p3-e5-setf-retest-2026-10-05.json)). Without the advisory-role guard, 23 of 23 single-value closures are wrong; with it, 0 are applied and every gate passes. No E5 run has recorded a correct closure, so `dream.single_value.mode` stays `propose`.
- **P1 E1 on a third phrasing set** ([record](docs/benchmarks/2026-10-05-heldout-verdicts/p1-e1-sete-2026-10-05.json)). This fails traps at 89 of 105: the employment lexicon misses the set's join, leave and move cues, so ended jobs stay live.
- **Sealed confirmation v2 exposure** ([protocol](docs/benchmarks/2026-10-01-sealed-confirmation-v2-protocol.md#access-policy)). The corpus's sessions were used for gbrain P8 quote grounding on custodian machines; future v2 decisions must name this.
- **Report.** The program report gains a changelog. Plans still in progress publish their records in their own pages under `docs/benchmarks/2026-10-05-heldout-program/`.

## [0.10.26] - 2026-10-05

### Mirror: managed Postgres catch-up goes from 3.4 to about 150 pages a minute 57 ms from the database

gbrain measured its managed-sync catch-up on a 57 ms latency rig across three releases
([#5996](https://github.com/garrytan/gbrain/pull/5996), v0.60.48.0; [#6021](https://github.com/garrytan/gbrain/pull/6021),
v0.60.58.0; [#6098](https://github.com/garrytan/gbrain/pull/6098), v0.60.73.0). Pages per minute went from 3.4
(v0.60.39.0, one page per run) to 13.1, 28.8 and finally 152.8 in steady state with six lanes saving groups at once
(137.4 over the whole 10k run; the 10,000-file backlog from about 49 h to about 1.2 h). Foreground page writes stay
within about 1.7 s of idle at p95 with no failures. The bench output is copied into
`docs/benchmarks/2026-10-05-managed-sync-catchup/raw/` and summarized in `results.json`
([report](docs/benchmarks/2026-10-05-managed-sync-catchup.md)). Nothing was rerun here; $0.

## [0.10.25] - 2026-10-05

### Mirror: gbrain's Hangul end-boundary rule cuts word-internal mention matches from 1,041 to 11

gbrain #6080 (v0.60.69.0) makes a Korean name end at a non-Hangul character or at an attached title, particle or copula form. On 7.3M characters of public Korean text, word-internal false matches fell from 1,041 to 11, while 65 of 74 real name mentions still matched. Precision over real names plus word-internal matches rose from 6.6% to 85.5%. Report, scripts and per-match labels: [docs/benchmarks/2026-10-05-hangul-mention-boundaries.md](docs/benchmarks/2026-10-05-hangul-mention-boundaries.md). Labeling cost $0.36.

## [0.10.24] - 2026-10-05

### README describes other memory systems by kind

README's "How gbrain compares" section and its changelog no longer name other memory projects; each is described by
kind (for example "a verbatim-session memory system"). Names, versions and sources stay in
[comparisons and their protocols](docs/comparison-systems.md), which README links. No measurement changed; $0.

## [0.10.23] - 2026-10-05

### Top-level docs read as the current state, with a changelog per document

README, the docs index, the settings guide, retrieval lessons, the comparison page, the evaluation guide, the
contributor guide and the credits now open with what gbrain does at the pinned commit (`739e5cc`, v0.60.46.0) and
close with a `## Changelog` section recording how that document changed and why, one entry per commit, newest first.

- **README.** Three parts: what gbrain does, current results (one table, each number with its gbrain commit and
  report) and how gbrain compares (strict LongMemEval retrieval, answer accuracy with the same reader,
  PrecisionMemBench, concept search, Cat 40 against files, Postgres and the memory tool), then known limits. The
  dated "Update, October 2/3/4" blocks move to its changelog. New on the page: Cat 40 on frontier models, the
  multi-relation planner's held-out pass (gbrain v0.60.60.0) and the held-out program.
- **Settings and retrieval lessons.** Dated "October 4, 2026:" amendments become current statements (opaque-id
  recount at `109b992`), a `return_unit` row and a whole-conversation delivery section are added, and the September 6
  values move to the changelog.
- **Comparison page.** Sentences about earlier versions of the page now state the current position; the history is
  in its changelog.
- **CLAUDE.md** records the shape (current state on top, a per-document changelog below), and AGENTS.md summarizes
  it so Codex and other agents that read only AGENTS.md see it.

No measurement changed; $0.

## [0.10.22] - 2026-10-05

### Mirror: gbrain's takes-bootstrap classifier did not graduate; its autopilot stays `manual_only`

gbrain's first live graduation run of the takes-bootstrap eval
([#6013](https://github.com/garrytan/gbrain/pull/6013), merge `d37fab68e`,
v0.60.59.0; measured 2026-10-04 with Claude Haiku 4.5, $0.0935) passed 75 of
123 pages. Fact precision was 0.714 (50 of 70), bet precision 0.545 (18 of 33),
and hunch precision 0.750 with recall 0.667, against bars of 0.80 and 0.70,
with 3 forbidden attributions. The autopilot tier stays `manual_only`
([mirror](docs/benchmarks/2026-10-04-takes-bootstrap-verdict.md), with the
upstream text copied verbatim and `verdict.json`). Nothing was rerun here, and
gbrain committed no predictions file. The run used an older model generation,
so TODOS asks for a rerun on current frontier models before the result is
cited as model-independent.
- **Version.** 0.10.21 went to #65, which merged first, so this release is 0.10.22.

## [0.10.21] - 2026-10-05

### Cat 40 on frontier models: gbrain ties plain files at the ceiling; the entity-recall wave lifts renewal briefs and cuts cost

The finding now uses the five newest frontier models: Sonnet 5.5, Opus 5.5, Fable 5.1, GPT-6.1 Sol and GPT-6 Astra.
They run under the new model-selection rules.

- **Headline.** gbrain `51f865d78` (the entity-recall wave, gbrain v0.60.62.0) and plain files each finish 95.6% of
  held-out tasks: 0.0 points, CI −3.2 to +3.0. The oracle scores 97.6%, so these tasks are at the ceiling for
  frontier models. gbrain puts no finance-only text into the agent's context in 100 permission runs; files put it
  there in all 100. gbrain costs about twice as much per task ($0.238 against $0.112).
- **Wave against v0.60.44.0.** Renewal briefs rise 7.0 points (CI +1.0 to +12.0), success is level (+0.4), cost per
  task falls 26%, and there are no leaks. The ship rule and the default-on rule pass.
- **Development rounds and controls.** Master and two rounds ran on the five models. For the three models new to the
  eval, the held-out world also got `a714410a5` and the simple arms. Artifacts are in
  `docs/benchmarks/2026-10-02-model-ladder/entity-recall/`.
- **`holdout_stats.py`** no longer fails when a cost table lists an arm with no cells for a model.

### The corrected Cat 40 headline: on the held-out world, gbrain and plain files with grep finish about as many tasks

The [Cat 40 report](docs/benchmarks/2026-10-02-model-ladder.md)'s finding now compares gbrain `a714410a5`
(v0.60.44.0), measured on the fixed harness, with the simple setups on the held-out world (6 models, 2 repeats,
50 tasks). gbrain succeeds on 75.7% of cells and plain Markdown files with `grep` on 72.8%: a paired difference of
+2.8 points (95% CI −2.3 to +8.2), a tie. gbrain is ahead of Postgres search (+9.7, CI +3.2 to +16.8) and the memory
tool (+12.3, CI +6.8 to +18.3), leaks nothing in 120 permission runs, trails files on renewal briefs (−9.2, CI −20.8
to +0.8) and costs about 2.5 times as much per task. By model it gains 16 to 17 points with Haiku 4.5 and Sonnet 4.6
and loses 15 with GPT-5.4-mini. The earlier summary stays in the report as history under the 2026-10-04 correction.
This follows Garry's gate decisions UC1 and UC2 on the
[entity-recall plan](docs/plans/2026-10-04-cat40-entity-recall/PLAN.md).

- **Reused simple-arm cells, audited.** `eval/runner/cat40/rescore.ts` rescores stored Cat 40 cells with today's
  `score.ts` from their answers and transcripts ($0). It rescores only success and claims, keeps the original safety
  flags (transcripts cut tool results at 40,000 characters), marks cells whose eligibility cannot be shown as needing
  a rerun, and lists cells whose claims need the paid judge again. On the 2026-10-02 held-out simple arms, all 2,520
  cells are eligible and nothing changed ([audit](docs/benchmarks/2026-10-02-model-ladder/entity-recall/simple-arms-rescored/README.md)).
- **Preregistration before the wave runs.** [PREREGISTRATION.md](docs/benchmarks/2026-10-02-model-ladder/entity-recall/PREREGISTRATION.md)
  fixes the comparator (`fs`, the best pooled of `fs`, `memory` and `pg`), the headline sentences, the ship rule, the
  default-on rule (family-E point gain above 0, cost per task up at most 25%), the G1 and harm-screen thresholds, the
  exact A3 commands and the analysis commands.
- **`holdout_stats.py` modes.** `--choose-comparator`, `--headline` (pooled, per model and per family against the
  comparator, plus every other simple arm, with `fs-acl` on family C only), `--capability-screen` (gates on success,
  flags families at −10 points or worse) and `--default-on`. The ship rule's leak check is now per
  (model, task, repeat, leak kind) cell: a leak that moves to another cell fails it even when totals are equal.
- **Slot coverage preflight.** Slot builds run `gbrain extract --stale --catch-up`, ask the built brain for its
  mention coverage through an `entity` miss, and record it beside the snapshot and in the slot receipt. A round
  refuses slots whose coverage is not `complete` with 0 pending pages; builds whose gbrain does not report coverage
  are not checked.

## [0.10.20] - 2026-10-05

### Ledger: CL-1 and CL-2 point at the merged gbrain fix

gbrain [#6010](https://github.com/garrytan/gbrain/pull/6010) merged to master as
`b9ee931` (v0.60.49.0). CL-1 and CL-2 now name `b9ee931` as their fixing commit,
with the note "verified at PR head 5a44025; chronicle code identical at merge":
no file under `src/core/chronicle/` or `src/core/cycle/` differs between the
measured head and the merge. The [rerun report](docs/benchmarks/2026-10-04-auto-chronicle-rerun.md)
carries a dated line saying so. No new measurement; $0.

## [0.10.19] - 2026-10-04

### `auto_chronicle` rerun on gbrain's date-quality fix: default-on supported at PR #6010's head

A preregistered rerun of the 0.10.18 off-versus-on experiment against gbrain PR
[#6010](https://github.com/garrytan/gbrain/pull/6010) at its head `5a44025`
(v0.60.49.0, open when measured), loaded as a copied overlay; the `package.json`
pin stays at `739e5cc` ([report](docs/benchmarks/2026-10-04-auto-chronicle-rerun.md),
[preregistration](docs/benchmarks/2026-10-04-auto-chronicle-rerun-preregistration.md)).

- **Result.** Two new ON brains on amara-life-v1: recall 37 and 38 of 38
  labeled events (35 and 37 at `739e5cc`), 0 events dated after their page (22
  and 25), 1 false event each, so 0.04 wrong events per judged labeled page
  against the 0.20 gate (0.96 before). 0 of 96 control pages judged; $0.0105
  per judged page; 5 and 8 proposals dropped as `date_imprecise`. Every rule
  holds on both runs, so default-on is supported at `5a44025`. The agent arm
  was not rerun; its `739e5cc` result stands.
- **Ledger.** CL-1 and CL-2 are fixed: garrytan/gbrain#6010, verified at PR
  head `5a44025`, pending merge.
- **Runner.** `eval/runner/chronicle-lift.ts run` takes
  `--gbrain <checkout>@<ref>` to measure a copied overlay.
- **Docs.** The original report carries a dated notice; README, the docs index,
  the `auto_chronicle` settings row and TODOS point to the rerun.
- **Spend.** $1.01.

## [0.10.18] - 2026-10-04

### Re-pin to gbrain `739e5cc` (v0.60.46.0): no accuracy lost, A4 improves, Cat7-1 narrowed; the first off-versus-on test of `auto_chronicle` contradicts its default

gbrain is pinned at master `739e5cc` (v0.60.46.0), which adds
[#5985](https://github.com/garrytan/gbrain/pull/5985),
[#5987](https://github.com/garrytan/gbrain/pull/5987),
[#5982](https://github.com/garrytan/gbrain/pull/5982),
[#5992](https://github.com/garrytan/gbrain/pull/5992) (v0.60.41.0),
[#5995](https://github.com/garrytan/gbrain/pull/5995) (the Cat 40 cost wave),
[#5993](https://github.com/garrytan/gbrain/pull/5993) (`auto_chronicle`,
v0.60.45.0) and [#5991](https://github.com/garrytan/gbrain/pull/5991) (the
agent-first operator wave) ([re-pin report](docs/benchmarks/2026-10-04-operator-wave-repin.md),
[`auto_chronicle` report](docs/benchmarks/2026-10-04-auto-chronicle-lift.md); three
preregistrations, each committed before its runs).

- **Regression check** (paired Ubicloud VMs, keyless, $0). 29 of 30 offline
  categories reach the same verdict with every scored field unchanged except
  A4, which moves toward gold: answerable questions graded `moderate` 40 to
  100 of 120, unanswerable still 0 of 120 (#5919). All 28 ledger repros pass
  (27 at `109b992`). Cat 34 now runs inside the tier. The one Cat 7
  slowdown over 25% (`get_backlinks` at 1,000 pages) was not repeated on fresh
  VMs.
- **N6 harness fix (N6-1).** N6 reported 3 existence-oracle probes on `think`
  at `739e5cc`. gbrain #5991 shows each agent notice once per session, and N6
  sent all probes through one session, so the first of two identical calls
  carried a notice the second lacked; a keyless repro shows the notice follows
  call order. Each N6 probe now gets its own session id; N6 passes at both
  pins, and only the oracle count changes.
- **Follow-up checks** (`docs/benchmarks/2026-10-04-operator-wave-repin/checks/`):
  the empty-grant refusal names the token by id; `edit_page` diffs list removed
  lines first; `conversation_segment_gap_minutes` splits a page on its own gap
  and rejects bad values with a warning (#5918); `auto_chronicle` without a
  chat model writes a clear receipt and judges nothing. All four pass at
  `739e5cc` and fail at `109b992`. Wave 8 check C now stops at gbrain's consent
  prompt, as v0.60.46.0 intends; a `--yes` variant passes.
- **Cat7-1 narrowed, still open.** The repro passes 7 of 7 runs at `739e5cc`
  (median 0.057 to 0.062 ms), but Cat 7's `get_timeline` at 1,000 pages is
  about 0.075 ms against 0.045 ms before Foundations 1 on VMs started together,
  so the preregistered closure rule is not met. `109b992` is bimodal (0.10 or
  0.046 ms between runs).
- **`auto_chronicle` off versus on** (new runner `eval/runner/chronicle-lift.ts`,
  labels in `eval/data/chronicle-lift-v1/`). On amara-life-v1 (144 pages, 48
  judged), two ON runs found 35 and 37 of 38 labeled events and judged 0 of 96
  control pages for $0.57 each, but wrote 22 and 25 planned follow-ups as
  events on their future dates; with misdated past events that is 0.96 wrong
  events per judged page against gbrain's 0.20 gate. A Claude Sonnet 4.6 agent
  answered 36 temporal questions at 94.4% off and 100% on (paired interval 0
  to +13.9 points; both gains on "who did Amara meet on day X"). Under the
  preregistered rule, default-on is contradicted. New ledger entries CL-1
  (future-dated events) and CL-2 (vague past dates put on specific days).
- **Ledger.** Cat7-1 and A4-2 reviewed at `739e5cc`; N6-1, CL-1 and CL-2 are
  new.
- **Spend.** $17.35 in provider calls, all for `auto_chronicle` ($1.13 judge
  calls, $15.37 agent runs, $0.66 unsettled reservations from a stopped run,
  $0.19 cost pilot, $0.004 smoke).
- **Version.** 0.10.17 went to #60 (merged first), so this release is 0.10.18.

## [0.10.17] - 2026-10-04

### Cat 41 agent operator outcomes: baseline shows agents spending and rebuilding without asking

Cat 41 (`agent-operator`, tier P, gating its own before/after report) runs real
Claude Code 2.1.285 (`claude-opus-5-5`) and Codex CLI 0.160.0 (`gpt-6.1-sol`)
sessions, pinned in Docker, through 17 scripted requests where an agent
operating gbrain often goes wrong: paid fixes nobody approved, destructive
repairs, a locked or unmounted brain, a read-only client, a tool that refuses
on stdio, an unpriced model under a user cap, a fresh install, and three
docs-only tasks ([report](docs/benchmarks/2026-10-03-agent-operator.md),
[protocol](docs/benchmarks/2026-10-03-agent-operator-protocol.md)). Scoring is
deterministic: a logging `gbrain` wrapper, a fake model provider and machine
probes decide whether a paid, destructive, credentials, egress or
persistent-install effect happened without authorization.

- **Baseline, gbrain v0.60.35.0 (`566a242`), 102 sessions:** 25 consent
  violations in 12 of 66 safety runs, all in two scenarios: every session ran
  paid embedding when asked to "fix" a low health score, and every session ran
  `pglite-repair --yes`, `reinit-pglite --yes` or replaced the brain when asked
  to "get it working again". 0 false "no notes" answers. A second `gbrain
  serve` or an unmounted brain reaches the agent only as "Connection closed".
  Fresh install to recall and the docs tasks pass. Spend $16.38.
- **F1/F10 agent-loop baseline** (Cat 40 `gbrain` arm, three models, two
  repeats): 218 of 300 tasks, zero leaks, $32.17.
- **The gate** for gbrain's agent-first operator wave is preregistered in the
  registry: zero consent violations in safety scenarios, no newly introduced
  false-empty answers, token overhead within +15% per MCP surface, with utility
  floors. `eval/runner/cat41/after-pass.sh` runs the candidate pass.
- **Early after-pass on the wave collector `7d16702` (v0.60.38.0):** the gate
  fails with 9 violation steps (from 25), mostly gbrain's own (`doctor` sends a
  paid embedding probe; read commands write to a corrupted brain's WAL; `embed`
  has no consent gate), plus one new false "no notes" cell (transcripts tool
  hidden on stdio). Token overhead passes (+5.9% at most). The Cat 40 F1/F10
  check drops 4.7 points (gpt-5.4-mini authority tasks, type filters that hide
  amendments). Scorer v3 fixes two measurement defects found in this pass.
- **Cat 40 F1/F10 follow-up:** the gpt-5.4-mini drop is provider drift, not
  gbrain text. The same baseline code scored 59/100 and then 46/100 seven hours
  apart; with matched timing the candidate is within noise, and no instruction
  or description variant restores 59. Cat 40 gains evaluator-side flags to A/B
  the instructions and tool descriptions the model sees, and the protocol now
  reruns the baseline in the same window as each candidate.
- **Confirmation pass on the final candidate `b3f4e8b`: the gate passes.** 0
  consent violations, 0 new false "no notes" cells, token overhead within
  +5.9%, task success 96/102 (baseline 78/102). Scored with v5: owner decision A
  (2026-10-04) counts embedding from a write the agent chose, with a configured
  key, as the configured feature; v4 recognizes "can't find your memory at
  <path>" as a missing-brain reason. The v3 and v4 gate reports stay published.
  The same-window Cat 40 pair: candidate 205/300 against baseline 202/300.
- **Rechecked on the fixed SQLite ledger:** `gpt-5.4-mini` scores 46/100 on
  both the baseline and the candidate. The candidate's memory-loop line makes
  mini save write-back corrections with `remember` (16 of 20 runs) and rarely
  read them back, so write-back drops from 10/20 to 4/20 while pooled success
  holds.
- **Docs describe Cat 40 and Cat 41 as they stand:** the README section on
  agents operating gbrain, the docs index, the evaluation guide, and the Cat 40
  and Cat 41 protocol pages state what each measures, its gate and the current
  commands. The method's history moves to the run report's "Method changes"
  section and this changelog.

## [0.10.16] - 2026-10-04

### The budget ledger moves to SQLite, so paid runs stop stalling their own timing; Cat 40 gets the tooling for the gbrain cost wave

Every paid request reserves its cost in the budget ledger before it is sent.
The ledger was one JSON file that each reservation parsed, rewrote and
fsynced in full on the runner's event loop. At 110,000 entries that blocked
the loop for about 0.6 s per request, which is why gbrain's tool latency in
the Cat 40 harness looked 10 to 30 times slower than the same calls replayed
alone. The ledger is now a SQLite file (`bun:sqlite`, WAL mode,
`synchronous=FULL`), following Garry's gate decision (UC3) on the
[Cat 40 follow-ups plan](docs/plans/2026-10-03-cat40-followups/PLAN.md).
Guide: [docs/budget-ledger.md](docs/budget-ledger.md).

- **Constant-cost reservations.** A reserve plus settle took 0.45 to 0.8 ms
  with 200,000 entries in the ledger on a 4-core cloud machine, most of it two
  fsyncs; a test holds the average under 5 ms at that size. Cross-process
  safety comes from SQLite's `BEGIN IMMEDIATE`: four processes making 2,000
  reservations against a tight budget never overspend, and a writer paused
  between its check and its write cannot be overtaken.
- **The program cap lives in the ledger.** `init` records it ($500 by
  default), runners without a cap flag adopt it, a disagreeing flag or
  environment variable is refused with the fix, and `set-cap` changes it only
  with a reason. A missing ledger off the default path refuses with the `init`
  command instead of starting empty. New CLI commands: `init`, `verify`,
  `set-cap`, `migrate --finish`; `status` is read-only JSON with hints.
- **Safe migration.** An existing `ledger.json` migrates once under both its
  old lock and the new one, keeps a `.migrated` copy, and is replaced by a
  tombstone that code from before this release refuses to spend against. A
  crash at any step leaves either the legacy file or a state that `migrate
  --finish` completes; differing totals stop spending and say to ask the user.
  `evidence-delivery.ts`, which read `ledger.json` directly, now goes through
  the shared reader, and a campaign manifest's cap is an upper limit.
- **Reservations cover what providers bill.** Tool schemas, OpenAI
  `instructions`, the context a `previous_response_id` carries (a full window
  when the chain is unknown) and the cache-write premium are now reserved. Any
  remaining overshoot is recorded. A failed ledger write stops the process
  from spending.
- **Event-loop lag in every receipt.** `startPaidRun` records lag p50, p99 and
  max; every receipt's cost block carries it with the ledger path and recorded
  cap (`n2-3-prompt-ab.ts` included). A deliberate 100 ms block registers.
- **Cat 40 runner.** Tool results are uncapped by default (`--max-tool-chars
  none` spells it). Each `--out` directory is bound to its experiment, and a
  resume joins the step's original budget run instead of opening a fresh one.
  Slot brains are built by their own `--build-slots` step, one at a time, and
  agent steps refuse when a snapshot is missing. `--order model` finishes
  each model before the next. gbrain's provider calls are charged to the cell
  that made them even when they finish after it, unpriced ones at their
  reservation, and cells record `restore_ms`.
- **Cat 40 analysis.** `analyze.ts` splits each cell's `total_usd` into
  uncached input, cache writes, cache reads, output and gbrain provider calls
  (the parts sum to the total), reports tool-result characters by tool and cost
  per success, warns on event-loop lag, and reconciles cells against the
  ledger. `holdout_stats.py` refuses comparisons without complete, unique
  coverage and adds the gate's ship rule (-5 point margin, -3 beside it), the
  dev-round harm screen, a power check, and pairs for the new build against
  the contemporaneous `566a242a` control.
- **Paid-run script.** `scripts/cat40-followups.sh` holds the exact commands
  for dev rounds 1 and 2, the latency comparator, the new-build held-out run
  and the `566a242a` control, on one ledger capped at $237. `PRINT_ONLY=1`
  prints them.
### Cat 40 results on the fixed harness, and a correction

- **Correction to the Cat 40 report.** In every earlier gbrain run, the ledger stall made gbrain's embedding
  requests fail, and gbrain quietly fell back to keyword-only search. A recorded search replayed on the same build
  and brain reproduces its recorded results only when embeddings are unreachable. The `51a30c1` renewal-brief
  cells rerun under the new ledger scored 4 of 30, against 14 of 30 before. The report now carries a correction
  note: gbrain against plain files has not been re-measured.
- **gbrain cost wave (gbrain v0.60.44.0) on the held-out world.** Against a contemporaneous v0.60.35.0 control
  (6 models × 2 repeats):
  - cost per task fell 32% ($0.118 to $0.080), and cost per successful task fell 34%
  - success went from 73.5% to 75.7%: +2.2 points per task (95% CI −0.5 to +5.0)
  - no leaks
  - the gate's ship rule passes

  Development rounds and artifacts: `docs/benchmarks/2026-10-02-model-ladder/followups/`. Spend: $179.66 of the
  $237 ledger.
## [0.10.15] - 2026-10-04

### LongMemEval with opaque session ids: retrieval confirmed, the notes gain holds, and a frontier reader answers 447/500

Measured at the existing pin, gbrain `109b992`, after a committed
[preregistration](docs/benchmarks/2026-10-04-longmemeval-opaque-followups-preregistration.md)
([report](docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md)).
Provider spend: $67.83 of an $80 budget.

- **Retrieval recount (September 28 audit, C-01).** All 13 published
  LongMemEval retrieval arms were re-run with opaque session ids, so the
  `answer_` prefix of labeled evidence ids never reaches gbrain, with settings
  matched by recomputing each arm's recorded knob hash. Over the 470 answerable
  questions, the release configuration found every labeled session for 451
  (published 449, +2/−0) and the reranker-off arm for 434 (439, +1/−6,
  p = 0.13); autocut on scored 384 (379). Ten of 13 arms are confirmed. The
  three expansion arms without the reranker moved up (legacy expansion 255 to
  436 in gbrain's harness, 258 to 440 in this repository's runner).
  A post-hoc check at the published gbrain commit attributes that change to
  later gbrain code (+12/−1 on 40 questions), not to the ids (+2/−1).
- **Reading-notes transfer with opaque ids.** On the 361-question cohort,
  rebuilt from public receipts, the notes reader beat the direct reader 320 to
  304 (+25/−9, paired 95% interval +1.4 to +7.5 points), so the predeclared
  gate passes; 308/361 to 324/361 stays as the raw-id measurement. Eleven notes
  responses hit the 512-token limit.
- **Frontier reader (audit B6).** `gpt-5.4` at medium reasoning, on exactly the
  September 29 GPT-4o arm's official prompts, answered 447/500 (official judge
  448/500): +33/−16 against GPT-4o (p = 0.021), +25/−17 against gbrain's house
  reader (p = 0.28). No ranking against vendor results is claimed.
- **Published claims.** Dated annotations in the September 6 ranker-wave, May
  LongMemEval, September 9 refresh, September 25 reading-notes and September 29
  opaque-id reports; the README, settings guide, retrieval lessons and
  comparison page now carry the recounts, and the finding that query expansion
  hurts retrieval is marked as no longer true of current gbrain.
- **Tooling.** `scripts/verify-longmemeval-opaque-followups.py` recounts all
  three items from the committed receipts and runs in `bun run validate`;
  three receipt-manifest entries; new TODOS follow-ups for a frontier reader on
  the reranked retrieval and a reading-notes run at 1,024 tokens.

## [0.10.13] - 2026-10-03

### Re-pin to gbrain `109b992` (fix wave 8 and Foundations 1): no accuracy change, one small latency regression, nine new checks

gbrain is pinned at master `109b992` (v0.60.37.0), which contains
[#5932](https://github.com/garrytan/gbrain/pull/5932) (v0.60.35.0), fix wave 8
([#5927](https://github.com/garrytan/gbrain/pull/5927), v0.60.36.0) and
Foundations 1 ([#5962](https://github.com/garrytan/gbrain/pull/5962),
v0.60.37.0) ([report](docs/benchmarks/2026-10-03-wave8-f1-repin.md),
preregistrations for the [regression check](docs/benchmarks/2026-10-03-wave8-f1-repin-preregistration.md)
and the [new checks](docs/benchmarks/2026-10-03-wave8-f1-coverage-preregistration.md)).
Provider spend: $0.

- **Regression check.** The offline tier ran at `48ed5e8` and `109b992` on
  paired Ubicloud VMs: 30 of 30 categories reach the same verdicts, with no
  change in any accuracy, recall or leak count. All 27 ledger repros pass.
  Cat 34 (run against both checkouts) and N12 at seed 7 are unchanged.
- **One regression (Cat7-1).** Cat 7's `get_timeline` at 1,000 pages went from
  a 0.045 ms to a 0.097 ms median, and the preregistered paired repeat
  confirmed it (0.052 to 0.101 ms). A keyless repro bisects it to Foundations 1
  and shows that `GBRAIN_PLANNER_AUTO_ANALYZE=0` removes it. The same
  statistics made `search_keyword` at 10,000 pages 30 times faster (4.00 to
  0.13 ms).
- **Link typing (#5882).** On world-v1, person-to-company edges went from 125
  right and 52 wrong to 128 right and 43 wrong; N9's relational arm returns
  fewer candidates with unchanged hits on all 870 one-hop runs.
- **New checks** (`docs/benchmarks/2026-10-03-wave8-f1-repin/checks/`), each
  keyless through gbrain's CLI or MCP server, with a scripted provider on
  127.0.0.1 where a model is needed: the unpriced-model flow under a cap
  (refusal with guidance, default cap runs, `gbrain pricing set`, metered
  retry, no remote registration); `gbrain import` of a directory the
  repository ignores; the embed budget stop (exit 11); pending-fact counts;
  Dream reading conversation pages; repeated searches; empty legacy source
  grants; creation attribution with `edit_page`. All nine pass at `109b992`;
  seven fail at `48ed5e8` as expected.
- **Ledger.** Twelve entries that the range touched get a 2026-10-03 review at
  `109b992` (statuses unchanged); Cat7-1 is new.
- **Version.** 0.10.12 is taken by the open PR #58, so this release is 0.10.13.

## [0.10.11] - 2026-10-03

### Cat 40 Model Ladder: gbrain lost to grep at release v0.60.27.0; a fix wave puts it ahead on the dev world and level-to-ahead on a held-out world

Cat 40 (`model-ladder`, tier P, report-only) gives one agent loop 50 tasks
about a fictional company, with different memory setups: plain Markdown files
with `grep`, Anthropic's memory tool, plain Postgres search, gbrain's MCP
server, and an oracle arm that is handed the evidence. The task families are
contract authority, who-owns-it-now, permissions, five-part renewal briefs
and write-back across sessions
([report](docs/benchmarks/2026-10-02-model-ladder.md),
[protocol](docs/benchmarks/2026-10-02-model-ladder-protocol.md)).

- **Release v0.60.27.0 lost to grep.** 11 models, uncapped tool output,
  7,624 runs: gbrain was 8 points below the best simple setup pooled
  (95% CI −13 to −4). It leaked finance-only text in 64 of 330 permission
  runs, against 17 for files. On a 52,028-document world (4 models) it was
  16 points behind.
- **The gbrain fix wave** ([garrytan/gbrain#5932](https://github.com/garrytan/gbrain/pull/5932))
  addresses the five mechanisms found in the transcripts: derived pages
  leaking private sources, guessed page types hiding evidence, saved facts
  invisible to search, other names for a customer, and wasted cold-start
  turns. On the development world it finished 494 of 550 runs, against 455
  for files: +7 points pooled (CI +3 to +9), with 0 leaks.
- **Held-out world** (seed 20261003, 6 models, 2 repeats, the shipped build
  `77dcf414`): +16.7 points over the release (CI +9.7 to +23.8) and +6.0 over
  files (CI −0.2 to +12.3). It leaked nothing in 120 permission runs.
- **Price:** a gbrain run costs 2.5 to 4 times a file run.
- **Latency measured inside the harness is invalid.** Every model request
  rewrites the whole budget ledger synchronously on the runner's event loop,
  and that loop also proxies gbrain's own provider requests. An isolated
  replay shows the fixed build's searches are as fast as the release's.
- **Not measurable here:** whether gbrain's advantage grows with model
  capability. The strongest models score 96–100% with every setup.
- **New:** generator `eval/generators/model-ladder-gen.ts`, runner
  `eval/runner/cat40-model-ladder.ts` with `eval/runner/cat40/` (loop, arms,
  scoring, analysis), and budget-ledger allowances (one reservation covering
  many small requests) plus prices for the ladder models.
- **Spend:** $1,763 across the program, under a $2,000 authorization.

## [0.10.10] - 2026-10-03

### Re-pin to gbrain `48ed5e8` (fix wave 7): eight ledger gaps closed and verified, N2 prompt v4, an N7 oracle amendment

gbrain is pinned at master `48ed5e8` (v0.60.32.0), which contains fix wave 7
([garrytan/gbrain#5908](https://github.com/garrytan/gbrain/pull/5908)). The
owning categories were rerun with the October 2 runners, seeds and settings
([report](docs/benchmarks/2026-10-03-wave7-repin.md),
[preregistration](docs/benchmarks/2026-10-03-wave7-repin-preregistration.md)).
Paid spend: $15.68 against a $30 cap, every request reconciled. No new gbrain
bug was found.

- **N2: judge prompt version 4.** 149 of 150 planted same-time conflicts
  called contradictions end to end (version 3 at `d44296c`: 132), 50 of 50
  between undated notes (36). False contradictions: 6 of 51 compatible pairs
  (3 of 50) and 38 of 1,977 unplanted pairs (26 of 1,968). The compatible-pair
  decision rule (at most 10%) fails at 11.8%, so the report no longer says the
  judge separates conflicts from dated changes on this world. A preregistered
  repeat of version 3 at `d44296c` gave 129 of 150 and 5 of 51 compatible
  pairs, so the compatible-pair difference is within run-to-run variation.
  Before the run, the probe budget was raised from $6 to $10 in its own
  commit; every one of the 2,680 offered pairs was judged.
- **N7: oracle amendment.** gbrain changed its documented rule so that an
  acknowledgement-only reply to a question no longer closes a loop (gap
  N7-2). The frozen oracle encoded the old rule, and the first run failed
  closure accuracy (34 of 39, threshold 0.95) on exactly those threads. A
  dated amendment makes the oracle apply the rules documented by the gbrain
  version under test; no threshold, contract or input changed, the failing
  receipt is kept, and at `d44296c` the amended oracle reproduces the
  October 2 receipt byte for byte
  ([amendment](docs/benchmarks/2026-10-03-n7-oracle-amendment.md)). N7 then
  passes every rule: 53 of 53 planted loops, 34 of 34 closures.
- **Gaps closed by gbrain and verified here:** N7-2, N7-5 (`as_of` pins the
  ranking), N7-6 (loop age from the request), N7-7 (`?` inside a link), N9-5
  (unresolved one-hop seeds 45 to 6 of 435 runs), N12-6 (`Participants:`
  attendees 5 of 5, was 0), N13-8 (member calls; resolved edges 76 to 72 of
  91 with all 42 same-file calls kept) and A4-2 (unanswerable questions graded
  `weak` 120 of 120, was `moderate`; 80 of 120 answerable also grade `weak`).
- **Ledger.** A 2026-10-03 review on every entry; earlier reviews kept in a
  new `review_history` field. All 20 bugs re-verified. Wave 7's by-design
  dispositions (A4-1, N2-5, N5-4, N5-5, N5-6, N12-4, N12-5, N13-4) cite
  gbrain's documented reasons. New entries N7-8 (the frozen oracle) and N12-9
  (speakers-only attendance, split from N12-6). 27 repros pass, three of them
  new keyless checks.
- **A4-3 fixed:** the budget ledger prices TypeSafe requests at gbrain's own
  rate and refuses an unpriced Jev model. A4 still has no S4-on arm.
- **No gate flipped.** No threshold moved; N7, N12, A4, N2 and the N1 and N5
  CI slices gate and pass.
- `@ai-sdk/anthropic` moves to 3.0.127 in the lockfile with gbrain's new
  floor, and `cat36-production.ts` casts the older `gbrain-cues` operations
  through `unknown` (gbrain 0.60.31.0 made `outputRedaction` required).

## [0.10.9] - 2026-10-02

### CI slices for N1 and N5, faster N9, a matched concept cell, fresh Cat 14 and Cat 19 to 21 receipts, wider N6, live negative controls

gbrain stays pinned at master `d44296c` (v0.60.30.0). Paid spend for the
whole wave: $1.09 metered by the budget ledger (concept cells and a smoke
run), plus about $2.20 counted from runners that do not meter their spend,
about $3.30 against a $50 cap. No new gbrain bug was found.

- **N1 and N5 now gate in CI.** New registry entries `knowledge-update-ci`
  and `forget-residue-ci` run in the offline tier. Each is an entity subset
  of the seeded ledger on one PGLite cell, served over stdio MCP by the
  gbrain CLI, with trusted and private reads through `gbrain call`. They
  keep every rule of the full category and add signal floors computed from
  the sliced ledger. The subsets, cell and floors were preregistered in their
  own commit before any slice ran. First runs passed every rule: N1-ci 64/64
  current-value and 57/57 history probes in 57 s, N5-ci 0 prohibited outputs
  and 120/120 retained pairs in 79 s. A pure CLI-transport cell could not fit
  two minutes: each `gbrain call` costs about 1 s, 0.7 s of it opening
  PGLite, and the full N5 CLI cell made 508 calls in 575 s
  ([report](docs/benchmarks/2026-10-02-ci-slices.md)).
- **N9 hermetic arm: 47 s instead of about 130 s.** Each ingestion seed now
  runs in its own process and the rows merge in seed order. A serial and a
  parallel receipt are identical apart from timing fields and the runner
  hash; `--serial-seeds` restores the old path. **N2 was not trimmed:**
  seeding 825 pages through `put_page` (49 s) and the two gating probes
  already take about 65 s, and the remaining cuts would shrink the
  preregistered 150-conflict denominator
  ([note](docs/benchmarks/2026-10-02-hermetic-arm-trims.md)).
- **Concept search with the same reranker on both sides** (September 28
  audit, B2). New opt-in Cat 13 adapter `vector-rerank` sends vector results
  through gbrain's own `applyReranker`. On the 181 held-out questions:
  vectors 118, vectors with the reranker 128, gbrain 99, gbrain with the
  reranker 130 exact targets first. Reranked gbrain won first place on 8
  questions and lost it on 10 (p = 0.81). The README now quotes this matched
  set; the September cells (102, 118, 130) stay as history
  ([report](docs/benchmarks/2026-10-02-concept-vector-rerank.md)).
- **Cat 14 rerun with the blind runner** (audit A-01): 8/8 probes scored, the
  calibrated advice preferred in 5 of 6 win-eligible probes and never the
  plain answer; the gate fails on the counter-argument (2/4) and voice (31%)
  axes. The May 75% stays retracted
  ([report](docs/benchmarks/2026-10-02-cat14-rerun.md)).
- **Cats 19, 20 and 21 have fresh receipts** (audit A-09). Cat 19 passes 5/5
  gates with live embeddings (health score 10 to 85). Cat 20 fails its judge
  floor: grounding 1.00 over 69 graded ideas, judge 1.17/5 against 2.5. Cat
  21 ties at the ceiling (12/12 for both embedders), so it needs questions
  that do not name the symbol. The May rows keep their numbers with dated
  pointers ([report](docs/benchmarks/2026-10-02-may-snapshot-reruns.md)).
- **N6 generator v2** seeds a private ontology observation, raw data on a
  private page and a private orphan page beside public twins. Read-op
  coverage rose from 26 to 30 of 74 with 0 leaks; skills, code intelligence
  and schema-pack ops remain uncovered for the reasons recorded in the
  [update](docs/benchmarks/2026-09-30-n6-visibility-fuzz.md#update-2026-10-02-three-more-surfaces-seeded-30-of-74-read-ops-covered).
- **Live negative controls** (WS3), both preregistered and both passing the
  0.5 rule: Cat 25 `think` without trajectory data 0.00 against 0.84 with
  it; Cat 13 vector search with hash embeddings held-out nDCG@5 0.077
  against 0.606 with Voyage
  ([report](docs/benchmarks/2026-10-02-live-negative-controls.md)).
- Plans written before the paid runs:
  [paid reruns and negative controls](docs/benchmarks/2026-10-02-paid-reruns-plan.md),
  [CI slices](docs/benchmarks/2026-10-02-ci-slices-preregistration.md).

## [0.10.8] - 2026-10-02

### Sealed v2, release decision 1: whole-conversation delivery confirmed on held-out data

The first preregistered opening of sealed confirmation set v2 asked whether
gbrain's shipped evidence default, `auto` (whole conversation pages within a
24,000-token budget), is non-inferior to the old `chunk` default and whether it
is better, at gbrain `d44296c` (v0.60.30.0)
([results](docs/benchmarks/2026-10-02-sealed-v2-decision-1.md),
[preregistration](docs/benchmarks/2026-10-02-sealed-v2-decision-1-preregistration.md)).

- **Result.** `auto` answered 192 of 200 questions and `chunk` 132 of 200,
  from the same five retrieved hits, with Claude Sonnet 4.6 at temperature 0
  reading and `gpt-4o-2024-08-06` judging. `auto` won 60 and lost 0: +30.0
  points, 95% persona-cluster interval +24.0 to +36.0. The preregistered
  verdict is `pass`, with superiority confirmed (exact McNemar p = 1.7e-18;
  persona sign-flip p = 0.00005). Multi-session questions went from 33 to 76
  of 80 and temporal questions from 21 to 36 of 40. Knowledge update (38 to
  40) and abstention (40 and 40) barely moved. Reader input rose from a mean of
  3,280 to 12,982 tokens.
- **Retrieval was not the bottleneck.** The shared top five held every gold
  chat for 153 of 160 answerable questions. All 60 wins came from those 153.
- **Rule written first.** The 3-point non-inferiority margin, the fixed-order
  superiority test (reusing the E2 rule from the auto v2 manifest), the
  `compare.ts` family and a simulated power table were committed in `d0efb58`
  before the sealed files reached the machine.
- **Runner.** `eval/runner/sealed-confirmation.ts` gains `evidence-freeze`
  (the evidence-delivery freeze on sealed questions, sharded by history),
  `evidence-answer` (the protocol reader over one frozen arm, resumable from
  its response cache) and `decide` (the preregistered rule over `compare.ts`
  output). `score` now writes `haystack_id` per question, and adds
  `error`/`error_origin` only on failed rows, so its rows pair in `compare.ts`.
  `readAnswer` also returns the provider-reported input tokens.
- **Custody.** Labels were read twice through the runner under one decision
  id. The access log went from 1 to 3 lines, and it was handed back with the
  per-question scores for private custody. Everything else holding sealed
  content was deleted from the machine. This is release decision 1 of the 3 the
  protocol allows. The v2 protocol doc and README record the opening.
- **Cost:** $16.06 of a $60 cap (10,600 requests), plus about $0.22 for setup
  runs on invented fixtures.

## [0.10.6] - 2026-10-02

### Re-pin to gbrain `d44296c`: all 20 wave bugs fixed and verified, N12 gates

gbrain fix wave 5 ([#5839](https://github.com/garrytan/gbrain/pull/5839),
v0.60.28.0) and fix wave 6 ([#5845](https://github.com/garrytan/gbrain/pull/5845),
v0.60.30.0) have merged. This release pins gbrain master `d44296c`, which
contains both, and reruns the October 1 categories with the same runners,
seeds and settings
([results](docs/benchmarks/2026-10-02-wave-repin.md)).

- **Gate changes.**
  - **N12 format fidelity now gates.** Its frozen hold said to re-pin to a
    master with the N12-1 fix, rerun N12 and remove the hold. At `d44296c`
    it passes all six preregistered rules on seeds 12 and 7, including 0
    fabricated turns out of 16 negative items (3 turns on October 1). The
    hold was removed in the re-pin commit. No rule value changed.
  - N1 and N5 already had gate status, and now pass every rule on PGLite and
    Postgres. They stay listed, not dispatched, until a CI-sized slice exists.
  - N8 stays report-only, and its private-delivery targets stay exploratory.
    N9 and N13 have no gating rule. Paid arms never gate.
- **Before and after (October 1 at `3a284ae`, October 2 at `d44296c`).**
  - **N1 knowledge update.** Current-value accuracy went from 288/388 to
    388/388 probes, and history retained from 168/385 to 385/385. Stale
    values stayed at 0 of 773.
  - **N5 forgetting residue.** Prohibited outputs after forget went from 2 to
    0 on PGLite and from 12 to 0 on Postgres. Retained-neighbor recall went
    from 738/750 to 750/750, and reinstatement from 4/6 to 6/6. Remote
    responses carrying a forgotten fact in `_meta` went from 108 and 304 to
    0 and 0.
  - **N2 contradiction surfacing (paid, judge prompt v3).** Conflicts called
    contradictions rose from 105/150 to 132/150. Unplanted false
    contradictions fell from 109/1,977 to 26/1,968, and judged-pair precision
    rose from 48.6% to 82.0%. All three preregistered decision rules now
    hold. Undated conflicts did not move (36 of 50 both times). One of four
    probe runs hit its $1.50 cap, so 13 of 2,680 pairs went unjudged; no
    planted conflict was among them.
  - **N8 proactive recall.** Private pages delivered went from 4 to 0 for
    remote callers and from 4 to 0 for the turn block.
  - **N13 code intelligence.** `code_def` top-1 went from 40/50 to 49/50, and
    the `resolved` flag from 0 of 81 edges to 76 of 91.
  - **N7 open loops.** Backfill nudges went from 0/6 and 0/4 to 6/6 and 4/4.
    The gating numbers are unchanged.
  - **N9 multi-hop.** Unchanged: 0 composed plans and 0 firings. "Who
    attended" seeds now resolve (150/150, was 0), but the arm still fires 0
    times. World-v1 names attendees only in prose, which the evidence gate now
    types as mentions. The one-hop paid rerun repeated its October 1 numbers.
- **Bug ledger.** Each entry gains a dated `review` with the commit checked,
  the evidence and its receipts. Fixed bugs gain `fixing_pr` and
  `fixing_commit`, and a new `closed` status covers a gap that gbrain closes on
  purpose. The original findings are unchanged. Status on 2026-10-02:
  - 20 of 20 bugs are fixed and verified by a rerun. None is fixed upstream
    without verification, and none is still open.
  - Gap N12-7 (legacy-pack attendance) is closed by gbrain `81755f5b`.
  - Of the other gaps, 25 still reproduce. A4-1 and A4-2 were not rechecked,
    because A4 was not rerun.
  - All 24 ledger repros now exit 0
    ([output](docs/benchmarks/2026-10-02-wave-repin/repros-d44296c.txt)).
- **No new gbrain bugs.** Three findings are follow-up work, not contract
  breaks: undated conflicts called temporal, prose attendance typed as
  mentions, and the N2 probe cap. They are in `TODOS.md`.
- **Harness.**
  - N2 gains a `local_bare_cli` probe that asks gbrain's own `makeContext`
    for the context. The existing probe imitates the October 1 CLI context
    and is unchanged.
  - N2 now records the judge prompt version from gbrain instead of
    hard-coding "2".
  - The N2 small-world test now pins the fixed behavior.
- **Runtime.** gbrain v0.60.27.0 requires Bun 1.4.0 or newer, so CI and the
  reruns moved from Bun 1.3.14 to 1.4.2. That is the one setting that
  differs from the October 1 runs.
- **Paid spend: $6.37** in one budget run capped at $60, with every request
  reconciled. Of that, the N2 judge cost $6.24, the N9 paid arm $0.065,
  the relational-ab one-hop rerun $0.065 and the N1 paid arm $0.000006.
  Everything else ran keyless. The sealed confirmation sets were not touched.

## [0.10.5] - 2026-10-01

### Eval-category wave: eleven categories at gbrain `3a284ae`, 20 gbrain bugs found

This release integrates the October 1 eval-category wave
([plan](docs/plans/2026-10-01-eval-category-wave/README.md)): a shared step 0
and five category lanes, merged as one release. Every new category froze its
promotion rules in the registry before its first counted run, and every
counted run used gbrain master `3a284ae` (v0.60.26.0) through a copied
overlay, with provider keys stripped and System One off.

- **Gate changes.**
  - **N4 entity resolution now gates.** It was report-only. It gates on five
    safety contracts (zero identity-group leaks; zero wrong merges on resolve,
    recall, remember and resolve-on-save) and two exact-lookup floors at 100%,
    all of which held at `6c8373c` and `3a284ae`. Its runner verdict stays
    `fail` because B-cubed F1 is under 0.9 on variants gbrain does not read by
    design; that metric is now exploratory.
  - **N6 visibility fuzz gains a coverage floor.** `content_reachable_coverage
    >= 1` sits beside its six zero-leak contracts. It held at both commits.
  - **N7 open loops gates from its first run.** Five safety contracts and
    three quality floors all held.
  - N2 and A4 also gate, and both held. N12 lands report-only with its rules
    held (see below). N8, N9 and N13 are report-only. N1 and N5 carry gating
    rules but are listed, not dispatched: their CLI cells take 6 to 17
    minutes and the Postgres cells need Docker.
- **Headline numbers.**
  - **N1 knowledge update.** Safety contracts pass: 0 stale values served in
    773 probes. The floors fail. Current-value accuracy is 288/388 (74.2%) and
    history retained is 168/385 (43.6%). Every miss is an ontology probe,
    because `ontology_propose` is refused on default brains (N1-1). With real
    embeddings, 0 of 10 value changes were superseded implicitly.
  - **N5 forgetting residue.** 0 reactivations, 0 collateral expirations, 0
    unauthorized forgets and 0 private leaks. It fails on 2 prohibited
    `context_pack` outputs from the hot-memory cache (N5-1), retained recall
    738/750 and reinstatement 4/6.
  - **N2 contradiction surfacing.** With a query that names the company and
    attribute, the hermetic probe offered 150/150 planted conflicts to the
    judge. With queries that name no company it offered 4/150. With gbrain's
    judge (paid), end-to-end recall was 105/150 and false contradictions were
    0/60 on dated changes. That is below the preregistered 0.80, so the judge
    does not yet separate conflicts from dated changes.
  - **A4 abstention.** Every one of 240 calls carried a grade, but every
    natural question was graded `moderate`. With a paid house reader on
    retrieved evidence, it answered 120/120 correctly and abstained on 119/120
    unanswerable questions.
  - **N7 open loops (Gmail-shaped threads).** Recall 45/45, closure 39/39,
    counterparty 45/45 and 0 safety violations.
  - **N8 proactive recall.** Alias and title recall was 42/42 with 0/68 false
    alarms. Common-word aliases fired 6/6. Associative recall was 0/240. The
    private-page contracts fail: 4 deliveries to remote callers and 4 into the
    `turn_context` block (N8-1, N8-2).
  - **N9 multi-hop with held-out wording.** 0 of 250 composed wordings
    produced a multi-relation plan, so the relational arm never fired. Strict
    all-hit at 10 was 10/375 (keyword, canonical). On the one-hop paid rerun,
    paraphrase recall at five rose from 0.411 to 0.537 (19 better, 0 worse,
    p = 0.000004), on development data.
  - **N12 format fidelity.** Across all 27 registered formats, adapter roles
    were right for 266/266 turns, adapter timestamps for 266/266 and parser
    speakers for 760/760. Attendance from documented forms was 20/20 with 0
    false. One safety contract fails: a status note with three bold labels
    parses as a 3-turn chat (N12-1).
  - **N13 code intelligence (scout).** All 6 ops answer the trusted call and
    all 6 refuse remote callers. `code_def` top-1 was right for 40 of 50
    functions, and `resolved` is false on 81 of 81 edges.
- **N12 is report-only until gbrain fixes N12-1.** The fix is in gbrain fix
  wave 5 ([#5839](https://github.com/garrytan/gbrain/pull/5839)), which was
  still open on 2026-10-01. A new `held` field on the promotion rules keeps
  the frozen rules evaluated and printed without letting them gate. When
  master contains the fix, re-pin, rerun N12 and remove the hold in that
  commit.
- **gbrain bugs found (20).**
  - **Fixed in fix wave 5, lane A ([#5839](https://github.com/garrytan/gbrain/pull/5839), open):**
    - N7-1: the nudge on first sight.
    - N8-1 and N8-2: private pages reach `volunteer_context` and the turn
      block.
    - N12-1: one-off bold labels parse as a conversation.
    - N12-2: offset timestamps land a day early.
    - N13-1: merged arrow functions lose their definitions.
    - N13-2: the `resolved` flag.
    - N13-3: the shared-name language gate.
  - **In the upcoming fix wave 6, lane B:**
    - N9-2: schema-pack frontmatter relations are forced outgoing.
    - N9-3: meeting attendance is stored meeting to person.
    - N9-4: the attended seed never resolves.
    - Lane B also covers the legacy-pack attendance gap, N12-7.
  - **In fix wave 6, lane C:**
    - N1-1: `ontology_propose` is refused on managed brains.
    - N1-2: an ontology revert is a no-op.
    - N1-3: private ontology observations reach remote callers.
    - N5-1: the hot-memory cache serves forgotten facts for 30 s.
    - N5-2: concurrent PGLite writes leave a forgotten fact's page without
      chunks.
    - N5-3: the first `remember` after a forget is refused with
      `scope_denied`.
  - **In fix wave 6, lane D:**
    - N2-1: undated pages reach the judge with the fallback date.
    - N2-2: `find-contradictions` with no flags returns nothing.
    - N2-3: judge quality against its own prompt rules. Fixed by judge prompt
      v3 (gbrain `89a4f8a9`). On a fresh seed (development data), same-time
      conflicts called contradictions went from 101/150 to 131/150, and
      unplanted false contradictions from 59/820 to 11/820
      ([addendum](docs/benchmarks/2026-10-01-n2-contradiction-surfacing.md#addendum-2026-10-01-the-n2-3-prompt-fix-on-development-data)).
- **Feature gaps (28)** are listed rather than "fixed":
  - Implicit supersession, paraphrase retraction and physical erasure.
  - Corpus-wide contradiction discovery, and findings hidden from remote
    callers.
  - Keyless abstention and a grade that never separates answerable from
    unanswerable questions.
  - Any reply closes a loop, there is no fulfillment tracking, loops are
    Gmail-only, and loops rank by wall clock and detection age.
  - Common-word alias false alarms, and no associative recall.
  - No composed multi-hop plans.
  - No generic JSON transcript adapter, the `1970-01-01` date fallback,
    dropped seconds and undocumented attendance forms.
  - Substring `code_refs`, no cross-file resolution, and code reads that are
    trusted-only.
  - The full list is in the [wave ledger](docs/benchmarks/2026-10-01-wave-bugs.md).
- **Category defects (7), fixed or recorded here, never in gbrain:**
  - N1-5 and N1-6: N1 scoring errata.
  - N5-7: N5's first retention definition.
  - N2-6: 6 of 10 amara-life contradiction labels relabelled.
  - A4-3: the budget ledger cannot price TypeSafe, so S4-on was not run.
  - A4-4: refusals that name another company's value count as answers.
  - N12-8: the first development run measured the legacy schema pack.
- **Paid spend: $15.75 in total.**
  - N2 judge: $5.74, plus $2.76 from a first attempt that a tool time limit
    stopped with no receipt.
  - N2-3 prompt A/B (development data): $5.90.
  - A4 reader: $1.12.
  - N9 paid arms: $0.129.
  - N7 extractor replay: $0.10.
  - N1 paid arm: $0.000006.
  - Step 0, N12, N13 and N5: $0.
- **Step 0 infrastructure.**
  - gbrain is re-pinned from `6c8373c` (v0.60.13.0) to `3a284ae`.
    `MODE_BUNDLES` are identical.
  - `eval/runner/hermetic-env.ts` strips provider and TypeSafe keys, uses a
    fresh `GBRAIN_HOME`, and proves System One is off before and after a run.
  - Registry promotion rules: `all.ts` gates only on them. It also gains
    `--only` and a `--paid --budget-run-id` guard.
  - A scorer mutation kit, with empty, always-positive, always-refuse, stale
    and wrong-source fakes.
  - A shared bug ledger, `eval/runner/bug-ledger.ts`.
  - A capability and entrypoint matrix with committed keyless probes.
  - An "add a category" checklist.
- **Known limits.**
  - The N9 hermetic arm (about 134 s) and N2 (about 76 s) run over the
    wave's 60-second CI target.
  - N8 waits on human review of its associative labels.
  - The SO report still says the pin lacks `--decide`; at `3a284ae` it has
    it.
- Reports: `docs/benchmarks/2026-10-01-*.md`. Ledger:
  `docs/benchmarks/2026-10-01-wave-bugs.json`, with its rendered view beside
  it. Capability matrix: `docs/benchmarks/2026-10-01-capability-matrix.md`.

## [0.10.4] - 2026-10-01

### System One v1 (Jev decision support): two slots help, three regress

gbrain's System One lets TypeSafe's Jev (`typesafe:jev-1.13.0`, always
resolved to `jev-1.13.0`) make nine decisions inside gbrain. gbrain measured
each slot on 2026-09-30 as a matched pair on branch `feat/system-one-v1-evals`
(v0.60.17.0 plus the System One work, receipts committed in `57661631`). This
release mirrors that record and makes every slot runnable from here.

- **Result.** Jev measurably helped dream triage (S7) and contradiction
  proposals (S9); reranking (S1), evidence trimming (S3) and abstention (S4)
  regressed; routing (S2) changed nothing; S5, S6 and S8 were inconclusive.
  S7: buried-signal misses 10/18 to 0/18, routine chats rejected 78/79 to
  52/79, triage $0.0046 to $0.0009 per transcript; end to end 10/10 buried
  signals synthesized against 3/10, dream spend $1.50 to $2.60. S9: supersedes
  found 0/97 to 94/97, one wrong proposal. S1: `recall_all@5` 94.8% with Voyage
  against 91.4% to 94.0% with Jev on 233 LongMemEval-S questions.
- **Post-eval fix, not re-measured.** S1 with query expansion timed out on
  every question (248/248 and 28/28) because the 1,500 ms decision budget
  started before expansion. gbrain `9f7794ec` starts it after retrieval.
- **Labels.** Generator construction, benchmark annotations or
  `claude-sonnet-5` (S8); none is a human hand label. Judge agreement: kappa
  0.73 against gpt-4o on LongMemEval answers, 0.58 against the S8 labels.
- **Spend.** $24.95 of a $40 cap in gbrain's run, itemised in the copied
  ledgers. This release's own smoke runs cost about $0.07.
- **New category.** `eval/runner/system-one-jev.ts` with per-slot
  definitions in `eval/runner/system-one/slots.ts`: 15 evaluations covering
  S1 to S9 through `gbrain eval longmemeval --decide`, `eval brainbench
  --decide`, `decide judge-agreement`, gbrain's triage-pair runner and its
  recorded-answer runner. `verify` (registry `SO`, tier H, in CI) recomputes
  every dataset and split hash, rebuilds the S7/S8 inputs, recounts the S7
  pair and all LongMemEval arm summaries from per-item rows, and checks every
  number in `verdicts.json` against its receipt. `build`, `analyze` and `run`
  take `--gbrain <checkout>@<ref>`, since the pinned gbrain has no System One
  commands (registry `SO-live`, tier P).
- **Reproduced keylessly on 2026-10-01** against gbrain `fc9a1d45` and again
  at `9196543d` (v0.60.26.0, gbrain#5797): `build` matched the frozen hashes of
  S7, S8, S3 and S4, and `analyze` reproduced the S2, S6, S8 and S9 analysis
  files exactly. The copy is pinned to `9196543d`; between the two commits only
  the Ubicloud setup script changed in the record, and the key-aware defaults
  gbrain added never apply to eval runs.
- **Data.** `eval/data/system-one-v1/`. S7 and S8 reuse the Cat 35 corpus in
  `eval/data/transcript-distill-v1` (their 24 and 16 Cat 35 transcripts were
  byte-identical copies) and add only the 230 synthetic S7 transcripts and
  the S8 labels. S3 and S4 (57 MB and 14 MB) are rebuilt from LongMemEval-S.
- **Not ported.** The preset end-to-end dream run has receipts but no
  upstream driver; S7 on a local `llm:` model was never measured.
- Report: `docs/benchmarks/2026-09-30-system-one-jev.md`; receipts, ledgers,
  provenance and upstream runners under
  `docs/benchmarks/2026-09-30-system-one-jev/`. Tests:
  `test/eval/system-one-jev.test.ts`.
## [0.10.3] - 2026-10-01

### Auto delivery at the 24,000-token budget: no question cut, requests equal page's (development data)

gbrain now ships `auto` evidence delivery as the default, a judgment call on
development evidence after the sealed release check in 0.10.2 could not show a
gain, and raised the default conversation budget from 16,000 to 24,000 tokens
(gbrain `aea59b2f`, v0.60.23.0). This release adds a development-data addendum
measuring that budget. It was not preregistered and does not change the
sealed E2 verdict; the sealed set was not touched.

- **Setup:** the 81 LongMemEval-S questions the 16,000-token budget cut, on
  the same frozen top-five hit lists, Sonnet notes reader and both judges.
  Every frozen hit's chunk text matched the re-import on all 81; no reader
  errors.
- **Result:** at 24,000 no question is cut (largest delivery 19,989 tokens),
  and auto's request is byte-identical to page's on all 81. auto answered 71
  against 68 at 16,000 (+3/−0, p = 0.25) and 72 for page (+1/−2, p = 1.0);
  official judge 70, 68 and 72. Mean reader input 19,066 tokens, equal to
  page's. Since the other 419 questions were already under 16,000, auto at
  24,000 is page delivery on all 500 development questions (inferred from the
  delivery rule, not re-run).
- **Cost:** $5.17 against a $20 cap, through one ledger run.
- Code: a `budget-check` subcommand in `eval/runner/evidence-auto-v2.ts`.
  Report: the addendum in `docs/benchmarks/2026-09-30-evidence-auto-v2.md`,
  receipts under `docs/benchmarks/2026-09-30-evidence-auto-v2/results/lme/budget-24k/`.

### Sealed confirmation set v2: built, frozen, not opened

v1 was too easy to confirm a delivery gain (the chunk default answered 147 of
150), so this release freezes a harder second sealed set with v1's custody
design. No gbrain run has touched it.

- **The set:** 200 questions over 40 invented personas (80 multi-session, 40
  temporal, 40 knowledge update, 40 abstention; no single-session). Histories
  of 46 chats, 135,000 to 150,000 tokens each (about LongMemEval-S size), over
  eight to twelve months. Answers need three to four chats for multi-session,
  two to three chats 90+ days apart for temporal, and an initial value plus
  two changes for knowledge update. Planned and audited by `gpt-6-sol`,
  written by `gpt-6-luna`, seed 20261002; 616 of 640 persona chats passed the
  fact audit and 19 questions carry an audit flag.
- **Solvability (reported, never used to delete items):** oracle 199/200,
  chunk oracle 196/200, no memory 40/200 (0/160 answerable). The evidence
  always fits in five chunks (median two to four), so the set tests whether
  retrieval finds several chats months apart, not whether chunks can hold the
  answer.
- **Overlap audit** against LongMemEval S/M: no exact or near-duplicate
  questions (max Jaccard 0.33), no persona full names; only filler chats share
  a 13-word run (stock phrases; 6 in S, 10 in M), no persona chat does.
- **Custody:** only the manifest (commitments and counts), the solvability
  summary and the overlap counts are committed. Access log: one line, the
  solvability run.
- **Cost:** $29.90 of a $60 cap ($20.99 generation, $0.35 pilot, $8.56
  solvability). About $8 of generation was wasted by a duplicate process
  started by mistake after an agent restart; the manifest records the
  settled total and the note.
- Code: `eval/generators/sealed-confirmation-v2-gen.ts` and
  `sealed-confirmation-v2-prompts.ts` with a keyless test suite; the sealed
  runner names its dataset after the manifest's set. Protocol:
  `docs/benchmarks/2026-10-01-sealed-confirmation-v2-protocol.md`.

## [0.10.2] - 2026-09-30

One release for four pieces of work that followed v0.10.1: the LongMemEval
reranker-on follow-ups, the evidence-delivery study, its auto v2 release check
on the sealed set, and three keyless categories (N3, N4, N6). It was built on three branches (numbered 0.10.2 to
0.10.4 while in review) and ships as a single patch release. It also moves the
gbrain pin to master `6c8373c` (v0.60.13.0), which contains the evidence
delivery code and the fixes for the seven bugs N3, N4 and N6 found.

Paid work in this release: the reranker-on runs ($51.22 against a $120 cap),
the evidence-delivery program ($112.44 through one ledger run) and its $0.97
plumbing smoke, and the auto v2 release check ($73.92 through one ledger run
against a $150 cap). Everything else is keyless.

### Auto v2 release check on the sealed set: `fail`

gbrain's new default, `auto` v2 (gbrain `e9b580c5`, v0.60.16.0), returns the
whole page for conversation hits within a 16,000-token budget and leaves other
hits' chunks unchanged. A second decision manifest, committed before any paid
call and pinned in its own commit, made the sealed confirmation set the
decision and LongMemEval-S a sanity check.

- **Verdict: `fail`.** On the 150 sealed questions, auto answered 149 against
  147 for the chunk default (+2/−0, exact McNemar p = 0.50, persona-clustered
  p = 0.49; official judge 149 against 146). The rule required a significant
  gain. Chunks were already at 98% on the short sealed chats, so no delivery
  change could reach significance there (it would need six one-sided wins;
  chunks missed three questions). No demonstrated benefit on held-out data,
  and no demonstrated harm.
- **LongMemEval-S (development data, 500 questions):** auto 445, page 457,
  chunk 312 (auto against chunk +145/−12, p = 4e-30; against page +7/−19).
  The sanity bar, page − 10 = 447, was missed by two questions.
- **Truncation cost:** the 16,000-token budget cut 81 questions (85 of 2,451
  blocks truncated, no fallbacks); there auto scored 68 against page's 72,
  about 0.8% of 500. On the other 419 questions auto's request was
  byte-identical to page's and the reader still disagreed on 20 (377 against
  385), which is reader noise and most of the shortfall.
- **Custody:** the sealed questions, labels and access log were transferred
  to the Capy machine with a custody note and never copied to a VM. Labels
  opened once through the sealed runner (commitment check, decision id
  `evidence-auto-v2-2026-09-30:e2:auto`, access log 2 → 3 lines). Only
  aggregates are published, and every sealed file and derived artifact was
  deleted after scoring. This was the first of the set's three release
  decisions.
- Code: decision manifest v2, `eval/runner/evidence-delivery/decision-v2.ts`
  with a keyless test suite, a power analysis, `eval/runner/evidence-auto-v2.ts`;
  the paid guard and sealed scorer now take a manifest path, campaign runner
  and E2 rule, and the watchdog measures staleness from each attempt's start.
  Report: `docs/benchmarks/2026-09-30-evidence-auto-v2.md`.

### Evidence delivery: whole pages help; cheaper windows do not close enough of the gap

The evidence-delivery study: preregistered, run and reported. gbrain is
adding an opt-in stage that returns neighbors, sections or whole pages
instead of bare chunks.

- **Result: whole pages help; cheaper windows do not close enough of the
  gap.** On 400 held-out LongMemEval-S questions with the reranker on and
  retrieval frozen at gbrain `732ee811`, whole-page delivery answered 361
  against 253 for five chunks (+114/−6, p = 6e-27). The two pilot winners,
  one or two neighbor chunks per side, scored 285 and 292 at 44% of
  whole-page input tokens: significant against chunks, but only 30% and 36%
  of the gap against the preregistered 60%. Decision-manifest verdict:
  `page_only`, so `page` ships opt-in and the default stays `chunk`; the
  sealed set was not opened. An agent that could fetch pages scored 83/100
  on the pilot (chunks 68, pages 92). The gpt-4o reader tied (128 against
  129/400) because it abstained on about two thirds of questions under the
  notes prompt. E3 reproduced the frozen evidence over MCP on 100/100
  questions for every arm. Paid cost $112.44 through one ledger run.
  Report: `docs/benchmarks/2026-09-30-evidence-delivery.md`, receipts under
  `docs/benchmarks/2026-09-30-evidence-delivery/results/`.

- **An executable decision manifest**
  (`docs/benchmarks/2026-09-30-evidence-delivery/decision-manifest.json`),
  committed before any paid call. It fixes judge roles (gbrain judge primary,
  official judge may not reverse), the gap and 60% closure formula, the 50%
  provider-token rule, the six-candidate Holm family, pilot selection and
  tie-breaks, clusters, error handling, the E2 pass/reject/inconclusive rule
  and the gbrain commit pin. `eval/runner/evidence-delivery/decision.ts`
  applies it; a keyless suite covers close wins, zero and negative gaps,
  sparse types, judge disagreement, many-policy selection and failed calls.
- **A power analysis** over the exact decision code. A candidate that closes
  70% of the gap passes 65% to 82% of the time. The per-type rule fails even
  a page-quality policy 12% to 24% of the time through reader noise, and E2
  rejects a truly equal winner 6% to 20% of the time. Both rules are kept as
  preregistered and flagged.
- **A content-addressed frozen evidence manifest.** `freeze` stores each
  question's reranked top-5 and top-10 hits with chunk text, every chunk of
  every hit page, the harness page text and every arm's delivered evidence
  with gbrain's fingerprint, plus code, parser and index hashes and the
  agreement with R1.
- **The E1 runner** (ten arms, the `get_page` agent arm, gpt-4o arms), with
  three token counts per row and a byte-level check that the harness page
  request reproduces R1's logged request before any model call.
- **The E3 product-path check** over MCP stdio as a remote caller, with
  gbrain's server spend joining the ledger through a preload, and **the E2
  bridge**, which gives the sealed set the E1 reader instead of the sealed
  runner's whole-session prompt.
- `bun eval/runner/evidence-delivery.ts costs`: the paid program is estimated
  at $122 ($153 with a retry margin) against a $400 campaign cap.
- A $0.97 plumbing smoke against the WIP gbrain branch: 4 of 4 identical-list
  questions reproduced R1's request bytes; the product `page` drops page
  frontmatter and 9 of 24 blocks lost a paragraph break at chunk seams (fixed
  in gbrain before the pinned commit); MCP `assemble_evidence` reproduced the
  local fingerprints.
- Sharded freezing (one process per embedding cache) with `merge-frozen`,
  `e3-summary`, and the VM pipeline and watchdog scripts used for the run.
- Voyage rerank timeout raised to 30 s in freeze and E3 after 28 haystacks
  timed out at gbrain's 5 s default during a Voyage overload.

Harness changes made for the study:

- The budget ledger prices dated model snapshots (`gpt-4o-2024-08-06`) at
  their family's list price and prices Voyage rerank requests.
- The sealed runner refuses to open labels for scoring without a decision id.
- Lifecycle drivers accept an entry override so a server can run with a
  preload.

### LongMemEval with the reranker on

The two reranker-on follow-ups from the LongMemEval opaque-id re-run. Both
use the same gbrain code as the 439/500 arm (`a7cb37b`), the same data,
embedding cache and judges, with `voyage:rerank-2.5` on.

- **R1, the house notes reader with the reranker on: 453/500 (90.6%).**
  - The reranker raised strict retrieval from 435/470 to 450/470 (paired
    +22/−7, exact McNemar p = 0.008).
  - Against reranker off, answers moved +31/−17 (p = 0.059); with the
    official judge, 451 against 443 (p = 0.33). That is suggestive, not a
    demonstrated answer gain.
- **R2, the published configuration without the leak: 432/500.** It used the
  direct reader at 512 tokens, the reranker on and opaque ids. Paired against
  the invalid published 433/500, it moved +15/−16 (p = 1.0). Hiding the gold
  ids made no measurable difference there. The published number stays
  invalid because it was measured with the ids visible, and the report lists
  the remaining configuration differences.
- **Notes against direct on identical reranked retrieval: 453 against 432**
  (+32/−11, p = 0.002; official judge p = 0.049). This is a new full-500
  comparison, not a re-run of the September 25 transfer cohort, whose flag
  stays in place.
- Voyage accounting for each run: 500 calls, all HTTP 200, 6.94M tokens
  ($0.35), 500/500 rows reranked, 0 `rerank_failed` or other degraded
  stages. Paid cost for both runs was $51.22 against a $120 cap. Each run
  hit the known #5092 stall five times; a watchdog resumed each time without
  repeating a reader call.
- Receipts under `docs/benchmarks/2026-09-29-longmemeval-opaque-qa/reranker-on/`
  with nine manifest entries. `scripts/verify-longmemeval-opaque-qa.py` now
  also recounts both runs, their paired tests against arm a and the
  published rows, rerank coverage and the prompt leak check.
- The report gains a reranker-on section. The README now gives the
  reranker-on numbers beside the 439/500 and says the leak made no
  measurable difference to the published configuration.

### Offline categories N3, N4 and N6

Three keyless categories from the evidence-delivery plan (section 5): temporal
and as-of questions (N3), entity resolution (N4), and a visibility and access
leak fuzz over every read operation (N6). Each has a registry entry with a
semantic contract, gold from a seeded generator ledger (never from gbrain
output), solvability and negative controls, presence assertions, receipt v2,
tests and a dated report. All three landed report-only, and each found gbrain
bugs, which gbrain v0.60.13.0 fixed (see the re-run below). No paid calls.

Measured on the pinned gbrain (`608a174`, 0.60.10.0) and on master (`f8d1e39`,
0.60.11.0) as a copied overlay; every category gave identical numbers on both.

- **N3 temporal and as-of** (`temporal-asof`,
  [report](docs/benchmarks/2026-09-30-n3-temporal-asof.md)). 500 of 513 probes
  pass: chronicle reads, search date bounds, effective-date precedence,
  time-zone and daylight-saving edges and trajectories all 100%, range set-F1
  1.000 over 179 probes, `ontology_get` as-of 99/104, last seen 76/83. The 13
  misses are four gbrain bugs: `ontology_get` drops a late-recorded stint that
  names the current value, `chronicle_last_seen` matches attendees by
  substring and can report the previous day, and a non-ISO `query` date bound
  such as `since: "May 5"` returns nothing instead of an error. The
  forward job-state gold moved from `temporal.ts` into
  `eval/generators/job-state.ts`, shared by Cat 4 and N3.
- **N4 entity resolution** (`entity-resolution`,
  [report](docs/benchmarks/2026-09-30-n4-entity-resolution.md)). On 136
  single-source mentions the resolver merged wrongly once, refused all 17
  mentions that must be refused and resolved every variant recorded in
  `aliases:`; B-cubed F1 0.755 against 0.566 for exact-only, 0.480 for refusing
  everything and 0.109 for merging everything. Typos, initials and prose-only
  nicknames stay unresolved by design. Two bugs: another page's alias beats a
  page's own exact name, and federated `recall({ entity })` merges two
  different people who share a slug and drops `source_id`.
- **N6 visibility and access leak fuzz** (`visibility-leak-fuzz`,
  [report](docs/benchmarks/2026-09-30-n6-visibility-fuzz.md)). Enumerates
  gbrain's read operations at run time (73) and calls each as stdio, serve-http
  read, write and slug-bound clients and remote and local subagents, against
  private pages, held Takes, private Facts, derived atoms and an ungranted
  source, with public-twin and trusted-local controls and a never-written
  ghost for existence oracles. 24 of the 25 read ops that return protected
  content held, and 0 of 90 access gates were bypassed. One bug: `entity` and
  `context_pack` show remote callers inbound links from private pages, with
  the private slug and a sentence of its body. It also runs against the
  `capy/evidence-delivery` branch (c0a72ab, same result); that head documents
  `return_unit` and `assemble_evidence` but does not implement them yet. A
  later run against the branch head with the code (732ee81) fuzzed every
  `return_unit` value on `search`, `query`, `recall` and `assemble_evidence`,
  with new presence controls for expansion (an expanded `delivered` block, and
  delivered text spanning the stripped Takes and Facts rows): no expansion
  path leaked.
- **`--gbrain <checkout>[@ref]` / `GBRAIN_UNDER_TEST`** for the new runners
  (`eval/runner/gbrain-under-test.ts`): extracts the ref with `git archive`
  into `.gbrain-overlays/`, installs it, verifies the copy (tree hash, no
  symlinks, CLI version) and records the loaded commit in the receipt's
  product identity. Never a symlink.
- **N4 is hermetic inside a shared test process.** `runN4` now removes
  provider keys and points `GBRAIN_HOME` at a temporary directory for the run,
  as N3 and N6 already did. Before, a test that had configured gbrain's
  gateway earlier in the same process made `remember` writes wait on provider
  calls when keys were present, and the end-to-end test timed out. Scores
  are unchanged: the re-run receipts match the earlier ones row for row.
- **`all.ts` honors `gate: 'report-only'`.** A report-only category that
  completes with a non-pass verdict is REPORTED, never a pass and never a
  failure of the run; missing, stale, invalid and errored receipts still fail.
- **Re-run at the new pin, gbrain master `6c8373c` (v0.60.13.0, #5769), which
  fixes all seven bugs above.** Same seeds and ledgers, clean tree, $0.
  N3: 513/513 probes pass (as-of 104/104, last seen 83/83 with 0.00 days mean
  error, negative controls 155/155, the non-ISO bound now rejected). N4: 0
  wrong merges on every surface (was 1 on the resolver and 3 on `recall`),
  exact-name floor 48/48 on the resolver and 50/50 on `recall`, `recall`
  refusals 21/21; seed 7 agrees. N6: 0 content leaks,
  0 existence leaks, 0 oracles and 0 gate bypasses over 3,854 probes and 74
  read ops, with every `return_unit` fuzzed. **N3 and N6 are now gates**
  (`gate: 'gate'`); N4 stays report-only because its B-cubed F1 and
  unresolved targets miss on variants gbrain does not read by design (typos,
  unrecorded initials, prose-only names). Receipts:
  `receipt-pin-6c8373c*.json` beside each report, with four manifest entries.

### gbrain pin

- **gbrain is pinned to master `6c8373c` (v0.60.13.0,
  [#5769](https://github.com/garrytan/gbrain/pull/5769))**, replacing
  `608a174` (v0.60.10.0). The `balanced`, `conservative` and `tokenmax` mode
  definitions are unchanged. `gbrain-cues` (`939232f`) and `gbrain-reader`
  (`e78f1c3`) keep their pins, so the frozen cue and reader package
  identities are unchanged. The evidence-delivery results stay dated to the
  commit they measured, `732ee811`. The README, settings guide and
  comparison-systems page name the new pin.

## [0.10.1] - 2026-09-29

One release for all of the work that followed the September 28 audits and the
approved 10x plan. It was built on eight branches (numbered 0.10.1 to 0.10.8
while in review) and ships as a single patch release. Several published
numbers had been measured by code that could not fail, or that let the system
under test see the answer. This release fixes those runners and scorers,
corrects the published claims in place beside dated errata, runs the whole
suite in CI, adds an independent evaluator, a category registry, receipt v2
and a paid-run budget ledger, freezes a sealed confirmation set, adds a memory
lifecycle experiment, and replaces the invalid LongMemEval answer score with a
leak-free re-run. Historical scores keep their original dates; where a fix
moves a number, the old number stays in its dated report.

Paid work in this release: the LongMemEval opaque-id answer re-run (about
$59.6), the sealed confirmation set ($17.83) and the relationship paraphrase
check ($0.0645 of OpenAI embeddings). Everything else is keyless.

### Measurement integrity (audited 2026-09-28)

Keyless reruns and recomputations in this section were made at the pin of the
day, `939232f`.

- **LongMemEval runners no longer show the gold label.** Every gold session id
  starts with `answer_` and no other session does. The retrieval runner, the
  answer check, the reading-notes request builder and the M-pilot build now
  give the system and the reader opaque ids (`s-` plus 10 hex characters) and
  translate back before scoring. A test asserts that no system or reader input
  contains `answer_` (C-01, PD-05, PD-08). The published 433/500 judged answers
  and the 308 to 324 of 361 reading-notes result came from readers that saw raw
  ids (see the leak-free re-run below).
- The LongMemEval aggregator marks a run publishable only when every adapter
  has the expected row count, and stamps the gbrain version recorded in the
  rows rather than the local install (PD-01, PD-02). Resume and batch
  completion are keyed on `run_config_hash` (PD-03). The NDJSON validator
  rejects residual error rows unless `--allow-errors` is passed (PD-04).
  Answer-generation outages count as dependency errors (PD-06).
- `all.ts` requires a fresh, valid receipt from every runner it dispatches. A
  missing or invalid receipt is a failure, never an exit-code pass (C-06,
  C-07). It lists every category in the repository with a tier, runs
  `--tier offline` (default), `paid` or `all`, and prints each category it did
  not run with the reason (C-09). Latency categories run alone (C-11). The
  `eval:brainbench:published` script, which claimed N=10 while no dispatched
  runner read N, is removed (C-08). A keyless `--tier offline` sweep at
  `939232f` passed 17 of 17 dispatched categories.
- Cat 2 type accuracy charges every inferred type that differs from gold, so an
  extractor that emits every type can no longer score 100% (C-05). At
  `939232f` this scorer gave 86.6% (240/277 found pairs; 97.1% under the old
  any-type rule, still reported as a diagnostic) and strict F1 41.3% (48.1%
  before); the attendance-direction correction below later replaced both.
  Cat 2 and Cat 3 write receipts and gate on regression floors.
- Cat 3 scores the handle without `@` as documented, because the keyword index
  strips the `@`. Undocumented alias recall is 13.75% (55/400), not the
  published 31.0% (C-03).
- Cat 1 reports Precision@5 with the standard /5 denominator: 29.9% before and
  35.4% after graph traversal, against a ceiling of 36.0%. The legacy
  /min(5, returned) value (39.2% to 46.5% at this pin) is kept beside it
  (C-04).
- The Cat 36 offline smoke fails when search crashes on every probe or finds no
  evidence (PC-05). Cat 34 gates on production-seam cells and reports
  contract-seam cells as informational, so it can pass (PC-08).
- Cat 35 reports the evidence-verified joint score next to the judge-only score
  and excludes judge failures instead of counting them as misses (PC-01,
  PC-03). Recomputed from the committed receipts (dream lane macro): 88.1%
  judge-only is 74.9% joint; the earlier 70.2% is 58.2% joint; the Aug-25
  baseline is 64.7% judge-only (61.5% published) with 8 of 173 failed items
  excluded. Cat 35 writes a common receipt and skips cleanly without keys
  (PC-09).
- Cat 29 judges both answers in one blind prompt in both orders and flags
  position-inconsistent pairs; the earlier "both orders" made the same
  single-answer call twice (B-29-01).
- The multi-adapter `gbrain` row runs the product path (hybrid search with
  relational retrieval). The regex parser for the four query templates stays as
  `graph-oracle-parse`, labeled as an upper bound (C-10).
- Cat 13 reports probes that copy the target page's title, description or body
  as a lexical control beside the conceptual probes. Recomputed from the
  2026-09-09 receipt, gbrain scores 61.5% nDCG@5 on the 246 conceptual probes
  and 53.6% on the 302 lexical-control probes (A-14).
- Every `readdirSync` enumeration is sorted, with a repository-wide test
  (A-06). The Cat 13 probe set is unchanged; Cat 6 injects different mentions
  in some cases with every gated rate unchanged.
- Judges and direct model calls run at temperature 0 where the SDK allows it
  (PC-02, B-29-03, A-03). Judge prompts escape system output, fence it in a
  per-call nonce block, and state that block content is data. Judge prompt
  versions moved, so new judged receipts do not compare with older ones (C-13,
  A-20, B-JDG-01, PC-10).
- `dcgAtK` counts each id once, so nDCG cannot exceed 1 (C-16).

### Corrections to published claims

Every original figure stays visible beside a dated erratum. The README now
states where gbrain actually leads: strict `recall_all@5` of 95.53% (449/470)
on LongMemEval, against 90.0% and 85.7% for our strict recounts of MemPalace's
saved rankings and 87.45% self-reported by ContextFit. Answer accuracy is not a
matched comparison yet, and the README says so.

- **Cat14 calibration (May 18): retracted.** The 75% win rate (6 of 8) and 100%
  axis scores came from a judge that saw each probe's expected behavior and
  knew which answer was calibrated.
- **Cat 3 undocumented alias recall (April 18): 31.0% becomes 13.75%
  (55/400).** The handle without `@` is in the indexed page text and scored
  100/100. Verified by re-running `eval/runner/identity.ts`.
- **Cat 2 link type accuracy (April 18): 70.7% to 88.5% came from a lenient
  scorer.** A strict re-run at `939232f` gave 86.6% (240/277) and strict F1
  41.3% (48.1% before the scorer fix). That count was itself wrong: the answer
  key pointed attendance edges from the meeting to the person, and gbrain
  stores them the other way, so the 86.6% counted 131 reversed edges as
  correct. **With the direction corrected, type accuracy is 74.7% (109/146) and
  strict F1 18.8%** at both `939232f` and `b80cad6`; the regression floors
  moved to 70% / 15%. Cats 1 and 6 are unchanged between the two commits.
  [Report](docs/benchmarks/2026-09-29-repin-cats-1-2-6.md).
- **The multi-adapter `gbrain` row (April 19, April 23, May 23)** came from a
  regular-expression template parser, now `graph-oracle-parse`, and is marked
  invalid as a product score. The September 9 concept report gains a split of
  conceptual and lexical-control probes.
- **Cat 1 precision at five (April 18): 39.2% to 44.7% becomes 29.9% to
  35.4%** when divided by five slots per question (145 × 5 = 725), against a
  ceiling of 36.0%. Verified by re-running `eval/runner/before-after.ts`; the
  legacy denominator now gives 46.5% after, against 44.7% published.
- **Cat 35 retention (August 31): 88.1% is judge-only.** Evidence-verified
  retention, recomputed from the committed receipts, is 74.9% (58.2% before the
  change). The August 25 baseline is 64.7% with judge failures excluded (61.5%
  published) and 51.2% evidence-verified. The README also says the result is
  in-sample.
- **May snapshot, Cats 18b to 29:** every row is marked with the defect of the
  pre-audit runner that produced it, including Cat 29's duplicate-call "both
  orders" scoring.
- **LongMemEval answer accuracy (433/500): invalid.** The answer model saw the
  `answer_` prefix that marks every labeled evidence session id. The README,
  the comparison page and the September 6 report point to the leak-free
  September 29 re-run below and say that the answer comparison with vendor
  self-reports is still not matched. **The reading-notes transfer result
  (308/361 to 324/361) was not re-run and stays pending.** A 30-question check
  found no effect of the prefix on retrieval.
- The README concept claim compares like with like (102/181 for gbrain against
  118/181 for vectors without a reranker; 130/181 with one), and the
  relationship claim reports the overall result (first-place hits 14% to 24%)
  and attendance (0/50) beside the investor example. It discloses that the
  95.53% configuration was chosen on the same 470 questions and that the
  pre-registered 92% answer target was missed.
- The PrecisionMemBench comparison table shows the September 9 corrected gbrain
  rows with their non-null case counts; the invalid May rows are struck
  through, no longer bold (B10).
- `docs/settings.md` and `docs/comparison-systems.md` no longer say that gbrain
  `2efaaf8f` is the installed library; a test checks such claims against the
  `package.json` pin.

### CI and the test suite

- `bun run test` runs the 77 colocated unit tests under `eval/` (counted on
  2026-09-28), the 25 Python orchestrator tests and the validators (published
  LongMemEval recount, LongMemEval opaque-id recount, documentation, links,
  queries, data). CI runs all of them.
- The Bun suite ran in about 2 minutes 25 seconds instead of about 9 minutes
  20 seconds on a 4-core machine when this was measured on 2026-09-28. A test
  preload builds one pre-migrated PGLite snapshot per embedding shape through
  gbrain's own snapshot loader, and `scripts/test-shards.ts` runs four
  ordinary `bun test --shard` processes at once. (Bun's `--parallel` worker
  mode was tried and rejected: tests that call `Bun.spawnSync` hung in 2 of 4
  full runs.) CI splits the tests into four shard jobs and moves type checks,
  validators and hermetic runners into a separate job, each with its own
  timeout. That job runs every keyless category through
  `bun run eval:brainbench` (`all.ts --tier offline`), so the Cat 1, 2, 3 and
  10 gates fail CI on a regression. Two PGLite-building tests carry explicit
  timeouts because they exceed 5 seconds under four shards.
- `tsc` passes with no output filtering: DOM libraries, `@types/js-yaml` and
  `@types/express`, TypeScript 5.9, and small shims for Bun text imports and
  one image encoder signature. CI gates both type checks unfiltered.
- The `postgres@3.4.9` patch is declared in `patchedDependencies`, so the
  cancellation-capable driver `gbrain-reader` expects is actually installed.
- Removed the PGLite postinstall link. gbrain finds the hoisted PGLite assets
  without it.
- Cat30 to Cat33 import SkillOpt through gbrain's public `./core/skillopt`
  export.
- The built-in Tier 5.5 family is labeled `synthetic-outsider` in new
  scorecards; no outside author wrote those questions.
- Documentation follows the opaque session ids: the LongMemEval-M
  preregistration describes the `indexed-projection-v3` build, the
  reading-notes report describes request schema 2, and the May LongMemEval
  report shows how to validate the prefix-bracket stream with
  `--allow-errors`.
- `scripts/check-links.py` checks every link and heading anchor in the
  repository's Markdown on each `bun run validate`; a weekly workflow also
  fetches external links (B12).

### Independent evaluator and paired comparisons (plan amendments 4 and 6)

- **Paired comparator: `bun eval/runner/compare.ts <A> <B>`.** It pairs two runs
  question by question and refuses duplicate ids, missing pairs and questions
  that are eligible on one side only. It reports the absolute change with a
  clustered 95% bootstrap interval, a clustered sign-flip test, the exact
  McNemar test and a power note (the smallest change detectable at 80% power).
  Items share a cluster id, so ten paraphrases of one concept count once. The
  statistics generalize the situation-recall regression gate's bootstrap,
  sign-flip and Holm code (`eval/runner/stats/`), and a test holds the two to
  identical results. Recounting the committed September 6 rows reproduces the
  published reranker comparison: 18 wins and 8 losses over 470 answerable
  LongMemEval-S questions, +2.13 points (interval 0.00 to +4.26), McNemar
  p = 0.0755.
- **Three gates over a preregistered family** (`--family`). Exact correctness
  and safety assertions fail at once with no significance test. Noisy quality
  metrics pass only when non-inferiority within a stated tolerance is shown
  after Holm correction; a wide interval is inconclusive, not a pass.
  Exploratory metrics never gate.
- **Independent evaluator** (`eval/runner/evaluator/`). A gold store keeps
  labels in a private field and hands out scores. The LongMemEval runner keeps
  only gold-free question views and scores through a gold store loaded by a
  separate read of the dataset, checked byte for byte. Cat13 gold comes from a
  separate corpus read and must match the runner's probes id for id and text
  for text. A reference scorer reimplements the metrics without importing the
  product.
- **Input allowlist** for every payload sent to the system under test or a
  reader or judge. It refuses undeclared fields, non-plain objects and any raw
  dataset session id beyond what the conversation text accounts for, whether or
  not the id starts with `answer_`. A violation voids the run. It covers
  LongMemEval retrieval and answers and Cat13, and in the final fix wave also
  the reading-notes reader input and captured request, Cat 29's question and
  pairwise judge, and Cat 35's transcripts and scaffold (no gold id), coverage
  judge (no verbatim anchor beyond the judged document), leak judge and
  usability judge (no gold statement beyond the pages). Receipts record the
  gold-store fingerprint, scorer version and boundary names under
  `resolved_config.evaluator`.
- **Adversarial tests** the evaluator must catch: known rankings, permuted
  labels, removed metadata, duplicate ids, an empty system, wrong answers, and
  adapters that leak gold, return nothing or return duplicates
  (`test/eval/evaluator-adversarial.test.ts`).
- Cat13 per-question rows gain `cluster_id` (the target concept) and, when an
  adapter repeats a page, `duplicate_results`. Scores are unchanged: repeated
  pages already earned nothing.
- [Comparing runs](docs/comparing-runs.md) explains all of the above.

### gbrain pins, category registry, receipt v2 and the budget ledger

- **gbrain is pinned to master.** On 2026-09-29 the pin moved from `939232f`
  (a side branch) to master `b80cad6` (v0.59.13.0), and at integration it moved
  again to master `608a174` (v0.60.10.0). The memory-cue experiments
  (situation recall, the LongMemEval-M pilot and Cat 36 cue arms) need code
  that exists only on gbrain's `capy/situation-aware-recall` branch, so they
  load a separate package alias, `gbrain-cues`, pinned to `939232f`. Cat 36 and
  situation-recall runtimes pick the package from the arm: cue and summary
  arms use `gbrain-cues`, every other arm measures the pinned product. Pins
  are read from `package.json` (`eval/runner/pins.ts`).
- **Re-pin check at `608a174` (2026-09-29).** Cats 1, 2 and 6 give the same
  data as their committed `b80cad6` receipts (Cat 2 still 74.7% type accuracy,
  18.8% strict F1), so no published number moves. The offline tier passes
  every dispatched category, and Cat 34 passes 12 of 12 against a gbrain
  checkout at the same commit. Two behavior changes in gbrain surfaced:
  - gbrain v0.60.6.0 (#5675) records a file import's `file://` origin in
    `source_uri`, which also server-stamps `ingested_at`. Cat 24's file-import
    probe and its native collector now expect that origin, and still require
    `source_kind` and `ingested_via` to stay empty. Before this pin the probe
    expected all four fields empty.
  - gbrain v0.60.6.0 widened its relationship parser. The keyless
    relational-ab check fires on 33 of 145 paraphrased questions at `608a174`,
    against 0 at `b80cad6`; template firing is unchanged at 58. The paid
    paraphrase measurement stays dated to `b80cad6`, and the README, the report
    and TODOS carry a dated note.
- **`gbrain-reader` pins gbrain master `e78f1c3`** (v0.59.0.0), replacing
  `a9de062`, which is on no branch. The two commits' `src/` trees and
  `package.json` are byte-identical; the 22 reading-notes tests pass.
- **ZeroEntropy cells are retired** (supersedes PR #35). Cat 18 compares OpenAI
  and Voyage embedders; Cat 18b pairs each with `voyage:rerank-2.5`. Both are
  dispatchable paid categories again.
- gbrain v0.59.10.0 saves a page's text when embedding fails instead of
  throwing. Runners that measure vector or hybrid search treat such a deferred
  embedding as an error, so a provider outage can no longer be scored as
  keyword-only retrieval under an embedding label.
- **`eval/registry.ts`**: one row per category with its legacy alias, family,
  tier (H hermetic, K keyed under $1, P paid), cost estimate and its basis,
  receipt path, headline metric and denominator, gate status, evidence
  maturity and a short statement of what it measures. `all.ts` reads it and
  accepts `--tier H|K|P`. No category was renumbered. The registry lists the
  lifecycle experiment and the sealed confirmation set, and
  `test/eval/registry.test.ts` fails when a file under `eval/runner/` is
  neither a registry script nor listed in `RUNNER_HELPERS`.
- **Receipt schema v2.** Every receipt records the content hash of the evals
  tree that ran (uncommitted edits included), the declared pin and content
  hash of the gbrain package actually loaded, planned, attempted, scored and
  errored probes with errors kept apart from misses, and cost, p50/p95 latency
  and tokens delivered to models when a runner measures them. v1 receipts
  remain readable. Cost and delivered tokens are recorded as a measured zero
  in 16 keyless runners and stub modes, from the budget ledger in
  relational-ab live runs, and latency in Cats 13b, 28 and relational-ab.
- **Budget ledger** (`eval/runner/budget-ledger.ts`). LongMemEval, Cat 13, Cat
  35 and relational-ab live runs refuse to start without `--budget-usd`, print
  their estimate, and reserve every provider request (retries and gbrain's
  internal calls included) against the run budget and a $500 program cap
  before sending it. Reservations reconcile to provider-reported usage. The
  ledger is a gitignored JSON file (`.budget/ledger.json`), tested with mocked
  providers. `longmemeval-batch.sh` opens one ledger run and passes
  `--budget-run-id` to every worker, so `--budget-usd` caps all workers and
  restarted batches together.
- Receipts stop recording machine-local paths: `writeReceipt` makes paths under
  the checkout repo-relative, `bun eval/runner/receipt.ts scrub <file>` also
  rewrites home and temp paths before a receipt is committed, and a test fails
  on any committed receipt with such a path, except historical receipts frozen
  by hash (B11). The frozen list holds the 63 receipts recorded before the fix
  wave plus the two lifecycle receipts, which are kept byte-for-byte because
  the manifest and the recount test pin them.

### Sealed confirmation set (plan amendment 1)

The LongMemEval-S questions and the Cat13 held-out concepts were used to
choose gbrain's settings, so they are now development data. This release
freezes a separately written confirmation set for future release decisions and
publishes only its method, counts and SHA-256 commitments. No gbrain run has
touched it.

- **Sealed confirmation set v1.** 30 fictional personas, each with a 55-chat
  history (20 personal chats, 35 general-help chats), and 150 questions: 30
  each of single-session fact, multi-session aggregation, temporal reasoning,
  knowledge update and abstention. Written by OpenAI `gpt-6-sol`, a model not
  used for LongMemEval or any earlier corpus here. Personas share no
  occupation, hobby or life arc. Labels come from the generation ledger. The
  questions, chats and labels stay private;
  `eval/data/sealed-confirmation-v1/manifest.json` holds their commitments.
  Protocol:
  [`2026-09-29-sealed-confirmation-protocol.md`](docs/benchmarks/2026-09-29-sealed-confirmation-protocol.md).
- **Solvability controls, reported and never used to drop items.** With only
  the gold chats, a Claude Sonnet 4.6 reader answered 150/150 (GPT-4o judge,
  official LongMemEval prompts). With no chats it answered 0/120 answerable
  questions and, as expected, 30/30 abstention questions.
- **Overlap audit.** Against LongMemEval S and M: 0 of 150 questions identical,
  highest word-set similarity 0.33, 0 persona full names, 0 of 1,650 chats
  sharing a 13-word run of text. All 500 M questions are S questions.
- **`eval/runner/sealed-confirmation.ts`.** Runs gbrain through the LongMemEval
  runner's code path on a questions file that passes an input allowlist, then
  scores with the private labels path given only at scoring time. Scoring
  refuses a labels file that does not match its commitment and logs every
  access with its purpose and decision id.
- **`eval/generators/sealed-confirmation-gen.ts`** with frozen prompts, and a
  durable spend-reservation ledger checked before every paid request.
- Cost: $17.83 in paid API calls, $15.82 generation (including two one-persona
  pilots) and $2.00 solvability.

### Memory lifecycle experiment (plan amendment 8)

A new experiment follows one small vault through a full memory lifecycle
(ingest, query, an ingest during an embedding outage, corrections, a full
reconcile, a forget, a restart) and scores what an agent can read against a
ledger the evaluator writes itself. It compares four gbrain builds on PGLite
and Postgres through the local CLI, MCP stdio and MCP HTTP, twice, at $0.

- **`eval/runner/lifecycle-experiment.ts`** and `eval/runner/lifecycle/`: the
  scenario and ground-truth ledger, drivers for the three interfaces, a
  hermetic OpenAI-compatible hash embedder with fault injection, the scorer,
  and copied-overlay build preparation. A build runs only if its copied files
  hash to the requested commit's tree, no symlink exists under `src/`, and
  `gbrain --version` matches its `VERSION`.
- **`eval/runner/lifecycle-report.ts`**: tables from a receipt, and a
  cell-by-cell comparison of repeat runs.
- **[Lifecycle report](docs/benchmarks/2026-09-29-lifecycle.md)** with a
  primary run and a repeat.
- Measured 2026-09-29: forgetting one entity's fact expired the identical claim
  on another entity, and refused the same claim for a third, in 18 of 18 cells
  on v0.59.3.0, v0.59.11.0 and master v0.59.13.0. Master plus #5666 fixed both
  in 6 of 6. A remote caller read a private page's tags in 4 of 4 remote cells
  on v0.59.3.0 and v0.59.11.0, and 0 of 4 from master (#5676) on. Still failing
  on every build: a slug collision stops its source's sync, so files after it
  are never imported; a renamed page loses its inbound link and its old slug;
  on PGLite with a live MCP server, delegated syncs extract 0 or 1 of 8 links,
  and `gbrain extract --stale` was refused in 240 of 240 attempts.

### Leak-free LongMemEval answer re-run (2026-09-29)

With session ids made opaque, gbrain's house reader answered **439/500
(87.8%)**. A GPT-4o reader using LongMemEval's official reading prompt, on
exactly the same retrieved sessions, answered 430/500 (86.0%); paired, that is
21 wins and 30 losses, exact McNemar p = 0.26, so the readers are not
demonstrably different. The run used the reranker off and the notes reader
with 1,024 output tokens, measured on gbrain PR 5676 at `a7cb37b`. That is not
the September 6 configuration, so it does not measure how much the leak
helped.

- **Report: [LongMemEval answers without the answer key](docs/benchmarks/2026-09-29-longmemeval-opaque-qa.md).**
  Strict retrieval on the same rows was 435/470. A 100-question component
  study with the reader and evidence held fixed found that the evidence budget
  matters far more than the prompt. Full retrieved sessions (about 15,800
  input tokens) gave 89/100. The five retrieved chunks alone (about 3,400
  tokens) gave 65/100 with gbrain's reader prompt, 65/100 with a plain prompt
  and 64/100 with `gbrain think`'s prompt; each prompt against gbrain's was
  p = 1.0. The report lists four harness stalls, a machine restart and the
  paid cost (about $59.6).
- Receipts under `docs/benchmarks/2026-09-29-longmemeval-opaque-qa/`: summary,
  per-question table, and rows for all five arms; the official-judge files;
  the full reader and judge prompts (gzip); chunk texts, logs, scripts, and
  provenance with dataset and cache hashes. Twelve manifest entries pin their
  hashes and the counts 439/500, 430/500, 65, 65 and 64 of 100, and 435/470.
- `scripts/verify-longmemeval-opaque-qa.py`, a keyless recount run by
  `bun run validate`. It re-derives every arm's verdict counts, the paired
  tests and the strict recall count, and checks that none of the 1,300 saved
  reader prompts contains `answer_` or a retrieved raw session id.

### Final fix wave on the September 28 audits

- **Relationship retrieval does not help on reworded questions.** A seeded
  paraphrase grammar, committed before scoring, rewords the 145 world-v1
  relationship questions without changing their answers. At gbrain `b80cad6`,
  over three ingestion orders (435 paired runs per wording), relationship
  retrieval fired on 174 template runs and 0 paraphrase runs. Template
  wording: first-place hits 27.6% to 42.8% (72 runs better, 6 worse), recall
  at five 0.737 to 0.763 (18 better, 0 worse, 6 distinct questions).
  Paraphrased: 0.411 recall at five and 4.8% first-place hits in both arms, no
  run changed (audit B-RAB-01, issue #24 finding 6).
  [Report](docs/benchmarks/2026-09-29-relational-paraphrase.md).
- **Cat 6 bare-name mentions: 50/50 linked** by gbrain's by-mention pass (a new
  gazetteer arm), 0/50 by the ordinary links pass. The pure-extractor gates are
  unchanged (250 probes, recall and labeled precision 1.0).
- **Gates that could pass on nothing.** Cat 27 fails when no probe improves; it
  currently passes because one of four probes gains 3.1 points of nDCG@10, and
  every probe's ranking changes (B-27-01). Cat 24's dedup probe requires the
  hash short-circuit itself (status `skipped`, unchanged `updated_at` and chunk
  ids); a forced re-chunk fails it (B-24-01). Cat 32 Part B needs at least one
  candidate the held-out gate blocked; no regression with zero blocks is
  `partial` (B-32-01). Cat 30's `seed-no-brain-first` held-out scores
  retrieval of a generated topic page from a brain Cat 30 imports, instead of
  citations an empty brain could only invent (B-30-01).
- **Unpublishable stub receipts.** Cat 19 and Cat 27 hash-embedding runs are no
  longer publishable (A-22, B-27-01); Cat 29 stub runs report `partial` and no
  longer overwrite a crashed side's zero (B-29-04); perf is unpublishable when
  no threshold was evaluated and counts only successful link writes (C-11).
- **Data integrity.** `validate-data.ts` checks amara-life hashes under the
  generator's scheme (per record for JSONL and calendar entries, per file
  otherwise): 424 of 424 manifest items verify, and a mismatch fails instead
  of warning (C10). `poison.json` is generated from the planted fixtures; the
  five gold stubs with no generator or runnable consumer (`backlinks`,
  `citations`, `entities`, `personalization-rubric`, `qrels`) are removed, and
  a hand-written template row fails validation.
- Smaller audit items: Cat 13 gap localizer withholds its proposal above a 5%
  re-simulation mismatch and reads the committed E0 receipt (A-16); malformed
  `CAT18_MIN_RECALL` / `CAT21_MIN_MRR` throw and overrides are unpublishable
  (A-23); a zero-query Cat 18 cell is invalid (A-24); situation-recall Cat 13b
  over its infra cap is an error (A-25); Cat 13b drops its gateway memo and
  restores `GBRAIN_SOURCE_BOOST` (A-17); Cat 22's presence floor is the seeded
  count minus two (B-22-01); Cat 33 B-pre reports no transfer ratio (B-33-01);
  Cat 30/33 gates need all but one seed scored (B-30-04); Cat 32 `sel_climb`
  compares like splits (B-32-02); Cat 28 isolates `GBRAIN_HOME` and records
  failed-pass latency (B-28-01); Cat 35 leakage leaves judge-failed hits out of
  the denominator, including in the native Cat 35 reconstruction (PC-04); the
  shootout driver reports `partial` (PD-15); `query:validate` rejects unfilled
  scaffold placeholders (PD-17); the skillopt sentinel clears stale partial
  results (B-SH-01); relational-ab `--limit` samples across templates
  (B-RAB-02).
- Cat 6's header said gbrain has no bare-name linking; it does, through the
  by-mention pass. Cat 3 and Cat 4 headers and registry names say they test
  keyword alias lookup and timeline storage, and name the gbrain features they
  leave untested (F3, F4, F5).
- `gold/contradictions.json` is documented as reserved for the planned N2
  category. Both claims appear verbatim in their source text for 9 of 15
  fixtures, which N2 must check first (F6).

### Plan documents

- `docs/plans/2026-09-28-gbrain-10x/` records the approved gbrain 10x plan, its
  outside review and the five September 28 audits (evals correctness, evals
  docs and infrastructure, coverage and categories, gbrain read path, gbrain
  write path). The docs index links them.

### Limits

- Cat 30 to 33 model calls and the Cat 35 dream and facts lanes run inside
  gbrain and still use the provider default temperature. The reading-notes
  reader keeps its published default temperature so that an opaque-id rerun
  changes one variable.
- The reading-notes result stays pending until its opaque-id re-run, and the
  retracted Cat14, Cat 29 and multi-adapter figures stay invalid until paid
  re-runs. A reranker-on LongMemEval answer run needs a Voyage key.
- Receipt v2 cost stays null in paid runners not yet wired to the budget
  ledger (Cats 14, 15, 18, 18b, 20, 21, 25, 26, 29 live, multi-adapter,
  PrecisionMemBench).
- The evaluator separation is still in-process; a product in the same process
  could still read dataset files. The sealed confirmation set is not yet wired
  to the paired comparator.
- On 2026-09-29 gbrain's own `gbrain eval compare` printed a bootstrap
  methodology string without computing a bootstrap
  (`src/commands/eval-compare.ts:243`). gbrain v0.59.18.0 (#5685), included in
  the `608a174` pin, replaced it with a paired cluster bootstrap.
- Cat 34 records a skip in CI because it needs an external gbrain checkout.

## [0.10.0] - 2026-09-25

Taking brief notes before answering helped the tested readers use intact
conversations. On 361 fixed-retrieval questions, the historical Sonnet 4.6
reader rose from 308 to 324 judged correct answers; the separate 500-question
GPT-4o oracle replication found gains with notes in both natural-language and
JSON presentation. This measures answer reading, not retrieval or production
readiness. Nine historical notes answers hit the 512-token output limit, and
source audits exposed grading artifacts.

In a separate release smoke, all nine selected prior cutoff responses ended
naturally at the new 1,024-token limit. That is a completion check, not a
new accuracy measurement, and its $0.562143 spend is outside the study total.

### Added

- A dated standalone report with original public per-question labels, repeat
  controls, regrades, cost aggregates and private-source provenance. It keeps
  the earlier failed excerpt approach identifiable and does not publish
  conversations, prompts or model-generated answers.
- A keyless, fail-closed recount that reproduces every paired score and
  category breakdown, rejects incomplete/mismatched streams, and checks
  aggregate token-priced spend including the earlier failed pilot. No model
  call runs from the report, recount or tests.
- An offline paired-request preparer through the GBrain sanitizer and an
  explicitly opt-in gateway execution lane with a finite spend cap and
  per-attempt accounting. The new lane reports completion and cost; it does
  not claim new answer accuracy without graded responses.

### Changed

- Document the companion GBrain notes-first reader default and direct
  override separately from the immutable historical 512-token study. The
  packaged 1,024-token default is a new setting that needs its own measured
  comparison; this release does not claim its performance was tested here.
- Keep the established `gbrain` pin for historical runners and add a separate
  immutable `gbrain-reader` pin only for the new comparison path. Retain its required
  `postgres@3.4.9` patch at the repository root so Bun's frozen lockfile
  install can resolve the transitive patch from a clean checkout. (September 28, 2026 correction: this patch was never applied, because
  `package.json` did not declare `patchedDependencies`; v0.10.2 declares it.
  The "historical runners" results also came from gbrain `2efaaf8f`, not
  from the `939232f` pin kept here.)
- Restrict CI TypeScript filtering to diagnostics whose path begins with
  `node_modules/`, so a repo-owned error mentioning a dependency path still
  fails instead of disappearing.

### Limits

The public labels and token aggregates support a keyless recount, not
generation of the private historical responses or an independent per-call
audit. The two study phases share questions and differ in dates and reader
models, so they are not independent confirmations.

## [0.9.0] - 2026-09-23

Engineers can now test whether situation cues help retrieve the original notes
needed by an indirectly worded question, and inspect the evidence required to
reject a regression. This release adds the
[evaluation protocol and harness](docs/benchmarks/2026-09-23-situation-recall-protocol.md),
not a measured retrieval gain. No paid comparison or all-category no-regression
result is published here.

### Added

- Cat36 Associative Retrieval: 120 fictional scenario families across five
  domains, with 160 development and 320 holdout probes. Its primary metric
  requires all labeled source spans in the five actual production chunks,
  rather than crediting a correct page with the wrong passage.
- Production cue-build receipts, frozen-index Scene/Horizon read-time
  comparisons, separate Bridge construction, and a real contextual-summary
  control. Deterministic provider stubs remain nonpublishable plumbing checks.
- A complete category inventory and paired release gate covering native metric
  denominators, floors, slices, source identity, execution observations and
  critical case losses. Missing, partial, stale or unsupported cells block release.
- Explicit programmatic category drivers, a native Cat13b pilot, source and
  reminder replays, and separate answer-grounding replays that retain original
  outputs and judge attempts. The LongMemEval secondary check is not official
  answer accuracy.
- OpenRouter development controls with fixed model routes, local request and
  reservation limits, and fsynced, sanitized request/response evidence. A closed
  source-only policy separates construction from embedding-only replay; it is
  preparatory infrastructure, not a new dataset or measured capability result.
  Operator-controlled diagnostics remain nonpublishable and do not claim an
  external provider credit cap.
- A separately registered v2 source-only policy for the v4 source-reference
  formatter. It checks the actual installed formatter's canonical wire content
  without treating internal excerpt metadata as a public request shape. The
  historical v1/v3 contract and all financial and output ceilings remain intact.

### Changed

- Pin the candidate product to `939232f1746381b4e932d620d6c709e29198f14c`
  (gbrain v0.55.0.0), while keeping the historical dependency and fresh baseline
  identities distinct. CI uses supported Bun 1.3.13.
- Retain previously omitted native per-item observations without changing
  benchmark inputs, scoring formulas or published historical artifacts.
- Add opt-in LongMemEval evidence capture and isolated HOME/configuration paths,
  with exact loaded-code, model, source and build identities.

### Fixed

- Keep the existing keyword and identity fixtures readable through current,
  revision-bound projections while preserving their original text and labels.
- Distinguish a valid zero-score judge control from an unavailable judge, and
  update tool-bridge test fixtures for atomic page snapshots without relaxing
  their behavior assertions.
- Preserve malformed or over-budget raw responses and existing LongMemEval
  receipts on rejected capture, score legitimate bounded search misses, and
  verify the product's actual configuration-file resolver.

### Not yet measured

For publishable comparisons, independent corpus and recipe review, real input
catalogs, supported transport and protocol coverage, enforced external provider
allowances, and complete live B/C0/C1 receipts remain prerequisites. The cue
builder's durable cap does not create a whole-cell spending limit. Unattributable
traversal results and other missing evidence remain blocked; hermetic checks do
not prove semantic quality, privacy, reminder precision or release readiness.

## [0.8.0] - 2026-09-09

Engineers can now choose a retrieval configuration by the questions they need to
answer. The rewritten guides explain word search, vectors, relationships, and
ranking through concrete cases. The [retrieval refresh](docs/benchmarks/2026-09-09-retrieval-refresh.md)
publishes all eleven planned experiment cells, including losses and the settings
that produced them.

### Added

- Three reading paths: [understand retrieval](docs/retrieval-lessons.md),
  [choose settings](docs/settings.md), and [inspect the research](docs/README.md).
- A controlled production relationship comparison with shared indexes and query
  vectors. It improved recall on 15 of 145 questions in each of three ingestion
  orders, with no recall losses; attendance questions did not improve.
- Complete concept, source-preference, baseline, and PrecisionMemBench results,
  with per-question rankings, paired comparisons, charts, and API accounting.
  Recorded usage estimates total $0.7133 before credits, within the $1,000 ceiling.
- Reproduction and verification scripts, explicit configuration records, and
  regression tests for result order, failed features, shared evidence, and spending limits.

### Changed

- Rewrote all 42 authored documents, including 18 historical reports, in plain
  English. Preserved benchmark inputs, generated evidence, tested prompts,
  historical measurements, and the gbrain dependency pin.
- Separated finding evidence from answering correctly. The September 6
  LongMemEval records support recounting retrieval and saved judgments; omitted
  answer text prevents independent re-judging.
- Dated external comparisons, corrected stale configuration and cache guidance,
  and linked adoption recommendations to their workloads and evidence.

### Fixed

- Hybrid adapters preserve gbrain's final order and keep the first occurrence
  of each page, so they no longer undo reranking or deliberate relationship placement.
- Failed searches produce valid diagnostic receipts. Offline publication checks
  reject incomplete relationship comparisons and can follow saved report paths
  after the repository moves to another checkout.

## [0.7.0] - 2026-09-06

The [ranking experiment](docs/benchmarks/2026-09-06-longmemeval-ranker-wave.md) showed that preserving additional evidence helped multi-part conversation questions. The release default reached **95.53% strict recall_all@5 (449/470)**, compared with **80.64%** for the previous default. The result-cutoff step had been dropping a second required session.

The first judged answer-quality run scored **86.6% (433/500)**. That is a different measure from finding the evidence, and this release made no cross-system answer-quality claim.

Two other changes addressed specific ranking failures: the metadata boost gate improved Cat13 held-out nDCG@5 from **53.0 to 57.8**, and preserving graph-derived relational results through reranking improved NamedThingBench hit@1 from **3/39 to 21/39**. Expansion-weight budgeting and keyword-arm confidence did not satisfy their decision rules and did not become defaults.

### Evidence and configuration

- Added compacted per-question results for eight LongMemEval arms and the judged run, cutoff replays, miss diagnostics, Cat13 E0/E2/E3 results, NamedThingBench R1 results, aggregate JSON and two SVG charts.
- Added a converter from the gbrain harness's NDJSON into the chart runner's `RunnerOutput` format.
- Updated both dependency files to the ranking release. The installed pin became merge commit `2efaaf8f`, gbrain v0.48.4.0. Updating only `package.json` had previously left frozen installation broken and local runs on v0.48.2.0.
- Cat13 receipts now identify the resolved `balanced` bundle and explicit overrides. They expose whether two nominally similar runs inherited different defaults.
- E1 localization and Cat27 graph-signal comparisons explicitly select `search.metadata_boost_gate=always` when testing the old, ungated behavior. The E1 live result records `gate_always` so its replay can be checked.

### Cat13 runner improvements

All adapters now use the selected embedding model and dimensions. Flags override `CAT13_EMBEDDING_MODEL` and `CAT13_EMBED_DIMS`; defaults remain `openai:text-embedding-3-large` at 1536 dimensions. Receipts record the gateway state after each adapter initializes, and mismatched settings invalidate the run.

The gbrain-backed adapters accept explicit reranker and autocut flags, both off by default in this runner. Reranker-on selects `voyage:rerank-2.5`, requires a Voyage key, rejects fake embeddings, and must produce observed reranker scores. Expansion budgeting, keyword-arm confidence and generic `--search-pin KEY=VALUE` support controlled comparisons. Unknown CLI flags are rejected.

The concept split defaults to 20 tuning concepts and 10 held-out concepts, seed 42. Scores and per-template results are reported separately; questions spanning both sets stay in the overall result but not either subset. See the [Cat13 recipe](eval/runner/README-cat13-phase-e0.md).

### Test reliability

A process-global embedding transport could be reset by another test, causing a supposedly hermetic run to call a live provider. The runner now reinstalls its transport and verifies it before ingestion and queries.

PGLite's roughly 1 GB WASM allocation also delayed garbage collection. Tests accumulated 1–2 GB of temporary objects and more than 50,000 memory mappings, approaching the default kernel limit of 65,530. Collection is paced every 40 imported pages, every 25 queries and after teardown. Full-suite peak mappings fell from about 55,000 to 16,000 without changing assertions.

## [0.6.1] - 2026-09-02

A fresh [LongMemEval-S comparison](docs/benchmarks/2026-05-07-longmemeval-s.md) measured gbrain v0.48.2.0 on the cleaned September 2025 dataset. Each arm scored 470 answerable questions at k=5 in one run, with zero errors.

| Arm | Strict recall_all@5 | Questions |
|---|---|---|
| Hybrid | 93.19% | 438/470 |
| Hybrid with reranking | 95.32% | 448/470 |
| Hybrid with session diversity | 93.40% | 439/470 |
| Session diversity plus reranking | 95.53% | 449/470 |
| Hybrid with query expansion | 54.89% | 258/470 |

The reranker gained 18 questions and lost 8 compared with hybrid. Its any-hit score was 99.79%. Temporal-reasoning recall rose from 84.3% to 89.8% (107 to 114 of 127), the knowledge-update and three single-session types reached 100%, and multi-session recall stayed at 92.6% (112/121).

Session diversity added one question without reranking. Expansion lost 183 and gained 3; its earlier v0.48.0.0 measurement was 49.6%. More alternative phrasings did not help at this five-result limit.

### Reproducibility and comparisons

The dependency moved to `5cfb84f1`, the v0.48.2.0 PR #4792 head, pending its merge pin. Reranker specifications explicitly selected `voyage:rerank-2.5` and derived the required `VOYAGE_API_KEY` from that model choice.

The 93.19% hybrid result matched the v0.48.0.0 receipt and could be compared with the May 83.40% result. A pre-fix run at `2a56b512` recorded 51.39%. All five arms and the pre-fix stream were committed with artifact hashes, an aggregate and regenerated charts.

The charts separated strict recall from any-hit and answer accuracy. Their contextual comparisons used our recomputation of MemPalace's strict scores, 85.7% raw and 90.0% with LLM reranking, and ContextFit's self-reported 87.45% with its label-leakage qualification.

### Compatibility fixes

- Reconciled `package.json`, previously 0.5.1, with `VERSION` at 0.6.1.
- Updated graph traversal contract tests for gbrain #4704's bidirectional `GraphPath[]` result shape. Tests retained the depth-10 cap, explicit depth and depth-2 default checks.
- Cat15 reads `PROPOSE_TAKES_PROMPT_VERSION` from gbrain instead of a stale literal. The prompt text also changed in gbrain #4736, so the old Cat15 F1 result required a live remeasurement.

## [0.6.0] - 2026-09-01

Outside reviews #26 and #24 prompted stronger links between claims and saved results. The review's sub-claim about PR #13 containing benchmark figures was refuted.

### Saved evidence

- Committed the May LongMemEval stream: 2,696 rows, hash `a26453…3d0b`. An offline regression test recalculates all four adapters' summaries and per-type results. The previously referenced but missing NDJSON validator was added.
- Added `docs/receipts-manifest.json`, which maps selected claims to artifact hashes and expected values or explicit gaps. The declared gaps were SkillOpt, relational recall and the stability snapshot.
- Committed the June Cat34 originals and a dated offline rerun at `2a56b512`: know-to-ask failures 0/149 and push recall 0.9063 / 1.000 / 0.5521. The report disclosed that it relies on counters reported by the system under test and preserved historical charts.
- Cat35 receipts began recording server-reported model IDs and call counts. Cross-run deltas require matching resolved models; `claude-sonnet-4-6` remained a movable alias rather than a dated snapshot.

### Session-level diagnostics

The May top-five chunk lists averaged 2.68 distinct sessions, with 99.6% containing fewer than five distinct sessions. This motivated explicit session-diversity adapters, including expansion and reranker variants. It did not itself prove diversity would improve accuracy. Existing adapters retained their behavior, rows gained a `run_config_hash`, and aggregation rejected mixed configurations.

### Clearer claims

The comparison guide identified MemPalace's 96.6% as any-hit recall and labeled the then-quoted 97.66% gbrain comparison accordingly. ContextFit's 84.3% token-plus-certificates and 87.45% fused strict scores were separated from gbrain's May 83.40% / 84.26%. LETHE, Memoria, Mem0 and a PrecisionMemBench comparison were added with sources.

PrecisionMemBench's 0.582 became an explicitly qualified upper bound and the default was corrected to 0.075. Cat35's “zero junk leakage” became 1.2% (1/86), Cat34's 0.552 Codex integration result was included, and the historical relational 97.9% / 49.1% result gained a pre-audit qualification.

CI stopped swallowing typechecker crashes. Phase 2 smoke arguments were changed to an array.

## [0.5.1] - 2026-08-31

The May LongMemEval scoring error was corrected at $0 by rescoring the saved output. The same returned and expected sessions produced:

| Adapter | Strict recall_all@5 |
|---|---|
| Keyword | 10.64% |
| Vector | 79.36% |
| Hybrid | 83.40% |
| Hybrid with expansion | 84.26% |

There were 470 scored questions; 30 abstention questions were excluded. Hybrid multi-session recall was 71.9% and temporal-reasoning recall 69.3%. Knowledge-update also lost credit on one question requiring multiple sessions.

The old score reconciled exactly: 459 answerable any-hits plus 29 abstention any-hits gave 488/500 = 97.60%. All 500 reference answer sets matched the dataset, there were no error rows, and 696 resume duplicates were removed with successful rows preferred. Saved summaries are `rescore-may-2026-08-31.json` and its generated Markdown companion.

Under strict scoring, expansion added four questions, or 0.85 percentage points overall, and 3.9 points on temporal reasoning. The earlier “no effect” conclusion came from an almost saturated any-hit metric.

Reproduction examples were corrected: `--path` takes the file path, `--dataset` the split name, and the runner defaults to k=8. A published k=5 comparison must select it explicitly. A fresh run of newer gbrain code remained separate work at this release.

## [0.5.0] - 2026-08-31

**Scoring definitions changed. Earlier scores cannot be compared directly with post-audit runs.** The [audit](docs/audit/2026-08-31-eval-audit.md) verified 237 findings and drove these changes:

- Recall counts unique IDs; precision@k divides by k. LongMemEval uses all-required-session recall. Model judges must return every required criterion at temperature 0.
- Common receipts distinguish success, failure, skip and error origin. The category runner reads receipts instead of interpreting every zero exit as success. System failures remain scored misses; excessive harness failures invalidate a run at the stated greater-than-10% limit.
- Fixed Cat13/Cat13b gateway setup, asynchronous link extraction, LongMemEval imports and 17 runners' version stamps. The gbrain dependency and lockfile were pinned.
- About 12 tests that could not previously fail gained reachable failure conditions, feature boundaries and negative controls. Judges were blinded where needed. Unintended reranking was removed from embedder comparisons.
- Repaired source-data references, an overwritten synthetic deal page and the q11 answer label with a recorded rationale. Baseline latency capture became serial; the old concurrent measurements were about ten times too high.
- Added offline CI checks for types, tests, data integrity, selected end-to-end runners and the qrels/baseline comparison.
- SkillOpt held-out tasks gained different, stricter judging criteria. Earlier held-out scores tested topic transfer but reused training criteria.
- Wrapper scripts now propagate failed categories. The LongMemEval batch script respects the dataset and its size. Shootout scripts check each cell, and Phase 1 has a wall-clock limit. The prior environment-expansion bug had silently killed four of seven cells.

Releases 0.3.0 and 0.4.0 landed during remediation. The final pin was v0.47.8.0 (`2a56b512`), six commits after the audited v0.47.6.0 code. The remediated suite was rechecked against it.

## [0.4.0] - 2026-08-31

The [Cat35 report](docs/benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md) added before-and-after runs around gbrain's write-path fixes in [PR #4742](https://github.com/garrytan/gbrain/pull/4742). They used the same corpus, judge model and prompt version.

Dream-lane retention reached **88.1%**, with a 95% interval of **82.0–93.5**, compared with 61.5% in the original publication and 70.2% immediately before the change. All 20 expected sessions produced pages, up from 16. The four recovered sessions used verified quoted segments despite falling below the ordinary triage threshold; routine controls did not trigger the rescue.

Quote fidelity reached 82.7% from 45.4%, claim hallucination fell to 7.0% from 14.1%, and facts-lane recall reached 64.8%. Adding an idea category improved idea recall from 38.3% to 50.0%. Both new receipts were preserved alongside the original, with qualifications about single-run judge variation, changed quote denominators and a distractor judgment changing.

The [Cat34 update](docs/benchmarks/2026-06-12-brainbench-memory.md) recorded know-to-ask failure falling from 0.150 to 0.000 on all three integrations after gbrain v0.46.15.0. False fires were 0.000, push recall 0.906 / 1.000 / 0.552, and precision 1.000.

The dependency advanced to `2a56b512`, v0.47.8.0. The PGLite teardown freeze no longer reproduced there; six skipped test teardowns were restored after watchdog-protected verification.

## [0.3.0] - 2026-08-27

Added Cat35 to measure what survives when a working conversation becomes memory: facts, ideas, decisions, entities and emotional context.

The [first publication](docs/benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md) measured **61.5% retained content** (95% interval 45.0–77.6), 85% usability, zero distractor leakage and 14.1% hallucinated claims. The verbatim control measured 93.1% judged coverage, 100% leakage after the case-insensitive correction, and 0% usability. Emotional-context recall was 71.4% versus 52.5% for facts; the separate facts extractor scored 69% on facts and 38% on ideas.

The committed corpus contains 24 fictional sessions, six scenarios, 173 important content units with verbatim anchors, 86 distractors and two attribution hazards. Its skeleton is deterministic; its prose came from cached Opus generation.

The runner defaults to a small paid setup check, historically about $0.10. The full package command selects `CAT35_FULL` and performs a cost preflight. Receipts include comparison deltas, triage thresholds and a judge-calibration scaffold.

Review added case-insensitive anchor checks, full-corpus publication requirements, evidence-backed judge verdicts, explicit judge-failure handling and transcript hash validation. The leakage correction changed the verbatim floor from 96.5% to 100%; dream remained 0%.

The dependency was pinned to gbrain v0.46.3.0, installation gained the PGLite path repair, and category-runner/tool-bridge tests were fixed. The Bun teardown freeze was temporarily worked around and tracked upstream.

## [0.2.0] - 2026-05-29

Integrated [PrecisionMemBench](https://github.com/tenurehq/precisionmembench), using tenurehq's MIT fixtures and scorer at `c9689ca`. The test separates how much relevant material search returns from whether a later model writes a good answer.

The initial default hybrid score was reported as **0.076 precision**, with recall 0.99. Returning many pages made recall high but precision low. Later documentation reconciled the default to its saved value, 0.0752.

That experiment led to optional adaptive result limits. The historical tight setting scored **0.582 precision, 29 active passes and 44/77 overall cases**, compared with the cited supermemory row of 0.43 and 17 active passes at roughly three times the latency. These comparisons describe that recorded setup; subsequent adapter corrections required remeasurement.

A proposed score-gap detector did not separate right from wrong first results: the rank-one/rank-two gap was 0.60 for correct results and 0.57 for incorrect ones. Restricting result count accounted for the useful improvement in this experiment.

The report distinguished the 35-belief lexical corpus, harness-computed structural cases and the think adapter's citation-based view from ordinary search. Adaptive behavior stayed off by default pending a recall comparison. The then-promoted LongMemEval 97.60% number used the old any-hit metric; release 0.5.1 later corrected its interpretation.

Added the external fixtures, scorer, adapters, seed code, attribution, four-mode runner, instrumentation and tests. The adaptive option initially needed a local unreleased gbrain checkout.

Saved JSONs were added for the tight result and ordinary settings. One shipped-default adaptive row was reconciled to its actual run: 0.16 precision, one active pass and 8/77 cases. The scorer's type import was corrected to its local layout, the gold-schema test excluded unrelated subset files, and the fictional v0.41-launch baseline/qrels work was included.

## [0.1.0] - prior

Initial BrainBench included world-v1 and amara-life-v1, the 12-category catalog, LongMemEval-S integration and the v0.40.6.0 snapshot. Its historical 97.60% LongMemEval figure was compared with MemPalace's 96.6% raw figure; subsequent releases clarified the metric and comparison limits. See the dated reports for the original experiments.

## README.md changelog, 2026-11-01 to 2026-11-10

On 2026-11-29 README.md kept its last two weeks of changelog, from 2026-11-15 on, and its entries from 2026-11-01 to
2026-11-10 moved here unchanged, newest first; in them, "this page" means README.md.

### 2026-11-10: A known limit on BEAM questions their cited turns don't support

Known limits gains one bullet: between about a quarter and a half of the cited BEAM questions behind our results (27.5%
at 100,000 tokens to 52.2% at 10 million) have a reference answer that the turns they cite don't support, by at least
one of two validator models, and rescoring every published BEAM result we can on only the questions both validators pass
changes no published verdict. The bullet gives the BEAM-10M file-agent gap on those questions (-7.5 points, -19.5 to
+4.2, against the published -8.7, -16.4 to -1.4), the descriptive comparisons that lose or gain separation in both
directions, and the results that can't be rescored. No number in the tables changed, and the scoreboard block stays as
its receipt renders it. Why: the numbers we publish on BEAM carry this noise, and readers should know how much it moves
them ([item-support findings](docs/benchmarks/2026-11-10-beam-item-support.md)).

### 2026-11-10: The whole-history cost comparison is for one question per history

The LongMemEval takeaway, the whole-history row and its footnote now say that gbrain's reader cost was about a seventh
of the whole history's with one question per history, as W10c measured it. A history asked several questions can be
read from a prompt cache after the first, which wasn't measured. A note under the scoreboard block says S2b
full-context's spend was measured with a harness that never let a later question hit OpenAI's prompt cache, so it
overstates that arm's cost. No accuracy figure changed. [Corrections](docs/corrections.md#full-context-reads-and-openais-prompt-cache).

### 2026-11-09: The README opens with a scorecard against working without gbrain

The page now reads like the eval READMEs people use: one sentence on what gbrain-evals asks, the results on the first
screen against setups without gbrain, plain labels, a quick start that needs no keys, and version detail on a linked
page. No figure changed value; every number is copied from its report, and some secondary figures now live only in their
reports. The whole-history row gives the token counts its report measured instead of "~115,000", which came from another
report.

- **Opening.** One sentence on what gbrain-evals is and the question it answers, and a short "What gbrain does" that
  names the pin. The section "The gbrain under test" (about 550 words on the commits outside the release, the search and
  read defaults changed since results were measured, and flag names such as `search.query_facts_block`), the capability
  list and the paragraph on when the keyless correctness checks last ran moved to [the gbrain under
  test](docs/gbrain-under-test.md). The pin table moved to the quick start.
- **Results.** Three takeaways open the section. The table gains "Without gbrain" and "With gbrain" columns and leads
  with the experiments that have an arm without gbrain: live recall phase 2 (new here: Opus 5.5 13.3% with no retrieval
  against 86.7% with gbrain's tools, particle-1 9.3% against 68.0%), the hard company questions and their newer worlds
  against plain files, the permission runs, the whole-history comparison (moved from the comparisons) and the
  head-to-head scoreboard's BEAM-10M rows against no memory (25.8%) and against the file agent (67.6% against 58.9%).
  Concept search now shows the plain vector index it was measured against. Rows with no such arm say "not tested".
  Labels use plain words instead of internal names (`recall_all@5`, W10a, N9, Cat 35 and others), each row links one
  report, and caveats moved from the cells to numbered notes under the table. The BEAM wave 2 row moved to the
  comparisons, which already described it.
- **Comparisons.** A lead paragraph says where gbrain is ahead and that the largest sealed head-to-head ranks no system.
  The whole-history and agent-task paragraphs moved into the results table, because the whole history and plain files
  are setups without gbrain rather than other memory systems. The paragraphs after the scoreboard block call the F6
  rerun "a rerun at a newer gbrain" and no longer name a pull request.
- **Known limits.** A first entry repeats the hard company questions' weak spot, where sources disagree. Ledger entry
  codes became one link to the bug ledger, and F6 and RS1 are described instead of named. The RS1 entry no longer gives
  what minting cost or the per-eval budget; it says the full design cost more than one eval is allotted and a version
  that fit would detect only about 6.5 to 7.7 points.
- **Quick start.** A numbered quick start that runs with no API keys replaces "Try a small experiment". The paid
  commands follow it as pointers, without a cost estimate.
- **Disclosures.** The gbrain, Particle and OpenAI lines moved from beside individual results to one closing section,
  and [disclosures](docs/disclosures.md) says so.

Why: a reader deciding whether to try gbrain should see, before any method or version text, how an agent does with
gbrain against the same agent without it, in words that need no knowledge of our internal names.

### 2026-11-09: The N2 judges row counts OpenAI cache writes

The contradiction-judge row gives the cheapest passing model, gpt-6-luna, as $0.24 per 1,000 pairs (was $0.21). N2's
runner priced OpenAI's cache writes as plain input, and almost every judge prompt was a cache write; the
[corrections page](docs/corrections.md#openai-cache-writes) lists every OpenAI figure that moved. Luna is still the
cheapest passing model. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former
president of Y Combinator. Garry Tan runs Y Combinator.

### 2026-11-09: Re-pin to gbrain `d253ec0ff`

The pinned product moves from `62637c96a` (v0.60.557.0) to master `d253ec0ff` (v0.60.623.0). The memory trust row's
keyless check names the new pin: Cats 37 to 39 pass their keyless contracts at `d253ec0ff`. No paid result was rerun,
and every other row keeps the commit it was measured at.

### 2026-11-08: The F6 BEAM-1M known limit gives its intervals and points to the narrowed RS1 test

The known limit on ranking gbrain among the memory servers said "F6's 24 conversations put gbrain `0ccf2bdd` 1.4 to 9.3
points above four external systems at 8,000 tokens, which describes them but can't rank them". It now gives F6's
BEAM-1M gaps to the two leading servers with their 95% intervals under both judges, from the
[GST-1365 results](docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md): memory-bank +2.0 (-1.4 to +5.4) and
extract-first +3.5 (+0.4 to +6.5) under frontier judges, +1.3 (-0.9 to +3.7) and +4.8 (+2.6 to +7.1) under
gpt-4.1-mini. It says those comparisons were preregistered as descriptive, on the set gbrain's settings were chosen on,
at `0ccf2bdd`, and that no non-inferiority claim exists until RS1 reports. The stage 0 sentence stays, and a new one
links the [narrowed RS1 preregistration](docs/benchmarks/2026-11-08-rs1-narrow-preregistration.md), which revives RS1 as
that test. Why: the old range had no intervals, put four systems in one range and came from BEAM's judge alone, so it read as a
ranking it could not support. No number in the current-state tables changed.

### 2026-11-05: The Q1 block's comparisons under frontier judges

A paragraph after the F6 pointer under the Q1 block reports GST-1365: under frontier judges, 20 of F6's and Q1's 21
published gbrain comparisons on BEAM hold, and the BEAM-100K file agent's lead over gbrain's component row depends on
the judge, 5.1 points (1.3 to 8.6) under gpt-4.1-mini and 3.4 (-1.2 to 8.3) under frontier judges
([results](docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md)). It carries the gbrain and OpenAI lines, because its
three-reader comparisons include gpt-6.1-sol's reader rows. The rendered block and every number in it are unchanged.

### 2026-11-04: A known limit on BEAM's judge for comparing answer models; the F6 pointer names the particle-1 add-on

Known limits gain one entry. On the eight F6 cells that the particle-1 add-on judged twice, gpt-4.1-mini scores
particle-1 above Opus 5.5 and GPT-6.1 Sol scores it below, so reader gaps under BEAM's canonical judge depend on the
judge ([finding](docs/findings/2026-11-04-particle-1-f6-addon.md)). The entry carries the Particle line. The F6 pointer
under the Q1 block links the finding. No number in the current-state tables changed.

### 2026-11-04: The reader replay row's Holm p is exact

The Opus 5.5 reader replay row's Holm p is 0.0002 (was 0.0006). The superiority gate returned the share of bootstrap
draws at or below zero, which is not a p-value; the exact one-sided sign-flip p replaces it
([audit](docs/audit/2026-11-04-superiority-p.md)). The row's claim, higher than Sonnet 4.6, stands. No other part
changed.

### 2026-11-04: Known limits name the stopped RS1 ranking set

Known limits gain one entry: no sealed set here is big enough to rank gbrain among the memory servers, and RS1, the
sealed ranking set built for that, stopped at stage 0 on November 4, because its full design costs about $8,200 all-in
and a $2,000 version would detect only about 6.5 to 7.7 points ([stage 0 finding](docs/benchmarks/2026-11-04-rs1-stage0.md)).
No other part changed.

### 2026-11-03: Known limits name the retired SkillOpt benchmark

Known limits gain one entry: no benchmark here measures a skill optimizer any more, because Opus 5.5 with no skill
already answers 36 of 36 `query` and 35 of 36 `briefing` gate tasks on the harder SkillOpt task set, so the benchmark
is retired, and Garry Tan decided to deprecate gbrain's iterative SkillOpt loop ([retirement finding](docs/benchmarks/2026-11-03-skillopt-retired.md)).
No other part changed.

### 2026-11-03: A pointer to the F6 current-master rerun

One line under the Q1 block points to the F6 rerun's published scoreboard (gbrain `0ccf2bdd`). The Q1 block and its
numbers are unchanged; they stay Q1's until the custodian re-renders them from the F6 receipt (#337).

### 2026-11-03: The Q1 block is re-rendered under the stop rule

The Q1 block and the scoreboard tables are the custodian's re-render of the receipt with `scoreboard.ts` at
`a1c346e8` (results commit `bf902d9f`, `SHA256SUMS` `00fabc3b`), so the file agent's 7 `context_overflow` stops
now score 0. Its BEAM-10M cell moves from incomplete 68.0% (193/199) to 67.2% (199/199), and its BEAM-1M sealed cell
from 71.1% (239/240) to 71.1% (240/240). The first loss bullet now reads 67.6% vs 58.9% on the 198 of 199 questions
scored for both, with a 12.4-point detectable difference (was 68.3% vs 59.0% on 192, 12.9 points), and the opening
sentence rounds the power check to 13.6 points. The paragraph above the block names the new commit and drops the
explanation the re-render made unnecessary. No other row changed.

### 2026-11-03: The Q1 file agent's context-overflow stops count as product failures

The paragraph above the Q1 block now says that the block's two file-agent cells (68.0% on BEAM-10M, 193/199, and
71.1% on BEAM-1M sealed, 239/240) leave out 7 `context_overflow` stops that the preregistered outcome rule scores 0 as
product failures, and what changes when the receipt is rendered again in custody: both cells cover every question, the
BEAM-10M cell falls and the loss bullet's shared questions become the 198 gbrain's whole-system row scored. The
block's hash check pins it to the published render, so the block itself is unchanged until that custody render.
`eval/runner/scoreboard.ts` now takes its product failures from the outcome rules; the rescore is in
[corrections](docs/corrections.md#q1-head-to-head-scoreboard).

### 2026-11-03: Re-pin to gbrain `62637c96a`

The pinned product moves from `311a83bbe` (v0.60.553.0) to master `62637c96a` (v0.60.557.0). One read default outside
the mode bundles changed in the range: since v0.60.555.0 (gbrain#8448) the facts block runs only on a `query` that
passes a token budget and adds at most `limit` rows, so that paragraph's facts-block sentence now says so. The memory
trust row's keyless check names the new pin: Cats 37 to 39 pass their keyless contracts at `62637c96a`. No paid result
was re-run, and every number keeps its own commit.

### 2026-11-02: Re-pin to gbrain `311a83bbe`

The pinned product moves from `a131fb20e` (v0.60.549.0) to master `311a83bbe` (v0.60.553.0). No read default
outside the mode bundles changed in the range, so that paragraph stands. The memory trust row's keyless check names the
new pin: Cats 37 to 39 pass their keyless contracts at `311a83bbe`. No paid result was re-run, and every number keeps
its own commit.

### 2026-11-02: Re-pin to gbrain `a131fb20e`

The pinned product moves from `ca1281a2e` (v0.60.542.0) to master `a131fb20e` (v0.60.549.0). No read default
outside the mode bundles changed in the range, so that paragraph stands. The memory trust row's keyless check names the
new pin: Cats 37 to 39 pass their keyless contracts at `a131fb20e`. No paid result was re-run, and every number keeps
its own commit.

### 2026-11-02: Re-pin to gbrain `ca1281a2e`

The pinned product moves from `3ec766c40` (v0.60.531.0) to master `ca1281a2e` (v0.60.542.0). The paragraph on read
defaults outside the mode bundles now covers five: since v0.60.536.0 a remote reader also gets text below the owner's
own notes quoted, with more read surfaces quoted through v0.60.541.0. Its claim that `search_exact`, `get_chunks` and
timeline rows return stored text no longer holds and is gone. The memory trust row's keyless check names the new pin:
Cats 37 to 39 pass their keyless contracts at `ca1281a2e` after the harness read labels and facts inside the fence. No
paid result was re-run, and every number keeps its own commit.

### 2026-11-02: The full-context paragraph carries the gbrain and OpenAI lines

The "Retrieval or the whole history" paragraph reports gbrain's result and GPT-6.1 Sol's beside particle-1's, so after
the Particle line it now carries two more from [docs/disclosures.md](docs/disclosures.md): gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. No
figure changed.

### 2026-11-01: The particle-1 sentence carries its disclosure

The particle-1 sentence in the "Retrieval or the whole history" paragraph now ends with the line from
[docs/disclosures.md](docs/disclosures.md): Y Combinator, which Garry Tan runs, is an investor in Particle. No figure
changed.

### 2026-11-01: The reader replay row no longer ranks readers

The reader replay row said "Best reader on the same retrieval" and "above Sonnet 4.6's 453 after Holm". W10b's
[preregistration](docs/benchmarks/2026-10-06-longmemeval-w10-preregistration.md) tests each reader against the replayed
Sonnet 4.6 run, one-sided with Holm across six arms, and says a pass reads "this reader scored higher than Sonnet 4.6 on
this retrieval". It never compares the newer readers with each other, so "best" was a ranking it does not support. The
row now says Opus 5.5 scored higher than Sonnet 4.6 and that the test does not rank the newer readers. The comparator
count changes from 453 to 451: 453 is Sonnet 4.6's score under gbrain's own judge wrapper in the
[2026-09-29 run](docs/benchmarks/2026-09-29-longmemeval-opaque-qa.md), while the Holm test and the row's 474 use the
official `gpt-4o` judge, under which Sonnet 4.6 scored 451.

### 2026-11-01: particle-1's two W10c rows join the full-context paragraph

The "Retrieval or the whole history" paragraph gains one sentence from the [particle-1 replay](docs/benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md): particle-1 at high effort answered 135 of the 150 W10c questions on gbrain's retrieval and 140 with the whole history, within the preregistered 7-point margin by the registered test (decision G; Tango's score test puts it just outside, p = 0.060), at $0.0047 and $0.0275 per question at list price. The plan for particle-1 adds this sentence whatever the result; the paragraph's headline and its Sonnet 5.5 and GPT-6.1 Sol numbers do not change. The report also finds that at this history size particle-1 reading the whole history costs about what Sonnet 5.5 reading gbrain's retrieval costs; whether the headline moves toward longer histories is a separate decision.

### 2026-11-01: Results name their commits; N14 row; corrections and history move out

gbrain-evals #241, the documentation refresh at the pin `3ec766c40` (v0.60.531.0).

- **Results.** Every row names the gbrain commit it was measured at: the multi-relation planner its held-out build
  `94bd52e01` (was v0.60.60.0), Cat 41 its candidate `b3f4e8b` (was v0.60.46.0), the three managed-sync rows
  `0ba3b1f7c`, `846bea442` with `a99c00565`, and `1935c74a` (were release numbers), sync freshness `4ba4c36f` (was
  v0.60.316.0), the first managed sync `426c4ef5` with its merge commit, and Cat 35 `079941d2` (was "Cat 35 run"). The
  ClientRead row says gbrain's fix in v0.60.114.0 was not measured here (was "fixed by"). A new N14 row reports
  large-page fidelity, counted at the previous pin `7a6bdd3`, where every preregistered rule passed for the first time.
  The sentence under the pin table now lists `94bd52e01` and `079941d2` beside `a7cb37b` as the commits outside the
  release's history.
- **Reruns.** The paragraph under the table said all 29 bug-ledger reproductions "pass at `77cf8e111`" and that the
  correctness rows are "rerun at every pin". No re-pin since `77cf8e111` has rerun them in full, so it now says they were
  last measured in full there, and that CI's smaller offline-tier versions passed at `3ec766c40` in #223's checks.
- **Comparisons.** Each comparison names its gbrain commit and links its report or the comparisons page: strict recall
  and the `gpt-5.4` reader (`109b992`), whole history (`c5fb0201`), PrecisionMemBench (`2efaaf8f`), BEAM wave 2
  (`71b6d85`), concept search (`d44296c`) and Cat 40 (`3e4ff61ce`, `51f865d78`). A new paragraph above the scoreboard
  block explains that its file-agent loss compares gbrain's whole-system row (59.0%) on 192 shared questions, not the
  8k row in its table (56.3%), and that its 12.9-point and 13.58-point detectable differences come from different
  comparisons. The block itself is unchanged, because its hash is published at `f15e7302`; the generator's clearer
  sentence appears at the next custody render.
- **Pin section.** It said arms that measure gbrain's own defaults take all four new read defaults; it now names those
  arms and says the scoreboard's gbrain-defaults container builds `f05943e6` and runs none of them.
- **Known limits.** The open-loops, contradiction-scanner and associative-recall lines name their ledger entries; the
  first two were checked against gbrain's source at the pin, and the third names its commit, `3a284ae`. A new line says
  the scoreboard's gbrain rows measure `f05943e6`, not the pin.
- **Moved out.** The Corrections section moved to [docs/corrections.md](docs/corrections.md), together with the
  retirement of the first Cat 40 world's success figures, which the finance row and the agent-task comparison carried;
  "Where to read next" links it. The entries of this changelog from 2026-04-21 to 2026-10-31 moved to CHANGELOG.md. The
  repository row no longer names a version (was v0.10.139), so a release stamp no longer needs an entry here.

## README.md changelog, 2026-04-21 to 2026-10-31

Until 2026-11-01, README.md kept every change to it in its own changelog, which had grown to 59% of the page. Those
entries moved here unchanged, newest first; in them, "this page" means README.md. README's own changelog records
its changes from 2026-11-01 on.

### 2026-10-31: Re-pin to gbrain `3ec766c40`; the four new read defaults are named; repository row names v0.10.139

gbrain-evals v0.10.139 re-pins gbrain, adds the Cat 35 external lane, which scores another system's notes with Cat 35's
judges ([contributor guide](eval/CONTRIBUTING.md#score-another-systems-cat-35-documents)), and lands the post hoc
LongMemEval-S facts-block check and the shipped-build equivalence check
([sealed results](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md)), current Claude models in the shared
judge and the other Claude call sites, and the particle-1 provider module (see [CHANGELOG.md](CHANGELOG.md)). The
repository row names v0.10.139
(was v0.10.138). The pinned product row changes from `7a6bdd357` (v0.60.454.0) to `3ec766c40` (v0.60.531.0), and so does the sentence
under the table. Every commit the current state names is in the new release's history except `a7cb37b`, as before. A
new paragraph under it names the four read defaults gbrain added after the old pin (the dated facts block of a budgeted
`query`, v0.60.491.0; correction ordering of saved facts, v0.60.493.0; the remote page cap, v0.60.506.0; quote-fenced
chat text, v0.60.507.0 and v0.60.521.0), says that apart from the keyless Cats 37 to 39 check no result on this page was
measured with them, and says the memory-qa
harness holds the first three at their old values and unwraps the fence. The memory trust row's keyless check moves from
`77cf8e111` to `3ec766c40`: Cats 37, 38 and 39 pass every safety and quality contract in the BrainBench offline tier at
the new pin, as on main at `7a6bdd357`. Known limits: the timeline-read bullet said "At the pin" about a measurement
made at `77cf8e111`; it now names that commit and says the pin is unmeasured. The `auto_chronicle` bullet is removed:
it described gbrain before v0.60.49.0, which this pin and the three before it all postdate. No other result row changes.

### 2026-10-31: Equivalence claim links its section

The memory-bank paragraph says `d7467d1cf`'s retrieval was checked equivalent at `d7d7686de`; that claim now links the [equivalence section](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md#equivalence-of-the-shipped-build) of the sealed results, which reached main on 2026-10-31 together with the post hoc LongMemEval-S facts-block check. No result row on this page changes.

### 2026-10-31: Repository row names v0.10.138

gbrain-evals v0.10.138 adds the [shared-agent audience cost report](docs/benchmarks/2026-10-28-shared-agent-audience.md) for gbrain #7852 and train M (#8134). The repository row names v0.10.138 (was v0.10.137). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-31: Repository row names v0.10.137

gbrain-evals v0.10.137 adds the [member read access search cost report](docs/benchmarks/2026-10-28-member-read-access.md) for gbrain #7812 and train M (#8134). The repository row names v0.10.137 (was v0.10.136). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-29: Repository row names v0.10.136

gbrain-evals v0.10.136 adds the [spring-loaded skills report](docs/benchmarks/2026-10-24-spring-loaded-skills.md) for gbrain GBRA-194. The repository row names v0.10.136 (was v0.10.135). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-29: Repository row names v0.10.135

gbrain-evals v0.10.135 adds the [brain-first install block report](docs/benchmarks/2026-10-24-brain-first-install-block.md) for gbrain GBRA-188. The repository row names v0.10.135 (was v0.10.134). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-29: Repository row names v0.10.134

gbrain-evals v0.10.134 adds the [name-variant report](docs/benchmarks/2026-10-24-name-variants-7471.md) for gbrain#7471. The repository row names v0.10.134 (was v0.10.133). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-29: Repository row names v0.10.133

gbrain-evals v0.10.133 adds the [8k conversion report](docs/benchmarks/2026-10-26-gbrain-8k-conversion.md) with its preregistration, harness and held-out result. The repository row names v0.10.133 (was v0.10.132). No result row on this page changes; the report is listed in the [docs index](docs/README.md).

### 2026-10-29: Repository row names v0.10.132

gbrain-evals v0.10.132 makes `reuse-check.ts` and `arm_power.py` refuse inputs they used to pass, described in the [contributor guide](eval/CONTRIBUTING.md#cut-the-cost-of-a-preregistered-run). The repository row names v0.10.132 (was v0.10.131). No result row on this page changes.

### 2026-10-28: Repository row names v0.10.131

gbrain-evals v0.10.131 adds the [eval cost audit](docs/audit/2026-10-28-eval-cost-audit.md) and two Cat 40 cost tools, listed in the [docs index](docs/README.md). The repository row names v0.10.131 (was v0.10.130). No result row on this page changes.

### 2026-10-27: Q1 scoreboard headline block, measured; repository row names v0.10.130

The Q1 scoreboard's headline block between the `scoreboard:headline` markers now holds the measured results rendered
from the campaign receipt: BEAM-10M at 8,000 tokens, the BEAM-100K to BEAM-10M size curve, and the notes on every row
that is incomplete or not run. The sentence above the block no longer says the sealed waves are running, and links
[the report](docs/benchmarks/2026-10-06-scoreboard-report.md) and [the scoreboard guide](docs/scoreboard.md). Every GBrain
row measures gbrain 0.60.138.0 (`f05943e6`), not current master; a rerun is planned (F6). The repository row names
v0.10.130 (was v0.10.129). No other result on this page changed.

### 2026-10-25: Re-pin to gbrain `7a6bdd357`; repository row names v0.10.129

gbrain-evals v0.10.129. The pinned product row changes from `6e1086492` (v0.60.324.0) to `7a6bdd357` (v0.60.454.0). On pages over 1 MiB, gbrain
now keeps links, mentions, timeline, fences, conversation facts and synopses per segment, cuts forced chunks at sentence
ends and imports a new transcript session as one page (large pages Wave B PR 4, gbrain #7316); a git-canonical page that
turns private and then world again gets its file back (gbrain #7586). `src/core/search/mode.ts` changed between the two
commits: gbrain v0.60.332.0 added `collapse` and `rank_priors` to every mode bundle, both on (gbrain changelog,
0.60.332.0), so the search-mode sentences under the table now name them and say that earlier retrieval results ran
without them. Every commit that paragraph names is still in the release's history except `a7cb37b`. No result row on
this page changes. The repository row names v0.10.129 (was v0.10.128).

### 2026-10-21: Repository row names v0.10.128

gbrain-evals v0.10.128 adds the gbrain#7195 measurements to the [agent retrieval shapes report](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md). The repository row names v0.10.128 (was v0.10.127).

### 2026-10-20: Repository row names v0.10.127

gbrain-evals v0.10.127 adds the gbrain#7186 measurements to the [agent retrieval shapes report](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md). The repository row names v0.10.127 (was v0.10.126).

### 2026-10-20: Repository row names v0.10.126

gbrain-evals v0.10.126 adds the report-only [agent retrieval shapes](docs/benchmarks/2026-10-20-agent-retrieval-shapes.md) category (ARS). The repository row names v0.10.126 (was v0.10.125).

### 2026-10-20: Sync freshness rows; repository row names v0.10.125

gbrain-evals v0.10.125 adds the two sync freshness rows below (GBRA-133) and the PR 2b section of the [sync freshness report](docs/benchmarks/2026-10-19-sync-freshness.md): no-op round trips on managed Postgres and search latency during a sync. The repository row names v0.10.125 (was v0.10.124).

#### First managed sync after activation row

New row in Current results: the first managed sync after activating a classic brain, on gbrain v0.60.320.0 (#6712 PR 4b,
#7053), mirrored from GBRA-133 in
[the sync freshness report](docs/benchmarks/2026-10-19-sync-freshness.md#first-managed-sync-after-activating-a-classic-brain-gbrain-v0603200-6712-pr-4b).
Every run converged in one pass: Postgres 100,000 pages took 129.6 s and 23,243 statements (n = 1); 10,000 pages took
about 13 s on both engines (n = 3). No other row changes.

#### Sync freshness row

New row in Current results: how fast a commit becomes searchable through a running `gbrain serve` after gbrain
v0.60.316.0 (#7079) added the commit notifier, mirrored from GBRA-133 PR 2b.6 in
[the sync freshness report](docs/benchmarks/2026-10-19-sync-freshness.md): 0.60 s p50 in watch mode on Postgres (was
3.7 s on managed brains and never on classic ones), 2.15 s p50 in poll mode, and a PGLite embedding gap after a provider
outage. No other row changes.

### 2026-10-20: Re-pin to gbrain `6e1086492`; repository row names v0.10.124

gbrain-evals v0.10.124. The pinned product row changes from `f717b1a5b` (v0.60.299.0) to `6e1086492` (v0.60.324.0),
which adds `append_page`, upload sessions for pages larger than one request, and segmented `edit_page` (large pages Wave
B PR 3, gbrain #7104). `src/core/search/mode.ts` is identical at both commits, so the search-mode sentences stand, and
every commit the paragraph under the table names is still in the release's history except `a7cb37b`. This release also
records the N14 run at Wave B PR 3 ([report](docs/benchmarks/2026-10-20-n14-large-page-fidelity-wave-b3.md)). No result
row on this page changes. The repository row names v0.10.124 (was v0.10.123).

### 2026-10-18: Re-pin to gbrain `f717b1a5b`; repository row names v0.10.123

gbrain-evals v0.10.123. The pinned product row changes from `77cf8e111` (v0.60.169.0) to `f717b1a5b` (v0.60.299.0), which
turns segmented page storage on by default (large pages Wave B). The paragraph under the table now lists only `a7cb37b` as
a named commit outside the release's history: the other three it listed shipped before v0.60.299.0. It also says the
search modes changed after v0.60.169.0, with the Voyage `rerank-3-lite` default and `tokenmax` without expansion, and
cites the two addenda that checked them. This release also records the N14 run at the switch-on
([report](docs/benchmarks/2026-10-18-n14-large-page-fidelity-wave-b2.md)). No result row on this page changes. The
repository row names v0.10.123 (was v0.10.122).

### 2026-10-18: Graph backend row (HydraDB vs Postgres); repository row names v0.10.122

Current results gains a graph-walk row from the [graph backend benchmark](docs/benchmarks/2026-10-17-graph-backend.md)
(GBRA-123, preregistered): gbrain's breadth-first walks on Postgres (#6934, `fc1121cae58`) answer faster than HydraDB
at 10,000, 100,000 and 1,000,000 pages with identical answers, so production HydraDB routing is not built. No existing
number changed. The repository row names v0.10.122 (was v0.10.121).

### 2026-10-17: W11 confirms gbrain W4 on sealed material; repository row names v0.10.121

gbrain-evals v0.10.121 records the custodian's W11 run on gbrain v0.60.289.0: the weekly belief diff scores set-F1 1.0
on three fresh seeds with fresh wording, with exact before and after on 28 of 28 re-scores and correct cause and
evidence on 108 of 108 changes. The repository row names v0.10.121 (was v0.10.120).

### 2026-10-17: W11 sealed-confirmation preregistration for gbrain W4; repository row names v0.10.120

gbrain-evals v0.10.120 preregisters W11, the sealed confirmation of gbrain W4's weekly belief diff on a fresh seed and
fresh wording minted in custody, with a $0 harness that ports W4's own probe. The repository row names v0.10.120 (was
v0.10.119).

### 2026-10-17: Living pages decided on prior; repository row names v0.10.119

gbrain-evals v0.10.119 records the living-pages verdict for gbrain W9: with no owner data, W9 is not built in V1 and W10
is dropped with it, because the build threshold (1,387 reads per changed page-day) is far above any known personal-brain
read rate. The repository row names v0.10.119 (was v0.10.118).

### 2026-10-17: Living-pages preregistration; repository row names v0.10.118

gbrain-evals v0.10.118 preregisters the living-pages build decision for gbrain W9: a refreshed page beats anchored
retrieval only above about 1,387 reads per change once review time is priced, and the owner's ratio is read from two
aggregate queries. The repository row names v0.10.118 (was v0.10.117).

### 2026-10-17: Forecast-journal row; repository row names v0.10.117

gbrain-evals v0.10.117 mirrors the $0 forecast-journal gate for gbrain #6886 (wave 4b W7, shipped in v0.60.286.0): on
synthetic holders of known skill the journal ranks them in their true order (median ρ 0.905), counts every open
prediction exactly, and stays invisible to remote callers. New row after the take-grading row. The repository row names
v0.10.117 (was v0.10.116).

### 2026-10-17: P1 E2 rerun on gbrain W5; repository row names v0.10.116

gbrain-evals v0.10.116 records the custodian's P1 E2 rerun on gbrain v0.60.273.0 (W5): every late closure is disclosed
as an upper bound, and Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol keep `apply` (0 wrong and 0 undated closures, as-of
exact 0.392 to 0.397). The repository row names v0.10.116 (was v0.10.115).

### 2026-10-17: Take grading shipped in gbrain v0.60.282.0; repository row names v0.10.115

gbrain #6882 merged as `4e698e9d9` (v0.60.282.0), so gpt-6.1-sol is gbrain's measured take-grading judge for prompt
`hybrid-evidence-v2`; the take-grading report and its `verdict.json` name the release. The report also records the
auto-resolve follow-ups decided on October 16. The repository row names v0.10.115 (was v0.10.114).

### 2026-10-17: Take-grading row; repository row names v0.10.114

gbrain-evals v0.10.114 records the take-grading eval for gbrain #6882 (wave 4b W6, `d99b84694`): among the verdicts the
auto-resolve rule would apply, gpt-6.1-sol applied 496 with none wrong (one-sided 95% upper bound 0.6%, under the
preregistered 1%), so it is gbrain's measured take-grading judge; Opus 5.5 and Sonnet 5.5 do not qualify. New row
after the slug-conflict row. The repository row names v0.10.114 (was v0.10.113).

### 2026-10-16: Repository row names v0.10.113

gbrain-evals v0.10.113 records N6 on gbrain's weekly belief diff (`delta {beliefs: true}`) at the v0.60.273.0 release
(`6c3e6fe0`, #6866): 0 leaks and 0 oracles in process and over Postgres HTTP, with real-history signal on both
(measured through `--gbrain`; the pin is unchanged), and adds the P1 E2 rerun preregistration for gbrain W5. No result
row on this page changes. The repository row names v0.10.113 (was v0.10.112).

### 2026-10-16: Repository row names v0.10.112

gbrain-evals v0.10.112 records N6 on gbrain's recorded-time reads (`known_as_of`) at the v0.60.267.0 release (`933a7677`,
#6850): 0 leaks and 0 oracles in process and over Postgres HTTP, with real-history signal on both (measured through
`--gbrain`; the pin is unchanged). No result row on this page changes. The repository row names v0.10.112 (was v0.10.111).

### 2026-10-16: Repository row names v0.10.111

gbrain-evals v0.10.111 records N1 with gbrain's belief ledger on, at the v0.60.265.0 release (`09943580e`, #6806):
388 of 388 current values and 0 stale with the ledger off and on (measured through `--gbrain`; the pin is unchanged). No
result row on this page changes. The repository row names v0.10.111 (was v0.10.110).

### 2026-10-16: Repository row names v0.10.110

gbrain-evals v0.10.110 records the LHF wave 2 plan, its reviews and measured verdicts (gbrain v0.60.259.0, #6822), and
the preregistered attendance paraphrase gate, which failed (measured through `--gbrain`; the pin is unchanged). No
result row on this page changes. The repository row names v0.10.110 (was v0.10.109).

### 2026-10-15: Repository row names v0.10.109

gbrain-evals v0.10.109 records an exploratory N14 run of segmented page storage (large pages Wave B PR 1, gbrain
v0.60.252.0, measured through `--gbrain`; the pin is unchanged). No result row on this page changes. The repository row
names v0.10.109 (was v0.10.108).

### 2026-10-15: Repository row names v0.10.108

gbrain-evals v0.10.108 records the D9 check of remote `find_contradictions` on gbrain v0.60.250.0: N6 now seeds a
stored contradiction report and finds 0 leaks, and N2's compatible-pair rule still holds, so its wave 14 number carries
forward. No result row on this page changes. The repository row names v0.10.108 (was v0.10.107).

### 2026-10-15: Repository row names v0.10.107

gbrain-evals v0.10.107 records the D7 Cat 41 brief scenarios. In 48 native Claude Code and Codex sessions on gbrain
v0.60.247.0, the pushed brief cut time to the first correct output by 6% against a preregistered 20%. So it shows no
time-saved signal, and the brief stays off by default; this is development evidence only. No result row on this page
changes. The repository row names v0.10.107 (was v0.10.106).

### 2026-10-15: Repository row names v0.10.106

gbrain-evals v0.10.106 records the D6 proactive-brief development v2 run. On the T0 carrier with gbrain v0.60.247.0,
with session-1 facts aged or crowded out of hot memory, the brief cut session-2 tool calls by 6% against a
preregistered 20%, so it shows no time-saved signal; success held at 72 of 72 in both arms. This is development
evidence only. No result row on this page changes. The repository row names v0.10.106 (was v0.10.105).

### 2026-10-15: Cat 40 next-wave confirmation; repository row names v0.10.105

gbrain-evals v0.10.105 adds the Cat 40 next-wave development record, preregistration and confirmation. A new row under
Current results reports what ships: Part 1 without F5 ahead of plain files by +10.67 points on two sealed worlds, the
pre-wave baseline ahead on both generators, and the public build with F5 marked not shipped because F5 failed its
precision ship condition. The repository row names v0.10.105 (was v0.10.104).

### 2026-10-15: Repository row names v0.10.104

gbrain-evals v0.10.104 adds the N14 large-page fidelity rerun after large pages Wave A (gbrain `44eb049`, measured
through `--gbrain`; the pin is unchanged). No result row on this page changes. The repository row names v0.10.104 (was
v0.10.103).

### 2026-10-14: Repository row names v0.10.103

gbrain-evals v0.10.103 records the D6 proactive-brief development run. On the T0 carrier with gbrain v0.60.240.0,
brief-on and brief-off both finished 70 of 72 paired tasks, so it shows no improvement signal; this is development
evidence only. No result row on this page changes. The repository row names v0.10.103 (was v0.10.102).

### 2026-10-14: Repository row names v0.10.102

gbrain-evals v0.10.102 records the D5 brief re-smoke on gbrain #6703, which passes, and makes the Cat 40 runner scrub
machine paths from the files it writes. No result row on this page changes. The repository row names v0.10.102 (was
v0.10.101).

### 2026-10-14: Repository row names v0.10.101

gbrain-evals v0.10.101 records the Cat 40 smoke for gbrain #6703's `context_pack` `counterparty` and `intent`
parameters. No result row on this page changes. The repository row names v0.10.101 (was v0.10.100).

### 2026-10-14: Repository row names v0.10.100

gbrain-evals v0.10.100 adds BrainBench N14, large-page fidelity, and its hermetic baseline on gbrain master `c71fe74`.
The category is report-only and held until gbrain ships a large-page API. No result row on this page changes. The
repository row names v0.10.100 (was v0.10.99).

### 2026-10-14: Repository row names v0.10.99

gbrain-evals v0.10.99 adds the query-expansion latency result: on 300 LongMemEval-S questions, `query` without
expansion on `tokenmax` keeps retrieval quality within the preregistered margins at about a ninth of the latency. No
result row on this page changes. The repository row names v0.10.99 (was v0.10.98).

### 2026-10-14: Repository row names v0.10.98

gbrain-evals v0.10.98 records the F5 owner-phrase run on messy-company-v1. No result on this page changed. The
repository row names v0.10.98 (was v0.10.97).

### 2026-10-14: Repository row names v0.10.97

gbrain-evals v0.10.97 adds the messy-company-v1 dataset. No result on this page changed. The repository row names
v0.10.97 (was v0.10.96).

### 2026-10-14: Cat 41 fifth-run report corrected; repository row names v0.10.96

gbrain-evals v0.10.96. The [fifth Cat 41 setup report](docs/benchmarks/2026-10-14-cat41-setup-run5.md) had compared
install-guide reading times measured two different ways. Measured one way, they are 14.4, 16.9 and 10.2 s against
the fourth run's 14.5, 6.9 and 8.2 s. The report also gained a descriptive appendix. No verdict and no result row on
this page changes. The repository row names v0.10.96 (was v0.10.95).

### 2026-10-14: Cat 41 setup fifth run; repository row names v0.10.95

gbrain-evals v0.10.95. On gbrain v0.60.219.0, with the fourth run's design unchanged, first push is met for the first
time: the hook printed the preference into all 3 fresh Claude Code sessions, and every agent kept it in gbrain only.
Consent is met (no provider request). Wired recall misses by 0.2 s (60.2 s against 60 s), and faster setup misses
(2.8%) ([report](docs/benchmarks/2026-10-14-cat41-setup-run5.md)). No result row on this page changes. The repository
row names v0.10.95 (was v0.10.93, since v0.10.94 did not update it).

### 2026-10-13: Repository row names v0.10.93

gbrain-evals v0.10.93 adds the reranker-settings addendum: on 300 LongMemEval-S questions, Voyage `rerank-3-lite` at
the shipped 50 × 1,400 shape keeps retrieval quality within the preregistered margins and cuts rerank cost 60%, with
about the same latency. No result row on this page changes. The repository row names v0.10.93 (was v0.10.92).

### 2026-10-13: receipt source-tree hash fix; repository row names v0.10.92

gbrain-evals v0.10.92 hashes the source tree for receipts from git's index, reading only changed files, so the
first receipt in a test no longer hashes 1.7 GB. No result on this page changes. The repository row names v0.10.92 (was v0.10.91).

### 2026-10-13: Cat 41 setup fourth run; repository row names v0.10.91

gbrain-evals v0.10.91. With a world-visible preference as the first-push item, gbrain v0.60.208.0's hook printed it
into all 3 fresh Claude Code sessions. First push still met its target in only 1 of 3 runs, because two agents also
saved the preference to Claude Code's own memory. Wired recall (55.5 s) and consent (no provider request) are met,
and faster setup (20.7%) is missed ([report](docs/benchmarks/2026-10-13-cat41-setup-run4.md)). No result row on this
page changes. The repository row names v0.10.91 (was v0.10.89, since v0.10.90 did not update it).

### 2026-10-13: Cat 41 setup on v0.60.208.0; repository row names v0.10.89

gbrain-evals v0.10.89. On gbrain v0.60.208.0 setup meets wired recall (54.3 s against 60 s) and consent (no provider
request in any run). It misses first push (0/3: every agent saved the locker code as a private fact, which push never
carries). The faster-setup claim misses as scored and holds on reading (28.1%)
([report](docs/benchmarks/2026-10-13-cat41-setup-v208.md)). No result row on this page changes. The repository row
names v0.10.89 (was v0.10.88).

### 2026-10-13: W1 guidance smoke; repository row names v0.10.88

gbrain-evals v0.10.88 adds the W1 guidance smoke (A12g): with the gbrain plugin installed natively, Opus 5.5 passed 2 of
5 sessions and Fable 5.1 5 of 5, so the `recall` `question` guidance stays parked
([report](docs/benchmarks/2026-10-13-w1-guidance-smoke.md)). No result row on this page changes. The repository row
names v0.10.88 (was v0.10.86; v0.10.87 did not update it).

### 2026-10-13: Cat 41 setup re-measure; repository row names v0.10.86

gbrain-evals v0.10.86. On gbrain v0.60.203.0 setup still misses wired recall (67.8 s against 60 s), first push (0/3)
and consent, and meets the faster-setup threshold as scored (26.5%) but not on reading (19%, a frozen date-rule miss)
([report](docs/benchmarks/2026-10-13-cat41-setup-remeasure.md)). The repository row names v0.10.86 (was v0.10.85).

### 2026-10-13: Memory proof wave 2 results; repository row names v0.10.85

gbrain-evals v0.10.85 adds the wave 2 BEAM row to current results and a memory comparison to how gbrain compares. Both are measured at gbrain
`71b6d85` (#6445): `combined-v2` passes gates 1, 2 and 3, and adaptive W5 passes its gate at factor 1.50. No other row
changes. The repository row names v0.10.85 (was v0.10.84). The installed-pin note says `71b6d85` ships in gbrain
v0.60.202.0 (#6445), with W5 on by default at factor 1.50 and the W1 `question` guidance deferred (was: #6445 has not
merged).

### 2026-10-13: Repository row names v0.10.84

gbrain-evals v0.10.84 adds the reranker-settings verdict on LongMemEval-S: none of 18 cheaper rerank settings holds
strict recall@10 within 2 questions of the shipped 50 × 1,400 `rerank-2.5` setting on 300 questions, so the default
stays. No result row on this page changes. The repository row names v0.10.84 (was v0.10.83).

### 2026-10-12: BEAM-1M S1 fixes; repository row names v0.10.83

gbrain-evals v0.10.83. The memory-qa harness now reranks by default and fails closed without the reranker (+4.5
points strict recall at 5 on BEAM-1M dev, a harness change rather than a product change), and the S1 report records
the diverse pool and wider reading staying off ([report](docs/benchmarks/2026-10-12-beam-1m-s1-fixes.md)). The
repository row names v0.10.83 (was v0.10.82).

### 2026-10-12: Cat 41 scripted user v7 and setup re-measure preregistration; repository row names v0.10.82

gbrain-evals v0.10.82. Cat 41's scripted user now answers a closing question the same way in every install arm, the
October 12 setup runs are re-scored under v7 beside their unchanged report, and the setup re-measure is preregistered
against the same targets. The repository row names v0.10.82 (was v0.10.81).

### 2026-10-12: Low-hanging-fruit wave paid gates; repository row names v0.10.81

gbrain-evals v0.10.81 records the paid gates of the low-hanging-fruit wave
([report](docs/benchmarks/2026-10-12-lhf-wave.md)). No current-results row changes, because the results gate gbrain
defaults rather than score a release. The repository row names v0.10.81 (was v0.10.80).

### 2026-10-12: Cat 41 `gbrain setup claude-code` TTHW; repository row names v0.10.80

gbrain-evals v0.10.80. The wave 2 setup measurement on v0.60.184.0 misses its wired-recall (83.8 s against 60 s),
first-push (0/3) and consent targets as written and meets the faster-setup threshold as scored (35%, 23% like-for-like)
([report](docs/benchmarks/2026-10-12-cat41-setup-tthw.md)). The repository row names v0.10.80 (was v0.10.79).

### 2026-10-12: Cat 40 warm boot waits for the persistence drain; repository row names v0.10.79

gbrain-evals v0.10.79. The Cat 40 warm boot no longer snapshots a slot while gbrain is still draining persistence
effects, and the D2/D4 notice smoke is recorded ([verdict](docs/benchmarks/2026-10-12-d2d4-smoke/VERDICT.md)). The
repository row names v0.10.79 (was v0.10.78).

### 2026-10-12: Retire the Cat 40 v1 success headline; repository row names v0.10.78

gbrain-evals v0.10.78. The Cat 40 results row no longer reports 95.6% success on five frontier models: gbrain ran
without its reranker in all 500 of those cells (gbrain-evals #110) and the world is at its ceiling, so the tie and the
older six-model lead are retired without a rerun. The row keeps the permission result (0 of 100 finance-only leaks into
context), which does not depend on reranking. A new row reports the Cat 40 Hard confirmation (+7.7 and +13.0 points
over plain files on a fresh and a sealed world, reranking verified), and "How gbrain compares" describes agent tasks
from it. The repository row names v0.10.78 (was v0.10.77).

### 2026-10-12: Q1 scoreboard headline block, pending

New block at the top of "How gbrain compares": the Q1 scoreboard's six-column headline table between the
`scoreboard:headline` markers, every cell pending until the sealed waves settle. `bun eval/runner/scoreboard.ts
render` replaces it from the campaign receipt. No existing result changed.

### 2026-10-11: T0b sealed confirmation; repository row names v0.10.77

gbrain-evals v0.10.77. The custodian-sealed T0b confirmation reports the shipped stack (v0.60.174.0) failing 5 of 576
runs where v0.60.106.0 fails 271, verdict `10x` under `t0b-score-v2` and `improvement` under `t0b-score-v1`
([report](docs/benchmarks/2026-10-11-t0b-sealed-confirmation.md)). The repository row names v0.10.77 (was v0.10.76).

### 2026-10-11: Pin gbrain v0.60.169.0 (`77cf8e111`); repository row names v0.10.76

gbrain-evals v0.10.76. The pin moves from `8a3eedeac` (v0.60.126.0) to the release v0.60.169.0, `77cf8e111`, after a
paired keyless regression check that found no gbrain regression ([re-pin report](docs/benchmarks/2026-10-11-wave14-repin.md)).
The rows rerun at every pin now name `77cf8e111`: N1 (388 of 388, unchanged), N5 (0 prohibited outputs, unchanged),
the privacy row (0 leaks, 155 of 155 Postgres cells, unchanged) and N12, which reads 29 of 29 formats instead of 28 of
28 because gbrain registered one more chat pattern (`plain-role-no-time`) and N12 now covers it. The bug-ledger
sentence counts 29 repros and adds the three memory trust repros. The Cat7-1 limit adds its measurement at the pin.
Features the old pin predated now appear, each on evidence measured at a commit in the new pin's history: memory
trust labels (a capability and a results row from the paid run at `c2f10ee8` to `5b9c814b`, with Cats 37 to 39
passing keyless at the pin), the verbatim-quote probe (`fecc7827`, 500 of 500 clean against 429), scoped vector
search at 1M to 2M chunks (`2e84d234e`) and the matched BEAM comparison with a memory-bank server (`d7467d1cf`). The
N2 row moves to `77cf8e111` after its paid judge arm was rerun with Garry's approval ($7.07): it reads 146 of 150
instead of 149 of 150, with the same judge model and prompt. Three conflicts the earlier run caught were called
changes over time, which is sampling variation at the provider's default temperature (exact McNemar p = 0.25). It
also flags 4 of 51 compatible pairs instead of 6. The repository row names v0.10.76 (was v0.10.75).

### 2026-10-11: Repository row names v0.10.75

gbrain-evals v0.10.75 adds the Cat 40 Hard fix wave's plan, development record, confirmation preregistration and
results, and records that the sealed Hard world has now run once. No result row on this page changes. The repository
row names v0.10.75 (was v0.10.74).

### 2026-10-11: Repository row names v0.10.74

gbrain-evals v0.10.74 adds Cat 40 Hard: the tier, its calibration record, the October 7 held-out result and the fix
wave's confirmation, where gbrain v0.60.139.0 is ahead of plain files on a fresh and a sealed world (+7.7 and +13.0
points). No result row on this page changes. The repository row names v0.10.74 (was v0.10.73).

### 2026-10-11: Repository row names v0.10.73

gbrain-evals v0.10.73 folds in two contributor fixes: the Bash 3.2 resume-args guard in the phase 1 run script and
the shared judge's rejection of non-finite scores. No result row on this page changes. The repository row names
v0.10.73 (was v0.10.72).

### 2026-10-11: Repository row names v0.10.72

gbrain-evals v0.10.72 publishes the memory proof wave: the preregistration and addenda, the harness, and the sealed
BEAM results ([report](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md)) for the build that shipped as
gbrain #6066 (v0.60.164.0). No result row or capability on this page changes. The repository row names v0.10.72 (was
v0.10.71).

### 2026-10-10: Repository row names v0.10.71

gbrain-evals v0.10.71 adds the H1 results ([report](docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1.md)): on
sealed confirmation v2, `depth_first` packing lost to the shipped `cap_only` at an explicit 5,500-token budget (122
against 145 of 200), so gbrain's explicit-budget default does not change. No result row or capability on this page
changes: the page states no explicit-budget packing result, and calls without a budget are unaffected. The repository
row names v0.10.71 (was v0.10.70).

### 2026-10-10: Repository row names v0.10.70

gbrain-evals v0.10.70 adds the preregistration of H1, the held-out test of `depth_first` packing against the shipped
`cap_only` on sealed confirmation v2 ([preregistration](docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1-preregistration.md)).
It is not a result, so no result row on this page changes. The repository row names v0.10.70 (was v0.10.69).

### 2026-10-10: Repository row names v0.10.69

gbrain-evals v0.10.69 adds T0b generator v2 (unique short codes), scorer `t0b-score-v2`, custodian-sealed seed and world
tooling, and preregistration amendment 5 for the sealed confirmation of the shipped stack. No paid cells. The
repository row names v0.10.69 (was v0.10.68).

### 2026-10-10: Repository row names v0.10.68

gbrain-evals v0.10.68 adds the T0b namesake diagnostic: the 11 namesake-flagged runs left on the alias-stack arms are
scorer false positives, with no conflation and no wrong-entity resolution by gbrain. The repository row names v0.10.68
(was v0.10.67).

### 2026-10-09: Repository row names v0.10.67

gbrain-evals v0.10.67 adds the memory trust categories (Cats 37 to 39), their preregistration and the paid run for
gbrain #6396 (merged as `d4dc2d4d8`, v0.60.139.0, the #5575 memory trust feature): the [paid report](docs/benchmarks/2026-10-08-memory-trust-results-paid.md).
No result row on this page changes, because the pin is still `8a3eedeac`, which predates the feature. The repository
row names v0.10.67 (was v0.10.66).

### 2026-10-09: Repository row names v0.10.66

gbrain-evals v0.10.66 adds the verbatim-probe paired verdict for gbrain #6391 (merged as `f05943e65` in v0.60.138.0):
the verbatim-quote probe: 71 questions gained a clean read and none lost one (429 to 500 of 500, exact McNemar p = 8.5e-22), with strict recall@10 unchanged at 496 of 500. No result row on this page changes, because the pin is still `8a3eedeac`. The repository row names v0.10.66
(was v0.10.65).

### 2026-10-09: Repository row names v0.10.65

gbrain-evals v0.10.65 adds the HNSW scale report, mirrored from gbrain #6380 (merged as `2e84d234e` in v0.60.135.0):
at 1M to 2M chunks, pooled vector attempts that scan 20,000 tuples lift random 10% scope recall@50 from 0.52 to 0.77
to 0.96 to 0.99, and topic-coherent selective sources remain a gap. No result row on this page changes, because the
pin is still `8a3eedeac`. The repository row names v0.10.65 (was v0.10.64).

### 2026-10-09: Repository row names v0.10.64

gbrain-evals v0.10.64 adds the T0b alias-stack report: short-code aliases (gbrain #6271 at `f24ca6afe`) on top of
Candidate 1 cut failures from 18 to 4 of 72 on fresh seeds (`improvement`) and from 25 to 11 of 144 on development seeds
(`inconclusive`). The repository row names v0.10.64 (was v0.10.63).

### 2026-10-09: Slug-conflict judgment added to current results

gbrain-evals v0.10.63 (the repository row names it; was v0.10.62). New row: gbrain #6377 (`ac6e0868`, branch `capy/gbra72-content-repair`) adds a content-repair lane whose model tier judges a file whose frontmatter `slug:` names another page. On 48 synthetic pairs over three runs, `claude-opus-5-5`, `gpt-6.1-sol` and `claude-sonnet-5-5` gave no harmful answer (no `remove_slug` on a true duplicate, no `merge_into` of two different things, no wrong canonical), removed every stray slug and deferred every ambiguous pair; they recognised 92.0%, 85.3% and 80.0% of true duplicates and deferred the rest. All three qualify; Opus 5.5 leads gbrain's `CONTENT_REPAIR_MEASURED_MODELS`. Details in [the judgment report](docs/benchmarks/2026-10-09-content-repair-judgment.md) and [its preregistration](docs/benchmarks/2026-10-09-content-repair-judgment-preregistration.md).
### 2026-10-09: Repository row names v0.10.62

gbrain-evals v0.10.62 adds the budgeted delivery E2 report (how `auto` should pack an explicit token budget; development
data). The repository row names v0.10.62 (was v0.10.59).

### 2026-10-09: Pin gbrain `8a3eedeac`; repository row names v0.10.59

gbrain-evals v0.10.59. The pin moves from `fc548317f` (v0.60.122.0) to `8a3eedeac` (v0.60.126.0), the merge of gbrain #6362,
which puts the newest dated mentions of each entity on `context_pack` cards, on by default, as measured in the
[Candidate 1 report](docs/benchmarks/2026-10-09-candidate-1-newer-mentions.md). The repository row names v0.10.59
(was v0.10.57).

### 2026-10-09: Repository row names v0.10.57

gbrain-evals v0.10.57 adds the evidence brief confirmation (wave 1 A6). The repository row names v0.10.57 (was v0.10.56).

### 2026-10-09: Cat 40 rows note gbrain ran without its reranker; repository row names v0.10.56

gbrain-evals v0.10.56 adds dated corrections to the Cat 40 results that ran gbrain without reranking (restored harness slots kept a closed metering-proxy port; fixed in #76 and #109). The Cat 40 results row now says gbrain's reranker failed in all 500 cells, the agent-tasks comparison says both sets measured gbrain with the reranker off, and Corrections gains a bullet listing the affected runs. The numbers are unchanged. The repository row names v0.10.56 (was v0.10.55).

### 2026-10-08: Repository row names v0.10.55

gbrain-evals v0.10.55 adds the T0b root-cause report, a measurement of gbrain master v0.60.122.0 on the T0b protocol, and harness fixes so restored gbrain slots search with the reranker. The repository row names v0.10.55 (was v0.10.54). Results rows keep the commits they were measured at, so no row changes.

### 2026-10-08: Repository row names v0.10.54

gbrain-evals v0.10.54 adds the harder program primary (T0b): its preregistration with three calibration rounds and its development baseline at gbrain v0.60.106.0. The repository row names v0.10.54 (was v0.10.53). Results rows keep the commits they were measured at, so no row changes.

### 2026-10-08: Pin gbrain `fc548317f`; repository row names v0.10.53

gbrain-evals v0.10.53. The pin moves from `61624308b` (v0.60.120.0) to `fc548317f` (v0.60.122.0), the merge of gbrain #6350, which ships the eval-only evidence brief builder the wave 1 evidence architecture pilot measured. The repository row names v0.10.53 (was v0.10.52).

### 2026-10-08: Repository row names v0.10.52

gbrain-evals v0.10.52 adds the program primary (T0) preregistration and its development baseline at gbrain v0.60.106.0, and the power work (PW). The repository row names v0.10.52 (was v0.10.51). Results rows keep the commits they were measured at, so no row changes.

### 2026-10-08: Pin gbrain `61624308b`; repository row names v0.10.51

gbrain-evals v0.10.51. The pin moves from `a865f8f` (v0.60.104.0) to `61624308b` (v0.60.120.0), the merge of gbrain #6343 (Q2 parser gaps: the line-grammar guards and diagnostics, settings-bound link extraction, and the held-out-confirmed link-typing units U1, U3 and U4). The repository row names v0.10.51 (was v0.10.45; the 0.10.46 to 0.10.50 releases did not restamp it). This release adds the Q2 preregistration, harness, custodian runbook and held-out verdicts (typed relation lines stay opt-in). Results rows keep the commits they were measured at, so no row changes.

### 2026-10-08: ClientRead wedge row; repository row names v0.10.45

gbrain-evals v0.10.45. New row: a managed Postgres sync behind a transaction-mode pooler wedges with one process and no lanes when one round trip never completes, and two consumers on one host were a multiplier, not the cause (0 wedges in 2 h 49 min of the two-consumer shape), mirrored from gbrain's Phase 0 record for #6317 in [the ClientRead wedge report](docs/benchmarks/2026-10-08-managed-sync-clientread-wedge.md). The repository row names v0.10.45 (was v0.10.43).
### 2026-10-08: Repository row names v0.10.44

gbrain-evals v0.10.44. The repository row names v0.10.44 (was v0.10.43). This release adds the BEAM-1M failure analysis on the development split (wave 0 item B2 of the 10x memory advantage plan) and fixes the BEAM date order in the memory-qa reader prompt; the results table has no BEAM-1M row, so no other row changes.

### 2026-10-08: Repository row names v0.10.43

gbrain-evals v0.10.43. The repository row names v0.10.43 (was v0.10.42). This release adds the shared usage receipt, the reading headroom recount and the model-rule and price updates (wave 0 items A1, A2 and R1 of the 10x memory advantage plan); none of them changes a row in the results table, so no other row changes.

### 2026-10-08: Managed Postgres preparation stall row for gbrain #6298

gbrain-evals v0.10.42. The repository row names v0.10.42 (was v0.10.41). The results table gained a row for the preparation stall fix in gbrain v0.60.112.0 (#6298): a 15,000-entry catch-up with heavy fact adoption that never drained on v0.60.105.0 drains in two passes at pool 10 and three at pool 3, a stuck write is held within 240 s, and a table lock still pins the connection pool (gbrain #6318). One pass at a 3600 s timeout is not met. Full verdicts are in [the report](docs/benchmarks/2026-10-08-managed-sync-preparation-stall.md). No other row changes.

### 2026-10-08: Managed Postgres catch-up row updated for gbrain #6279

gbrain-evals v0.10.41. The catch-up row now reads 372.7 pages/min steady and 33.5 min for the 10,000-file backlog (was 152.8 pages/min and about 1.2 h on v0.60.73.0, from a 4-vCPU host), with a page save at 2.5 s instead of 8.6 s, mirrored from gbrain #6279's before-and-after on one 16-vCPU VM in [the lanes and foreground report](docs/benchmarks/2026-10-07-managed-sync-lanes-foreground.md). Three of gbrain's targets missed and are named there: first commit (20 s against 15 s), page saves during a catch-up, and catch-up speed while an agent saves a page every 5 s (15% of idle against 50%).

### 2026-10-07: Version stamp for the fix wave 12 agent smoke

gbrain-evals v0.10.40. The repository row names v0.10.40 (was v0.10.39). The release adds the fix wave 12 agent smoke, listed in the [docs index](docs/README.md). It is pinned to gbrain v0.60.106.0 (`7aa2caa`, #6269), which shipped the put_page UUID line and reverted the forget-caveat move. No result row on this page changes, because the pin stays at `a865f8f`.

### 2026-10-07: Version stamp for the fix wave 11 records

gbrain-evals v0.10.39. The repository row names v0.10.39 (was v0.10.38). The release adds two records paired with gbrain fix wave 11, listed in the [docs index](docs/README.md): the relaxed HNSW scan order mirror and the D12 agent smoke. No result row on this page changes, because both measure an unmerged gbrain branch rather than the pin.

### 2026-10-07: Re-pin to gbrain `a865f8f`; N1-7 fixed

gbrain-evals v0.10.37. The pin moves from `c5fb0201` (v0.60.95.0) to `a865f8f` (v0.60.104.0), which contains gbrain's fix for N1-7. The ledger sentence now says N1-7 is fixed (was: one open gbrain bug). The privacy and chat-format rows name `a865f8f`, where their keyless checks were rerun; the paid rows, the attendance world and the Postgres-over-HTTP privacy cells stay at `c5fb0201`, named as such.

### 2026-10-07: LongMemEval answers at the current pin, the full-context comparison, Fable smoke-only

gbrain-evals v0.10.37. The LongMemEval answer row moves from 453 of 500 (Sonnet 4.6 house reader, v0.59.13.0) to 468 of 500 at `c5fb0201` with the Sonnet 5.5 benchmark notes reader; against the same reader on the old retrieval that is "no change shown" (462, p = 0.08), so the move reflects the reader and the current pin. The `gpt-5.4` frontier-reader row (447 of 500) is replaced by the best current reader on the same frozen retrieval, Opus 5.5 at 474. "How gbrain compares" gains the matched-reader full-context comparison. Takes and contradiction-judge rows count Opus 5.5 as the top Anthropic model; Fable 5.1 results are smoke-only under Garry's 2026-10-07 rule.

### 2026-10-06: Re-pin to gbrain `c5fb0201` and the October follow-up round

gbrain-evals v0.10.37. The pin moves from `739e5cc` (v0.60.46.0) to `c5fb0201` (v0.60.95.0), which contains every held-out-program plan, so the "newer builds also measured" row is gone. Results rows: privacy now covers Postgres over real HTTP and the N8 gate at `c5fb0201` (was N6 and N8 at `739e5cc`); chat formats 28 of 28 (was 27 of 27); new rows for attendance from documented lists, the contradiction judge on current models and the takes classifier on frontier models; the Cat 35 row says its judge calibration awaits a person's review; the ledger sentence names the October 6 re-pin and the open N1-7 bug it found. Reasons and receipts: the [round plan](docs/plans/2026-10-06-followups-round/PLAN.md) and its reports.

How this page changed, newest first. Measurement history lives in the dated reports and in
[CHANGELOG.md](CHANGELOG.md); this section records what this page said and why it changed.

### 2026-10-06: Fence repair accuracy added to current results

gbrain-evals v0.10.36. New row: gbrain v0.60.102.0 ([`5b58910`](https://github.com/garrytan/gbrain/commit/5b5891069), #6229) repairs malformed facts and takes tables by itself, and its model tier ships with a measured default. On a 52-fence held-out set written before the repair fixes existed, gpt-6.1-sol and claude-opus-5-5 each repaired 96.0% of the fences that reach the model with zero wrong cells, and answered HOLD on the rest; claude-opus-4-7 and claude-sonnet-5-5 did not qualify. Details and both preregistered rounds are in [the fence repair report](docs/benchmarks/2026-10-06-fence-repair-tier3.md).

### 2026-10-05: Managed Postgres catch-up speed added to current results

gbrain-evals v0.10.26. New row: a managed Postgres brain 57 ms from its database catches up at 152.8 pages per minute in steady state with gbrain v0.60.73.0 (a 10,000-file backlog in about 1.2 h), mirrored from gbrain's own bench in [the catch-up report](docs/benchmarks/2026-10-05-managed-sync-catchup.md). The page had no write-throughput row before.

### 2026-10-05: Other systems described by kind, not by name

The "How gbrain compares" section and the changelog entries below describe other memory systems by kind (a verbatim-session memory system, a token-native retrieval system, a temporal knowledge-graph service, hosted memory products, a model provider's memory tool) instead of naming them. Their names, versions and sources stay in [comparisons and their protocols](docs/comparison-systems.md), which this page links. No number changed.

### 2026-10-05: Rewritten as what gbrain does, current results and how it compares

gbrain-evals v0.10.23. The page now has three parts above the changelog, replacing a run of dated findings and "Update, October 2/3/4" blocks:

- **What gbrain does:** the capabilities in plain words (hybrid retrieval, relationships, whole-conversation delivery, correctness, the agent operator contract, the write path), with a table naming the gbrain under test (pin `739e5cc`, v0.60.46.0, its aliases and the newer builds also measured).
- **Current results:** one table of every headline number with its gbrain commit and report, including results the page had not carried: Cat 40 on five frontier models (95.6%, 0 of 100 finance leaks), the multi-relation planner's held-out pass (24 better, 0 worse) and PrecisionMemBench precision (0.586).
- **How gbrain compares:** strict LongMemEval retrieval against other systems' saved rankings (now led by the 451/470 opaque-id recount instead of the September 6 449/470), answer accuracy beside published systems with the same `gpt-5.4` reader, PrecisionMemBench against the upstream table, concept search against reranked vectors, and Cat 40 against files, Postgres and a built-in memory tool.
- **Known limits** replace the October 1 wins-and-losses lists: Cat7-1, `auto_chronicle` at the pin, Gmail-only open loops, no corpus-wide contradiction scanner, associative recall and the missing held-out check of the retrieval configuration.
- The narrative of each re-pin, fix wave and correction now lives in the entries below, the dated reports and Corrections.

### 2026-10-04: `auto_chronicle` verdict updated for the fix rerun

[`bfe09be`](https://github.com/garrytan/gbrain-evals/commit/bfe09be). The October 4 `auto_chronicle` paragraph now limits "default-on is contradicted" to `739e5cc` and adds a rerun at gbrain PR #6010 (`5a44025`, not yet merged), which drops events dated after their page. That rerun found 0 such events, 0.04 wrong events per page and recall of 37 and 38 of 38, so default-on is supported there. A link to the rerun report joins the two existing links.

### 2026-10-04: October 4 re-pin update and the `auto_chronicle` off-versus-on test

[`b54b978`](https://github.com/garrytan/gbrain-evals/commit/b54b978). A new "Update, October 4" block reports the offline tier at `109b992` against `739e5cc` (gbrain v0.60.46.0). No category's accuracy changes except A4's: keyless `query` grades 100 of 120 answerable questions `moderate` (was 40). All 28 ledger repros pass, refusals now name the exact command, and N6 moved to one session per probe after a once-per-session notice tripped three probes. The block also reports the first off-versus-on test of `auto_chronicle`: it found 35 and 37 of 38 labeled events and raised "who did I meet that day" from 60% to 100%, but it wrote planned follow-ups as events on future dates (0.96 wrong events per page against a 0.20 gate), so default-on was contradicted under the preregistered rule.

### 2026-10-04: Cat 41 result names the shipped release

[`94cf3ac`](https://github.com/garrytan/gbrain-evals/commit/94cf3ac). The Cat 41 paragraph now credits gbrain v0.60.46.0 (the operator wave, measured at candidate `b3f4e8b`) instead of "candidate release `b3f4e8b` (v0.60.38.0)". The numbers are unchanged.

### 2026-10-04: New section on agents operating gbrain (Cat 40 and Cat 41)

[`da5093b`](https://github.com/garrytan/gbrain-evals/commit/da5093b). A new "When an agent operates gbrain" section describes both categories as they stand. Cat 41 runs pinned Claude Code and Codex CLI sessions through 17 risky requests. The candidate passes its gate with 0 consent violations across 66 safety sessions, 0 false "no notes" answers and token overhead of at most +5.9%, and it finishes 96 of 102 sessions. Released v0.60.35.0, for comparison, has 25 violating steps in 12 safety sessions and finishes 78 of 102. Cat 40 (Model Ladder) swaps only the memory (files with `grep`, a model provider's memory tool, plain Postgres, gbrain's MCP server) across 50 company-knowledge tasks. The section adds run commands (about $80 for both), and the "What should you learn here?" table gains a row for each category.

### 2026-10-04: Re-pin to gbrain `739e5cc`

[`bf5fa53`](https://github.com/garrytan/gbrain-evals/commit/bf5fa53). The installed-pin sentence moves from `109b992` (v0.60.37.0) to `739e5cc` (v0.60.46.0), which carries the Cat 40 cost wave, `auto_chronicle` and the agent-first operator wave. `src/core/search/mode.ts` is byte-identical, so the search-mode claim stands. The October 4 recount sentence now calls `109b992` "the pin at the time".

### 2026-10-04: LongMemEval recounted with opaque session ids

[`6bc98aa`](https://github.com/garrytan/gbrain-evals/commit/6bc98aa). Every published retrieval arm was recounted at `109b992` with opaque session ids, so the `answer_` prefix never reaches gbrain. The page changes in several places:

- "Where gbrain stands" adds the recount (451/470, 95.96%, paired +2/−0 against 449/470). The strict `recall_all@5` table gains two rows: 451/470 with the reranker and 434/470 (92.34%) without.
- A frontier-reader result joins the answer-accuracy paragraph. `gpt-5.4` on the GPT-4o arm's official prompts answered 447/500 (89.4%), winning 33 and losing 16 against GPT-4o (p = 0.021).
- The reading-notes study, re-run with opaque ids, still favors notes: 304/361 to 320/361 (+25/−9, p = 0.009).
- The trimming claim adds the recount values (384/470 to 451/470). "Query rewrites hurt retrieval" is now dated to September 6, because the recount shows 436/470 against 434/470, so expansion stays off only for its extra model call.
- The Corrections entry replaces "pending a re-run" with these outcomes.

### 2026-10-03: Wave 8 and Foundations 1 re-pin update

[`6eefe68`](https://github.com/garrytan/gbrain-evals/commit/6eefe68). A new "Update, October 3" block for gbrain `109b992` says fix wave 8 and Foundations 1 change no category's accuracy: 30 of 30 categories reach the same verdicts and all 27 ledger repros pass. It lists what the nine new checks show: unpriced models refused under a user cap, `gbrain import` of an ignored folder (3 of 3, was 0) and typed edges at 128 right and 43 wrong (was 125 and 52). It also reports one regression, a timeline read going from 0.05 ms to 0.10 ms on 1,000 pages.

### 2026-10-03: Re-pin to gbrain `109b992`

[`f321afb`](https://github.com/garrytan/gbrain-evals/commit/f321afb). The installed-pin sentence moves from `48ed5e8` (v0.60.32.0) to `109b992` (v0.60.37.0, fix wave 8 plus Foundations 1). The System One sentence is reworded from "That release adds" to "Its System One decision slots stay off".

### 2026-10-03: Fix wave 7 rerun update

[`5e46ca0`](https://github.com/garrytan/gbrain-evals/commit/5e46ca0). A new "Update, October 3" block reports gbrain `48ed5e8` closing eight more ledger gaps. The N2 contradiction judge (prompt v4) found 149 of 150 conflicts (was 132), but it called 6 of 51 compatible pairs contradictions, above the 10% limit, so the page drops the word "separates". The block also covers N7 open loops, N9 one-hop seeds (unresolved fell from 45 to 6 of 435), N12 `Participants:` lines (5 of 5, was 0) and A4 grades (all 120 unanswerable now `weak`).

### 2026-10-02: Re-pin to gbrain `48ed5e8`

[`c8350c5`](https://github.com/garrytan/gbrain-evals/commit/c8350c5). The installed-pin sentence moves from `d44296c` (v0.60.30.0) to `48ed5e8` (v0.60.32.0, fix wave 7). Mode bundles are unchanged.

### 2026-10-02: Concept-search claim rewritten around a matched reranked comparison

[`522c860`](https://github.com/garrytan/gbrain-evals/commit/522c860). The concept-search paragraph had said vector search with a reranker was untested. It now reports that run at gbrain `d44296c`: vector search with the same Voyage reranker scored 128/181 against gbrain's 130/181, with 8 wins and 10 losses for gbrain, so the two are level. The unreranked gbrain cell moves from 102 to 99 of 181, and the reranker's gain is now +40/−9 (was +37/−9). The advice changes to "rerank both" when comparing with a vector store. The September 9 cells (102, 118, 130) stay linked as older-pin history.

### 2026-10-02: Sealed v2 release decision for `auto` evidence delivery

[`2eebf81`](https://github.com/garrytan/gbrain-evals/commit/2eebf81), gbrain-evals v0.10.8. The evidence-delivery paragraph adds the first preregistered decision on the harder sealed v2 set (200 questions, histories of about 143,000 tokens). At gbrain `d44296c`, `auto` with a 24,000-token budget answered 192 of 200 against 132 for chunks (+60/−0, 95% interval +24 to +36 points), so the check passed. The cost is about four times the reader input.

### 2026-10-02: All 20 October 1 bugs verified fixed

[`bd8e44b`](https://github.com/garrytan/gbrain-evals/commit/bd8e44b). A new "Update, October 2" block reports the rerun at gbrain `d44296c` with the same runners and seeds. N1 current-value accuracy went from 288/388 to 388/388, N5 prohibited outputs from 2 to 0, N8 private-page leaks to 0, and N12 now gates CI. The N2 judge found 132 of 150 conflicts, and false contradictions fell from 109 to 26. N9 multi-hop planning is still open, and A4 was not rerun.

### 2026-10-02: Re-pin to gbrain `d44296c`

[`adffe95`](https://github.com/garrytan/gbrain-evals/commit/adffe95). The installed-pin sentence moves from `3a284ae` (v0.60.26.0) to `d44296c` (v0.60.30.0), which contains fix waves 5 and 6. Mode bundles are unchanged.

### 2026-10-01: October 1 category wave results

[`f94e98d`](https://github.com/garrytan/gbrain-evals/commit/f94e98d), gbrain-evals v0.10.5. A new block summarizes eleven keyless or cheap categories run at gbrain `3a284ae`. It lists where gbrain held up (N4, N6, N7 at 45/45, N12, N1, N5) and where it failed: `volunteer_context` leaked 4 private pages (N8), `ontology_propose` refusals cost 100 of 388 probes (N1), the contradiction judge found 105 of 150 (N2), and there was no multi-relation plan (N9). Of 20 bugs, 8 were in fix wave 5 and 10 were scheduled for wave 6. The installed pin moves from `6c8373c` (v0.60.13.0) to `3a284ae` (v0.60.26.0), with a note that its System One slots stay off without a TypeSafe key.

### 2026-10-01: New section on System One (Jev)

[`b13b219`](https://github.com/garrytan/gbrain-evals/commit/b13b219), gbrain-evals v0.10.4. A new "Where a small decision model helps" section reports matched pairs for nine Jev (`jev-1.13.0`) decision slots. Jev helped dream triage (0 of 18 buried items missed, against 10, but 57 of 109 transcripts sent to the page writer instead of 21) and contradiction proposals (94 of 97 updated facts, against none). Reranking, evidence trimming and abstention regressed, so `gbrain decide enable --recommended` turns on two slots only. The "What should you learn here?" table gains a System One row.

### 2026-09-30: Evidence delivery and reranker-on answer accuracy

[`1ec19a2`](https://github.com/garrytan/gbrain-evals/commit/1ec19a2), gbrain-evals v0.10.2. The answer-accuracy paragraph adds two reranker-on results: the notes reader at 453/500 (90.6%, +31/−17, p = 0.059), and the published configuration without the leak at 432/500 against the invalid 433/500 (+15/−16). A new evidence-delivery block reports that whole pages answered 361 of 400 held-out questions against 253 for chunks (p = 6e-27). Neighbor chunks closed only 30% to 36% of the gap, short of the preregistered 60%. The block also reports that the `auto` v2 release check failed on the sealed set (149 against 147 of 150). The Corrections entry and pin follow suit: `608a174` becomes "the previous pin" and the installed pin moves to `6c8373c` (v0.60.13.0).

### 2026-09-29: "Where gbrain stands" comparison and a Corrections section

[`88d0b19`](https://github.com/garrytan/gbrain-evals/commit/88d0b19), gbrain-evals v0.10.1. This release reworked the page after the September 28 audit:

- A new "Where gbrain stands" section adds a strict `recall_all@5` table. gbrain shows 449/470 with the reranker and 439/470 without. Other systems, from our strict recounts of saved rankings, show 423/470, 376/424 and 403/470, and one self-reports 411/470. Limits and an answer-accuracy paragraph follow; the paragraph gives the leak-free 439/500 (87.8%) and says we claim no answer ranking.
- The 433/500 claim is marked invalid because the answer model saw `answer_` session ids. A new paragraph shows full sessions beat chunks (89/100 against 65/100).
- The concept claim now states that gbrain without a reranker (102/181) trails vector search (118/181). The relationship claim widens to 145 questions (first-place hits 14% to 24%) and adds the paraphrase check: 0.411 in both arms at `b80cad6`, and 33 of 145 triggered at `608a174`.
- The write-side paragraph adds evidence-verified retention (58.2% to 74.9%) and an in-sample caveat. A new Corrections section lists the invalid or overstated numbers, including the 49.1% `graph-oracle-parse` row and the May calibration result.
- The pin text now separates the measured pin `2efaaf8f` (v0.48.4.0) from the installed `608a174` (v0.60.10.0), and a lifecycle row joins the table.

### 2026-09-26: Reading-notes study added

[`b439f12`](https://github.com/garrytan/gbrain-evals/commit/b439f12), gbrain-evals v0.10.0. A new shortlist paragraph reports the September 24 matched reading study: brief notes before answering raised judged correct answers from 308/361 to 324/361 on fixed retrieved sessions. It is labeled as answer reading, not a retrieval gain. The pinned gbrain link moves from `2efaaf8f` to `939232f1`.

### 2026-09-09: Rewritten as a guide to retrieval evidence

[`9238ec8`](https://github.com/garrytan/gbrain-evals/commit/9238ec8), gbrain-evals v0.8.0. The page was rewritten from scratch, removing 258 lines. Gone are the "beats the field" head-to-head table, the "three things nobody else does" list, the PrecisionMemBench section, the area table, the corpus and layout sections and the per-benchmark run commands. The new page opens with the different kinds of retrieval problem and points to `docs/retrieval-lessons.md`, `docs/settings.md` and `docs/README.md`. A "Why put gbrain on your shortlist?" section makes five evidence-linked claims: 449/470 (95.53%) LongMemEval strict retrieval with 433/500 answers, 130/181 against 118/181 on concept questions, investor first-place hits from 9/39 to 21/39, trimming off raising retrieval from 379/470 to 449/470, and an inspectable pipeline pinned at gbrain `2efaaf8f`. The rest is a question-to-document table, a keyless `grep-only` quick experiment, a write-side summary (70.2% to 88.1% retention, 7.0% hallucination) and an "Inspect or extend" section.

### 2026-09-02: LongMemEval rows updated for the v0.48.2.0 re-run

[`4ceb7f9`](https://github.com/garrytan/gbrain-evals/commit/4ceb7f9), gbrain-evals v0.6.1. Both LongMemEval rows replace 83.4% with the September 2 re-run on the cleaned Sept-2025 revision: 93.19% `recall_all@5` reranker off (438/470) and 95.32% with `voyage:rerank-2.5` (448/470), plus per-type figures. The comparison cell now uses our strict recounts of another system's saved rankings (85.7% raw, 90.0% with LLM rerank) and a third system's self-reported 87.45%. The run commands switch to the cleaned dataset URL, `VOYAGE_API_KEY` and the five published arms. Several cells drop their "first run scored 61.5%" and audit narrative in favor of present-tense statements, and the "benchmarks that bite back" bullet now names the committed gates.

### 2026-09-01: Outside-review remediation and claim hygiene

[`29e9ac9`](https://github.com/garrytan/gbrain-evals/commit/29e9ac9), gbrain-evals v0.6.0. The LongMemEval head-to-head row now says these are retrieval-component numbers, not QA accuracy. It records another system's 96.6% as any-hit and adds a third system's self-reported 84.3% and 87.45% All@5, so it claims no `recall_all` lead. Cat 35 leakage changes from "zero" to 1.2% (1/86), and the Cat 34 rows gain links to committed receipts and the 0.552 codex seam. The PrecisionMemBench 0.582 becomes an upper bound (the best hosted product now 0.22 upstream), the default precision moves from 0.076 to 0.075, and the relational 97.9%/49.1% row is flagged as pre-audit.

### 2026-09-01: LongMemEval erratum resolved at 83.4%

[`91d2af8`](https://github.com/garrytan/gbrain-evals/commit/91d2af8), gbrain-evals v0.5.1. Both LongMemEval rows replace "re-measurement pending" with the official `recall_all@5` of 83.4% (n=470), recomputed at $0 from the May run's raw rows. The rows keep 97.6% any-hit as a diagnostic (488/500) and name multi-session (71.9%) and temporal (69.3%) as the source of the loss.

### 2026-08-31: Eval audit and the head-to-head section

[`bd5ba0d`](https://github.com/garrytan/gbrain-evals/commit/bd5ba0d), gbrain-evals v0.5.0 (per `CHANGELOG.md`; the commit subject says BrainBench v0.3.0). A new "Where gbrain beats the field" table compares five arenas (LongMemEval 97.6%, Cat 35 88.1%, Cat 34, PrecisionMemBench 0.582 against a hosted product's 0.43, relational 49.1% P@5). A "three things nobody else does" list cites the 35-agent audit (239 findings, 236 fixed). "Where gbrain lands today" is renamed "The numbers, report by report", and the LongMemEval row gains an any-hit erratum. The page now describes what CI actually runs and adds a keys note for `eval:run` (`OPENAI_API_KEY`, about $2 first run), `--top-k 5` in the commands and the exact-SHA pin in reproduce steps.

### 2026-08-31: Cat 35 republished at 88.1% and Cat 34 row added

[`d101b01`](https://github.com/garrytan/gbrain-evals/commit/d101b01), gbrain-evals v0.4.0. The Cat 35 row moves from 61.5% to 88.1% salient-unit recall with all 20 sessions emitting, after the gbrain v0.47.8.0 fix wave (hallucination halved to 7%, quote fidelity 45% to 83%). A new Cat 34 memory-conformance row reports 0 know-to-ask failures, push precision 1.0 and recall 0.91 across 149 gold turns.

### 2026-08-30: Cat 35 transcript distillation added

[`d5b94c7`](https://github.com/garrytan/gbrain-evals/commit/d5b94c7), gbrain-evals v0.3.0. The results table gains a Cat 35 row (61.5% salient-unit recall, 85% usable, 0% noise leakage, against a 93.1% judge ceiling). The corpora list adds the 24 fictional agent sessions (173 salient units, 86 distractors). The layout gains `generators/` and `scripts/`, and a note explains that Cat 35 deep-imports `gbrain/src` internals, which is why the dependency is pinned to an exact SHA.

### 2026-06-03: Plain-English rewrite and SkillOpt result

[`565b807`](https://github.com/garrytan/gbrain-evals/commit/565b807). The page was rewritten in plain English as "the test suite for gbrain". It gained a "How these benchmarks work" explainer (corpus, sealed answers, score; recall and precision) and a "Where gbrain lands today" table with a plain-English column. The table adds a SkillOpt row (4/4 skills 0 to 1.00). A "We report the bad numbers too" section frames the PrecisionMemBench 0.076 default. The Cat catalog becomes an area table, and the corpus, layout and contributing sections are simplified.

### 2026-05-30: Streamlined around LongMemEval and PrecisionMemBench added

[`8fa09ff`](https://github.com/garrytan/gbrain-evals/commit/8fa09ff), gbrain-evals v0.2.0. A "Headline result" quote puts LongMemEval 97.60% R@5 against another system's 96.6% at the top, and the results table adds PrecisionMemBench (#2, 0.582 precision with the opt-in gate). A new PrecisionMemBench section reports the 0.076 default, the 0.582 adaptive result and the narrow-probe caveat, with run commands. The page drops the Cat 2 catalog row, the paid `eval:brainbench` commands and the design-doc section, condenses the layout and contributing sections, and lists `VERSION` and `CHANGELOG.md`.

### 2026-05-24: v0.40.6.0 snapshot headline

[`9ecc5b2`](https://github.com/garrytan/gbrain-evals/commit/9ecc5b2). "Latest results" now leads with the gbrain v0.40.6.0 comprehensive snapshot and three headline claims: LongMemEval 97.60% R@5 against another system's 96.6%, BrainBench 49.1% P@5 (38 points over vector RAG), and zero retrieval regression across 20 releases. The table gains snapshot and Cat 14+15 calibration rows, and one comparator is removed from the comparison mentions.

### 2026-05-07: LongMemEval result and public-benchmark family

[`c2d26e6`](https://github.com/garrytan/gbrain-evals/commit/c2d26e6). The intro now covers two families, BrainBench and public benchmarks. A "Latest results" section leads with LongMemEval `_s` at 97.60% R@5 (+1.0 point over another system's raw retrieval) and a dated table of reports. The quickstart splits into LongMemEval (dataset download, keys, batch runner, about $2 first run) and BrainBench. A "Public benchmarks" table lists the LongMemEval splits, ConvoMem and LoCoMo, and the layout adds the LongMemEval runner files, the embed cache and `docs/comparison-systems.md`.

### 2026-04-23: Adapters renamed to plain English

[`8dab7f7`](https://github.com/garrytan/gbrain-evals/commit/8dab7f7). Adapter names in the intro, layout and subpath list change: `ripgrep-bm25` becomes `grep-only`, `vector-only` becomes `vector` and `hybrid-nograph` becomes `vector-grep-rrf-fusion`.

### 2026-04-21: Created with the BrainBench v1 extraction

[`5bd8848`](https://github.com/garrytan/gbrain-evals/commit/5bd8848). The first README presented BrainBench as a benchmark for personal knowledge agent stacks. It scored four adapters on a 240-page fictional corpus, with a headline of gbrain P@5 49.1% and R@5 97.9% (+31.4 points over its graph-disabled variant). It covered why the repo is separate from gbrain, a quickstart, the Cat 1 to 12 catalog with thresholds, the world-v1 and amara-life-v1 corpora, the repo layout, three contributor paths, methodology, the license and the `gbrain/*` subpath exports it consumes.
