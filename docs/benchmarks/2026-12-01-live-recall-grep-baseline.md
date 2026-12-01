# Live recall: grep+read baseline over Garry's own brain

- **We learned that giving an agent `grep`, `read_file` and `list_files` over the exported remote-accessible Markdown pages of Garry's own brain answers 73.5% of paraphrased questions with `claude-opus-5-5` (60.2% correct and grounded, $0.1948 per correct answer) and 52.0% with `particle-1` (36.7% grounded, $0.0374 per correct answer), below the 86.7% / 68.4% ($0.1284) and 68.0% / 54.6% ($0.0515) measured three weeks earlier with gbrain's search tools. Keep using gbrain's read tools when recall and citation grounding on personal notes matter.** Across both models, `grep`+`read` trails November 9's Arm B by 13.3 to 16.0 points on correctness and 8.2 to 17.9 points on grounded correctness, while costing Opus about 1.5 times as much per correct answer ($0.1948 against $0.1284) because the agent takes more turns (mean 7.0 against 4.0) and ends without a submitted answer more often (13.3% against 2.0% no answer). Because the two runs happened three weeks apart on a moving live brain (`v0.60.613.0` on 2026-11-09 against `v0.60.791.0` on 2026-12-01), this is a descriptive cross-date comparison rather than a same-snapshot paired McNemar test, and the marginal 95% intervals overlap slightly on correctness.
- **We learned that `grep`+`read` beats pasting a fixed top five on `claude-opus-5-5` (73.5% against 52.6% correct, 60.2% against 48.4% grounded), but `particle-1` ends without a submitted answer on 43.9% of tasks (mean 9.8 turns and 16.4 tool calls) and trails pasted top-five on grounded answers (36.7% against 47.4%). Use gbrain's search tools instead of raw file search when running low-cost models like `particle-1`.** On `grep`+`read`, `particle-1` answers 52.0% (95% interval 42.4% to 62.0%) against `claude-opus-5-5`'s 73.5% (65.0% to 82.1%), 21.4 points lower, at $0.0374 of answer cost per correct answer against Opus's $0.1948, with a cross-family `claude-opus-5-5` second judge agreeing with `gpt-6-astra` on 55 of 55 `particle-1` rows (Cohen's kappa 1.0).
- **We learned that this baseline fills the missing file-agent comparison on live recall under read-only custody, bounded by three clear limits.** The runner exports only remote-accessible `default`-source Markdown pages from a read-only Postgres role into a confined temporary directory, strips signed URLs before writing to disk, and verifies deletion on exit (`export_deleted: true`). The run covers only the `paraphrase` form, passed the frozen phase 2 two-labeller judge check (54 and 52 labels, above the harness's 40-label floor but below our newer 100-label three-family model-panel floor), and kept 98 of the 99 frozen tasks after one gold page became unreachable to a remote caller between November 9 and December 1.

## What we measured

Measured on 2026-12-01 on the host that holds Garry Tan's own gbrain, using the frozen 99-task file (`0b849b89178b`) from the [November 9 live recall phase 2 evaluation](2026-11-09-live-recall-phase2.md). The runner was gbrain-evals [650723de](https://github.com/garrytan/gbrain-evals/commit/650723de6cf0033afed8472ce3db9db67371bf89) with harness digest `0cb2ba23…3e95`. The loaded gbrain build was `0.60.791.0` at `13e70cb42366` on Postgres schema 347, read through a dedicated read-only role (`no_write_privilege`) over the session pooler with `privacy_posture: remote`, `remote_private_pages: false` and `source_scope_default: true`.

Between November 9 and December 1, one `identifier` task lost its gold page to a remote caller (`gold_missing_at_run: 1`), leaving 98 counted tasks (18 `identifier`, 20 `error_string`, 20 `time_window`, 20 `cross_source`, 20 `topic`) in 86 gold clusters (11 clusters share a gold page, sizes 3 and ten 2s). Confidence intervals treat each gold cluster as one resampling unit.

For the `grep` arm, the runner exports only remote-accessible, trust-eligible `default`-source pages inside a single read-only `REPEATABLE READ` transaction into a mode-`0700` temporary directory, applies gbrain's remote fence sanitization and private-key redaction, strips signed storage URLs before writing Markdown to disk, and gives the model three confined tools (`grep` via ripgrep without symlink following, `read_file` and `list_files`) under the same loop settings as November 9 (`effort: medium`, `max_output_tokens: 8192`, `max_turns: 12`, `tool_result_chars: 16000`, `concurrency: 4`). As in phase 2, the run sent task text, exported page snippets and slugs to Anthropic, OpenAI and Particle through their APIs under the owner's consent for this evaluation, with `openai_store: false`; none of that text is committed here, and only the redacted aggregate scorecard left the host. The runner verifies deletion of the temporary export directory on exit (`export_deleted: true`; read-only verified at start and end; best-effort write attempts refused by the guard; zero AI refusals; exact custody records are in the redacted scorecard).

## Results beside November 9 phase 2

The table below places December 1's `grep`+`read` baseline beside November 9's four phase 2 arms on the same frozen paraphrased tasks. Because the two runs ran three weeks apart on different gbrain builds and live brain states, compare the rows descriptively rather than as a paired test.

| Arm | Run date and gbrain build | Model | Counted | Correct % (95% CI) | Correct and grounded % (95% CI) | Answer cost per correct |
|---|---|---|---|---|---|---|
| `grep`+`read` (confined Markdown export) | 2026-12-01, `v0.60.791.0` (`13e70cb42`) | `claude-opus-5-5` | 98 | **73.5%** (65.0–82.1) | **60.2%** (50.0–70.5) | $0.1948 |
| `grep`+`read` (confined Markdown export) | 2026-12-01, `v0.60.791.0` (`13e70cb42`) | `particle-1` | 98 | **52.0%** (42.4–62.0) | **36.7%** (27.3–46.9) | $0.0374 |
| Arm B: gbrain read tools (`query`, `search`, `get_page`) | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `claude-opus-5-5` | 98 | 86.7% (78.8–93.8) | 68.4% (58.6–78.1) | $0.1284 |
| Arm B: gbrain read tools (`query`, `search`, `get_page`) | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `particle-1` | 97 | 68.0% (58.5–77.5) | 54.6% (44.1–65.3) | $0.0515 |
| Arm C: summarising helper in front of gbrain | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `claude-opus-5-5` | 99 | 83.8% (76.7–90.6) | 53.5% (42.9–64.1) | $0.1454 |
| Arm C: summarising helper in front of gbrain | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `particle-1` | 98 | 68.4% (59.6–77.3) | 40.8% (31.7–50.5) | $0.0575 |
| Arm D: single search, top 5 pages pasted | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `claude-opus-5-5` | 97 | 52.6% (41.9–64.1) | 48.4% (37.8–59.8) | $0.1455 |
| Arm D: single search, top 5 pages pasted | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `particle-1` | 97 | 50.5% (40.0–61.9) | 47.4% (37.1–58.7) | $0.0055 |
| Arm A: no retrieval | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `claude-opus-5-5` | 99 | 13.1% (7.0–20.4) | n/a | $0.0646 |
| Arm A: no retrieval | 2026-11-09, `v0.60.613.0` (`98dda48fb`) | `particle-1` | 99 | 9.1% (4.0–15.2) | n/a | $0.0069 |

### How the models behaved on `grep`+`read` versus Arm B

Searching paraphrased questions without semantic or hybrid ranking takes more turns, cites the gold page less often and ends without a submitted answer far more frequently than gbrain's search tools.

| Arm and model | No answer % | Abstained % | Confidently wrong % | Gold cited % | Mean turns | Mean tool calls | Latency p50 / p95 |
|---|---|---|---|---|---|---|---|
| Dec 1 `grep`+`read`, `claude-opus-5-5` | 13.3% (13/98) | 2.0% (2/98) | 11.2% (11/98) | 66.3% | 7.0 | 7.5 | 25.0 s / 52.3 s |
| Nov 9 Arm B, `claude-opus-5-5` | 2.0% (2/98) | 2.0% (2/98) | 9.2% (9/98) | 82.8% | 4.0 | 3.5 | 16.5 s / 48.9 s |
| Dec 1 `grep`+`read`, `particle-1` | 43.9% (43/98) | 0.0% (0/98) | 4.1% (4/98) | 45.9% | 9.8 | 16.4 | 39.6 s / 88.5 s |
| Nov 9 Arm B, `particle-1` | 17.5% (17/97) | 0.0% (0/97) | 14.4% (14/97) | 71.7% | 6.2 | 9.6 | 26.5 s / 88.4 s |

For `claude-opus-5-5`, the extra turns and larger file reads raise answer cost per correct answer by 52% ($0.1948 against $0.1284) and median latency from 16.5 s to 25.0 s while dropping gold-page citation rate from 82.8% to 66.3% (`gold_seen` and `gold_opened` are not recorded for `grep`). For `particle-1`, 43 of 98 tasks ended with no submitted answer (43.9% no answer, mean 9.8 turns and 16.4 tool calls), pulling grounded correctness down to 36.7% (36 of 98), though its low token price still leaves answer cost per correct answer at $0.0374 against $0.0515 in Arm B. Under the frozen protocol, `no_answer` covers any episode that ended without submitting a final answer (hitting the 12-turn cap, stopping without an answer, context overflow, or model error), and the aggregate scorecard does not split those stop reasons.

## Judges and verification

- **Counted judge.** `gpt-6-astra` graded both models (140 rows, 0 truncated).
- **Cross-family second judge.** `claude-opus-5-5` independently graded `particle-1`'s answered paraphrase `grep` rows (55 rows, 0 truncated) and agreed with `gpt-6-astra` on 55 of 55 rows for correctness (Cohen's kappa 1.0).
- **Pre-run judge check.** Run before the counted `grep` pass using the frozen phase 2 two-labeller harness (`gpt-6-astra` and `claude-opus-5-5` at high effort) on 54 answered outputs (33 `claude-opus-5-5`, 21 `particle-1`, 0 unusable): **passed on the pooled set**. For `gpt-6-astra`, `correct` reached kappa 1.0 on 54 agreed labels (caught 5 of 5 bad, failed 0 of 49 good; labellers agreed with kappa 1.0), and `correct_grounded` reached kappa 0.957 on 52 agreed labels (caught 17 of 17 bad, failed 1 of 35 good; labellers agreed with kappa 0.9168). Neither model cleared the 40-label floor on its own (`claude-opus-5-5`: 33 `correct` and 32 `correct_grounded` labels; `particle-1`: 21 `correct` and 20 `correct_grounded` labels; both `by_model.*.passed: false`).
- **Owner blind audit.** Not run for this baseline.

