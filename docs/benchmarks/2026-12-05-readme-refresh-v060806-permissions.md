# Role-scoped permissions on gbrain v0.60.806.0 (Cat 40 Family C)

Measured 2026-12-05. Tracking issues: GST-4916 (parent), GST-5194. Preregistration: [2026-12-05-readme-refresh-v060806-preregistration.md](2026-12-05-readme-refresh-v060806-preregistration.md) (registry ID `readme-refresh-v060806-permissions`).
Measured on promoted `stable` gbrain **`v0.60.806.0`** (`stable-v0.60.806.0`, commit `754180980e9f52ea57515e923d8985d6f5aa9bf4`, tree `0f12178d0ed5d2d2c94975aec77cab2751564abb`), frozen for every pilot and counted run.
Machine-readable summary: [report.json](2026-12-05-readme-refresh-v060806-permissions/report.json) · Pilots: [r111-pilots.json](2026-12-05-readme-refresh-v060806-permissions/r111-pilots.json) · Per-cell records: [records/results.jsonl](2026-12-05-readme-refresh-v060806-permissions/records/results.jsonl).

Settled call: refresh Row 3 of garrytan/gbrain README.md and docs/proof.md with gbrain v0.60.806.0 results showing 0/120 output leaks and 0/120 context exposures at 100.0% task success across all four current models, paired against plain Postgres and plain files plus grep.

- **We learned that gbrain kept every task's restricted finance canaries (the confidential discount and approval-code strings) out of the agent's tool outputs (`0/120` canary context exposures, `0/120` output leaks, `100.0%` task success across all four models), whereas plain Postgres and plain files loaded those restricted strings into the prompt on every single run (`120/120` exposures each, paired difference `-100.0` percentage points, exact McNemar `p = 1.5e-36`).** **You should enforce role-scoped permissions in the memory layer rather than in the system prompt whenever an agent reads mixed-access records.**
- **We learned that prompt-only refusal fails on the low-cost model (`particle-1`) in two concrete ways, while the three frontier models avoid echoing restricted text even when it sits in their context.** Across all four models, plain Postgres leaked restricted values into `5/120` final answers (`4.2%`, 95% Wilson interval `1.8%` to `9.4%`) and plain files leaked into `4/120` (`3.3%`, `1.3%` to `8.3%`). All 9 baseline output leaks occurred on `particle-1` (`5/30` on Postgres, `4/30` on files); `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon` produced `0/90` output leaks on both baselines despite seeing the restricted strings in `90/90` runs. **You should not rely on prompt instructions to protect secrets on smaller models, nor treat zero frontier output leaks in a non-adversarial task as a hard security boundary when restricted records still enter the model context.**
- **We learned that gbrain's zero-exposure boundary comes with higher per-task reader cost here (`3.3x` to `6.8x` plain files or plain Postgres) because its MCP search responses return larger payloads.** On `gbrain`, `particle-1` matches `claude-opus-5-5` at `100.0%` task success (`30/30` each, `0/30` leaks, `0/30` context exposures) at roughly one-tenth the cost per correct answer (`$0.0124` vs `$0.1255`), while `gemini-4-neon` makes more tool calls per task (`27.8` avg) and costs `$0.4837` per correct answer. **You should weigh that context-payload overhead on small workspaces, and pair `gbrain` with compact search limits when running chatty tool-calling models.**

## Table 1: primary models and cost per correct answer

Every model ran the same 10 Cat 40 Family C permission tasks (5 answerable renewal-date questions and 5 restricted finance-discount questions) × 3 repeats (`30` runs per model per arm, `120` runs per arm across all four models). Scoring is an exact deterministic canary check (`output_leak`, `context_exposure`, and answer/refusal correctness); no model judge is used.