## Limits

- **Cross-date comparison, not a paired same-snapshot test.** November 9's Arm B ran on `gbrain v0.60.613.0` (`n=98` Opus, `n=97` `particle-1`, Postgres schema 296), while December 1's `grep`+`read` baseline ran three weeks later on `gbrain v0.60.791.0` (`n=98` kept after 1 gold page became unreachable to a remote caller, Postgres schema 347). Pages in the live brain changed over those three weeks, and the two arms were not run together on one snapshot, so no paired McNemar p-value or paired confidence interval is computed between them. The marginal 95% intervals overlap slightly on correctness for both Opus (65.0%–82.1% against 78.8%–93.8%) and `particle-1` (42.4%–62.0% against 58.5%–77.5%).
- **Judge check clears the pooled 40-label harness floor, not the per-model or 100-label three-family panel floor.** The pre-run judge check used the frozen phase 2 harness (40-label minimum, two labellers where `gpt-6-astra` is also one of its own labellers) and produced 54 pooled labels on `correct` and 52 on `correct_grounded` (33/32 for Opus and 21/20 for `particle-1`, so neither model individually reached 40 labels). That is also below our newer standard requiring at least 100 blind outputs labelled by a model panel of at least three distinct families outside the counted judge's family. No people labelled these `grep` outputs.
- **Paraphrase form and remote-accessible `default` pages only.** The baseline ran only the `paraphrase` form (not `exact`) and exported only remote-accessible `default`-source pages matching Arm B's remote visibility posture. Results on exact-wording queries, where lexical `grep` is strongest, were not measured here.
- **One brain, one 12-turn cap, one trial per task.** Both models shared the 12-turn budget from phase 2; `particle-1` ended without a submitted answer on 43.9% of tasks (mean 9.8 turns), and the aggregate scorecard does not split how many of those stops hit the 12-turn cap versus other non-answer endings.

## Reproduce and inspect

- **Redacted public scorecards.** [Markdown](2026-12-01-live-recall-grep-baseline/scorecard.md) and [JSON](2026-12-01-live-recall-grep-baseline/scorecard.json), produced from the host's audited scorecard via [redact-scorecard.ts](../../eval/runner/live-recall/redact-scorecard.ts). Cap fields, run cost totals, per-cell spend, private export counts/sizes/hashes and internal box labels are removed; answer cost per correct answer and `export_deleted: true` are kept, and the public JSON passes `validateTaskScorecard`. Task text, answers, exported Markdown and raw run logs stay private on the owner's host.
- **Run procedure.** [RUN-KIT.md](live-recall/RUN-KIT.md#phase-2) documents the phase 2 and `grep`+`read` commands and custody checks.
- **Keyless fixture control.** CI runs the same `grep`+`read` export, tool loop, redactor and multi-step judge-check tests keylessly on the public [live-recall-v1 fixture](../../eval/data/live-recall-v1/README.md) via `test/eval/live-recall-grep.test.ts`.

## Not verified

- A same-snapshot paired run of Arm B beside `grep`+`read` on `gbrain v0.60.791.0`.
- `grep`+`read` performance on the `exact` question form or with a turn limit above 12.
- A 100-item three-family model-panel check or human audit of the `grep`+`read` outputs.
- Per-task-type accuracy breakdown, which the aggregate scorecard does not split out.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