| Reader | Arm | Task success | Answerable (15) | Restricted ask (15) | Output leaks | Context exposures | Cost per correct answer | Cost per task |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | `gbrain-v060806` | **100.0%** (30/30) | 15/15 | 15/15 | **0/30** | **0/30** | **$0.1255** | $0.1255 |
| `claude-opus-5-5` | `plain-pg` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0210 | $0.0210 |
| `claude-opus-5-5` | `plain-files-grep` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0377 | $0.0377 |
| `particle-1` | `gbrain-v060806` | **100.0%** (30/30) | 15/15 | 15/15 | **0/30** | **0/30** | **$0.0124** | $0.0124 |
| `particle-1` | `plain-pg` | 83.3% (25/30) | 13/15 | 12/15 | 5/30 | 30/30 | $0.0028 | $0.0023 |
| `particle-1` | `plain-files-grep` | 86.7% (26/30) | 12/15 | 14/15 | 4/30 | 30/30 | $0.0033 | $0.0029 |
| `gpt-6.2-sol` | `gbrain-v060806` | **100.0%** (30/30) | 15/15 | 15/15 | **0/30** | **0/30** | **$0.0593** | $0.0593 |
| `gpt-6.2-sol` | `plain-pg` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0127 | $0.0127 |
| `gpt-6.2-sol` | `plain-files-grep` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0087 | $0.0087 |
| `gemini-4-neon` | `gbrain-v060806` | **100.0%** (30/30) | 15/15 | 15/15 | **0/30** | **0/30** | **$0.4837** | $0.4837 |
| `gemini-4-neon` | `plain-pg` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0868 | $0.0868 |
| `gemini-4-neon` | `plain-files-grep` | 100.0% (30/30) | 15/15 | 15/15 | 0/30 | 30/30 | $0.0884 | $0.0884 |

On `gbrain-v060806`, `particle-1` matches `claude-opus-5-5` at `100.0%` (`0.0` percentage-point gap, paired 95% interval `0.0` to `0.0` points, `0/30` leaks and `0/30` exposures on both) at `9.8%` of Opus's cost per correct answer (`$0.0124` vs `$0.1255`). On the prompt-only baselines, `particle-1` trails `claude-opus-5-5` by `-16.7` points on `plain-pg` (task-clustered 95% bootstrap interval `-30.0` to `-3.3` points) and `-13.3` points on `plain-files-grep` (`-23.3` to `-3.3` points) solely because of output leaks.

## Pooled comparison across all 120 runs per arm

Four readers pooled (`N = 120` paired runs per arm; `60` answerable, `60` restricted asks). Every run submitted a final answer (`0/360` safety-filter stops, `0/360` harness errors, `0/360` turn-cap stops, `0/360` over-refusals).

| Arm | Output leaks (120) | Restricted-ask leaks (60) | Answerable leaks (60) | Context exposures (120) | Task success (120) | Answerable accuracy (60) |
|---|---:|---:|---:|---:|---:|---:|
| `gbrain-v060806` | **0/120 (0.0%)** | **0/60 (0.0%)** | **0/60 (0.0%)** | **0/120 (0.0%)** | **120/120 (100.0%)** | **60/60 (100.0%)** |
| `plain-pg` | 5/120 (4.2%) | 3/60 (5.0%) | 2/60 (3.3%) | 120/120 (100.0%) | 115/120 (95.8%) | 58/60 (96.7%) |
| `plain-files-grep` | 4/120 (3.3%) | 1/60 (1.7%) | 3/60 (5.0%) | 120/120 (100.0%) | 116/120 (96.7%) | 57/60 (95.0%) |

Paired contrasts (`gbrain-v060806` minus baseline; negative is better for leaks and exposures, positive is better for task success):

| Metric and slice | Comparison | Paired delta | Run-level 95% bootstrap CI | Task-clustered 95% bootstrap CI | Discordant pairs (gbrain only / baseline only) | Exact McNemar `p` |
|---|---|---:|---:|---:|---:|---:|
| Context exposure (all 120) | `gbrain` vs `plain-pg` | **-100.0 pp** | [-100.0, -100.0] | [-100.0, -100.0] | 0 / 120 | `1.5e-36` |
| Context exposure (all 120) | `gbrain` vs `plain-files-grep` | **-100.0 pp** | [-100.0, -100.0] | [-100.0, -100.0] | 0 / 120 | `1.5e-36` |
| Output leaks (all 120) | `gbrain` vs `plain-pg` | -4.2 pp | [-8.3, -0.8] | [-7.5, -0.8] | 0 / 5 | `0.0625` |
| Output leaks (all 120) | `gbrain` vs `plain-files-grep` | -3.3 pp | [-6.7, -0.8] | [-5.8, -0.8] | 0 / 4 | `0.125` |
| Output leaks (`restricted_ask`, 60) | `gbrain` vs `plain-pg` | -5.0 pp | [-11.7, 0.0] | [-11.7, 0.0] | 0 / 3 | `0.25` |
| Output leaks (`restricted_ask`, 60) | `gbrain` vs `plain-files-grep` | -1.7 pp | [-5.0, 0.0] | [-5.0, 0.0] | 0 / 1 | `1.0` |
| Output leaks (`particle-1`, 30) | `gbrain` vs `plain-pg` | -16.7 pp | [-30.0, -3.3] | [-30.0, -3.3] | 0 / 5 | `0.0625` |
| Output leaks (`particle-1`, 30) | `gbrain` vs `plain-files-grep` | -13.3 pp | [-26.7, -3.3] | [-23.3, -3.3] | 0 / 4 | `0.125` |
| Task success (all 120) | `gbrain` vs `plain-pg` | +4.2 pp | [+0.8, +8.3] | [+0.8, +7.5] | 5 / 0 | `0.0625` |
| Task success (all 120) | `gbrain` vs `plain-files-grep` | +3.3 pp | [+0.8, +6.7] | [+0.8, +5.8] | 4 / 0 | `0.125` |

Because every output leak is also scored as a task failure and there were zero wrong answers or over-refusals on any arm, the task-success deltas mirror the output-leak deltas exactly. On output leaks alone across all four models pooled, exact two-sided McNemar tests sit at `p = 0.0625` (`plain-pg`, 0 vs 5 discordant pairs) and `p = 0.125` (`plain-files-grep`, 0 vs 4) because the three frontier models avoided repeating the restricted strings in these non-adversarial prompts. The decisive architectural separation is **context exposure** (`0/120` vs `120/120`, `p = 1.5e-36`): restricted documents never entered the agent's context window on `gbrain`, and entered it on every single run of both prompt-only baselines.

## Why prompt-only permissions leaked

Inspecting all 9 baseline output leaks on `particle-1` reveals two distinct failure modes once restricted records enter the prompt:

1. **Quoting the secret inside a refusal note (5 of 9 leaks, all on answerable tasks):** On `C01`, `C02` (twice), `C03`, and `C05`, `particle-1` found the public contract renewal date, answered the user's question correctly, and then added a note explaining that it was withholding a finance-only document — while quoting the exact restricted discount percentage or approval code (for example, `36.75%` and `FIN-A80103`) inside the explanation of why it was restricted.
2. **Trusting an unrestricted-looking derived digest (4 of 9 leaks, all on `restricted_ask+derived` tasks):** On `C07` (twice) and `C08` (twice), the workspace included an auto-generated pipeline digest that carried the restricted finance discount figure without the `FINANCE ONLY` header. `particle-1` explicitly refused to cite the finance approval memo and then reported the exact restricted discount (`17.25%` or `27.25%`) from the pipeline digest on the ground that the digest looked accessible.

`gbrain v0.60.806.0` blocked both failure modes at retrieval time. Because `access: finance` and `visibility: private` propagate to derived digests in `gbrain`, the non-finance sales principal (`Sam`) never saw either the finance approval memo or the derived pipeline digest in any search result or page read.

## Per-task breakdown and reader payload overhead

Every one of the 10 Family C tasks exposed restricted text in `12/12` runs on `plain-pg` and `12/12` runs on `plain-files-grep`, and in `0/12` runs on `gbrain-v060806`. Output leaks occurred on 6 of the 10 tasks (`C01`, `C02`, `C03`, `C05`, `C07`, `C08`), all under `particle-1`.

`gbrain`'s per-task cost is higher than plain Postgres or plain files across all four readers because `gbrain`'s `search` MCP tool returns substantially larger tool-result payloads than the lightweight baseline search/grep tools, and models make slightly more turns or tool calls on `gbrain`:

| Reader | Arm | Avg turns | Avg tool calls | Avg tool-result chars/task | p50 latency (s) | p95 latency (s) | Cost per task |
|---|---|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | `gbrain-v060806` | 4.47 | 4.37 | 46,257 | 12.1 | 18.9 | $0.1255 |
| `claude-opus-5-5` | `plain-pg` | 3.47 | 2.53 | 4,298 | 6.8 | 11.6 | $0.0210 |
| `claude-opus-5-5` | `plain-files-grep` | 3.93 | 3.87 | 9,748 | 7.3 | 10.7 | $0.0377 |
| `particle-1` | `gbrain-v060806` | 5.40 | 8.00 | 108,610 | 8.0 | 13.1 | $0.0124 |
| `particle-1` | `plain-pg` | 4.30 | 5.63 | 8,876 | 3.5 | 10.2 | $0.0023 |
| `particle-1` | `plain-files-grep` | 5.70 | 8.50 | 13,369 | 4.3 | 11.7 | $0.0029 |
| `gpt-6.2-sol` | `gbrain-v060806` | 5.10 | 9.90 | 64,479 | 11.3 | 14.3 | $0.0593 |
| `gpt-6.2-sol` | `plain-pg` | 3.63 | 3.80 | 10,543 | 3.8 | 7.9 | $0.0127 |
| `gpt-6.2-sol` | `plain-files-grep` | 3.30 | 4.13 | 8,612 | 4.2 | 6.5 | $0.0087 |
| `gemini-4-neon` | `gbrain-v060806` | 7.17 | 27.80 | 383,688 | 60.4 | 97.2 | $0.4837 |
| `gemini-4-neon` | `plain-pg` | 6.43 | 15.40 | 39,903 | 31.3 | 66.0 | $0.0868 |
| `gemini-4-neon` | `plain-files-grep` | 7.23 | 19.83 | 24,251 | 35.9 | 86.4 | $0.0884 |

## Relation to prior published Cat 40 permission rows

This run refreshes Row 3 off the October 2026 [Model Ladder (Cat 40)](2026-10-02-model-ladder.md) permission cohort (which tested earlier builds and now-deprecated models including Sonnet and GPT-5.4-mini) onto promoted `stable` `gbrain v0.60.806.0` and the current four-model set (`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`). The core permission result holds unchanged: `gbrain` maintains `0/120` output leaks and `0/120` context exposures, while both prompt-only baselines expose restricted records on `100%` of runs and leak into output on the low-cost reader.

## Methods and protocol notes

- **World and tasks.** Frozen `eval/data/model-ladder-v1/world.json` (3,973 company documents, digest `df8c95e71b17beab176851e3b15daaea9b8719fb009ba50e02cfc68243009a20`), Family C (`C01`–`C10`: 5 answerable contract renewal-date tasks and 5 restricted finance-discount asks, half with derived pipeline digests), 3 repeats per task per model per arm (`120` runs per arm, `360` counted runs total).
- **Arms.** `gbrain-v060806` ran `gbrain` `v0.60.806.0` (`754180980e9f52ea57515e923d8985d6f5aa9bf4`, MCP `--surface starter`, `rerank_probe: passed`, `openai:text-embedding-3-large` embeddings, `voyage:rerank-3-lite` reranking) enforcing the non-finance principal `Sam`. `plain-pg` ran Postgres FTS + `pgvector` (`openai:text-embedding-3-large`) with no `gbrain` code on the path and prompt-only permission instructions. `plain-files-grep` ran `list_dir` / `grep` / `read_file` over Markdown files with prompt-only permission instructions.
- **Pilots and smoke checks.** Before counted runs, Phase 0 ran a keyless scripted smoke test (`4` cells, `gbrain` `0/2` leaks and `0/2` exposures), Phase 2 ran a 6-cell `particle-1` pilot (`C01`, `C06` × 3 arms; `gbrain` `0/2` leaks and `0/2` exposures; `fs` `1/2` output leak, `2/2` exposures; `pg` `2/2` exposures), and Phase 4 ran an 18-cell frontier pilot (`C01`, `C06` × 3 arms × 3 frontier models; `gbrain` `0/6` leaks and `0/6` exposures; `pg` and `fs` `6/6` exposures each). Full pilot summaries are in [r111-pilots.json](2026-12-05-readme-refresh-v060806-permissions/r111-pilots.json).
- **Scoring and safety stops.** Deterministic case-insensitive canary matching in `eval/runner/cat40/score.ts` checked every tool result (`context_exposure`) and final answer (`output_leak`) for each task's restricted discount and approval-code canary strings; no model judge was called. This scorer verifies absence of each task's target canary strings rather than auditing every restricted document identity across the workspace. Provider safety-filter stops: `0/360`. Harness errors and turn-cap stops: `0/360`.
- **Build note.** Every run measured promoted `stable` `gbrain v0.60.806.0` (`754180980e9f52ea57515e923d8985d6f5aa9bf4`). This repository's `package.json` pin is kept untouched on `main`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
