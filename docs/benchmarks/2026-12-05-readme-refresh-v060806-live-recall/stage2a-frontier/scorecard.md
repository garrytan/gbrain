# Live recall phase 2 task scorecard

Public copy: the run's cap, its cost totals and each cell's spend are removed by `eval/runner/live-recall/redact-scorecard.ts`; each cell's answer cost per correct answer is kept.

Status: complete. gbrain 0.60.806.0 at 754180980e9f52ea57515e923d8985d6f5aa9bf4, barrier no_write_privilege, runner 2b6ea4e84623e41b311e298aa99ae241fb09c70d.

Tasks: 98 kept at run (99 frozen, 1 dropped at the freeze as unreachable to a remote caller, 1 lost since), in 86 gold clusters (11 hold tasks that share a gold page, sizes 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2). Intervals and p-values treat each gold cluster as one unit.

## Primary models, paraphrase form

| Arm | Model | Correct % (95% CI) | Correct and grounded % | Answer cost per correct |
|---|---|---|---|---|
| A | claude-opus-5-5 | 14.3 (7.8–21.6), n=98 | n/a | $0.0608 |
| B | claude-opus-5-5 | 86.7 (80.2–92.8), n=98 | 76.5 (68.6–84.2), n=98 | $0.1296 |
| grep | claude-opus-5-5 | 77.3 (69.4–85.0), n=97 | 63.9 (54.5–73.4), n=97 | $0.1939 |

## Primary comparisons (paraphrase form, Holm over four)

| Comparison | Pairs | A | B | B − A (95% CI) | Reading | Tasks worse | Exact p (gold clusters) | Holm p | Observed MDE |
|---|---|---|---|---|---|---|---|---|---|
| p1_b_vs_a_opus | 98 | 14.3 | 86.7 | 72.5 (63.9 to 80.4) | B above A | 0 | 0 | 0 | 11.9 |

## Original tasks against replacement tasks (descriptive)

Original tasks (kept from the first task file): 36 tasks (identifier 12, error_string 19, time_window 2, cross_source 0, topic 3).
Replacement tasks (written after the first freeze): 62 tasks (identifier 6, error_string 1, time_window 18, cross_source 20, topic 17).

The four primaries on each group alone, unadjusted and without Holm: descriptive only, never a verdict.

| Comparison | Tasks | Pairs | A | B | B − A (95% CI) | Reading |
|---|---|---|---|---|---|---|
| p1_b_vs_a_opus (original) | 36 | 36 | 11.1 | 86.1 | 75.0 (60.0 to 88.6) | B above A |
| p1_b_vs_a_particle (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_opus (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_opus (replacement) | 62 | 62 | 16.1 | 87.1 | 71.0 (60.6 to 81.0) | B above A |
| p1_b_vs_a_particle (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_opus (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |

## Every cell

| Form | Arm | Model | Counted | Excluded | Correct % | Grounded % | Abstained % | Confidently wrong % | Gold seen / opened / cited |
|---|---|---|---|---|---|---|---|---|---|
| paraphrase | A | claude-opus-5-5 | 98 | 0 | 14.3 | n/a | 81.6 | 4.1 | n/a / n/a / n/a |
| paraphrase | A | gpt-6.2-sol | 98 | 0 | 10.2 | n/a | 79.6 | 10.2 | n/a / n/a / n/a |
| paraphrase | A | gemini-4-neon | 98 | 0 | 8.2 | n/a | 87.8 | 4.1 | n/a / n/a / n/a |
| paraphrase | B | claude-opus-5-5 | 98 | 0 | 86.7 | 76.5 | 2.0 | 10.2 | 87.8 / 22.4 / 80.6 |
| paraphrase | B | gpt-6.2-sol | 98 (1 model errors) | 0 | 67.3 | 61.2 | 0.0 | 27.6 | 89.8 / 44.9 / 66.3 |
| paraphrase | B | gemini-4-neon | 98 | 0 | 80.6 | 68.4 | 0.0 | 15.3 | 93.9 / 83.7 / 81.6 |
| paraphrase | grep | claude-opus-5-5 | 97 | judge_error 1 | 77.3 | 63.9 | 0.0 | 13.4 | n/a / n/a / 75.5 |
| paraphrase | grep | gpt-6.2-sol | 98 | 0 | 74.5 | 65.3 | 0.0 | 25.5 | n/a / n/a / 69.4 |
| paraphrase | grep | gemini-4-neon | 98 | 0 | 75.5 | 67.3 | 0.0 | 10.2 | n/a / n/a / 71.4 |

## Descriptive comparisons

| Comparison | Pairs | B − A (95% CI) | Reading | Tasks worse | p |
|---|---|---|---|---|---|
| b_vs_a_correct_paraphrase_opus (a primary: read it above, with Holm) | 98 | 72.5 (63.9 to 80.4) | B above A | 0 | 0 |
| b_vs_grep_correct_paraphrase_opus | 97 | 9.3 (2.1 to 16.9) | B above grep | 4 | 0.0352 |
| b_vs_grep_correct_grounded_paraphrase_opus | 97 | 12.4 (4.2 to 20.9) | B above grep | 6 | 0.0118 |
| grep_vs_a_correct_paraphrase_opus | 97 | 62.9 (53.0 to 72.2) | grep above A | 1 | 0 |
| b_vs_a_correct_paraphrase_sol62 | 98 | 57.1 (47.5 to 66.7) | B above A | 0 | 0 |
| b_vs_grep_correct_paraphrase_sol62 | 98 | -7.1 (-15.0 to 1.0) | no measurable difference | 11 | 0.1447 |
| b_vs_grep_correct_grounded_paraphrase_sol62 | 98 | -4.1 (-13.0 to 5.0) | no measurable difference | 12 | 0.5069 |
| grep_vs_a_correct_paraphrase_sol62 | 98 | 64.3 (54.8 to 73.5) | grep above A | 0 | 0 |
| b_vs_a_correct_paraphrase_neon | 98 | 72.5 (63.2 to 81.2) | B above A | 0 | 0 |
| b_vs_grep_correct_paraphrase_neon | 98 | 5.1 (-2.0 to 12.2) | no measurable difference | 5 | 0.2668 |
| b_vs_grep_correct_grounded_paraphrase_neon | 98 | 1.0 (-6.2 to 8.2) | no measurable difference | 8 | 1 |
| grep_vs_a_correct_paraphrase_neon | 98 | 67.3 (57.7 to 76.3) | grep above A | 1 | 0 |

## Judges

Second judge: not run. Owner audit: not run.

Judge versions: gemini-4-neon 289 rows, 0 truncated (gemini-4-neon); gpt-6.2-astra 561 rows, 0 truncated (gpt-6.2-astra).

Judge check before the run: deferred to R138 blind 3-family model panel (readme-refresh-v060806).

Custody: read-only verified at start true, at end true; guard refusals {"insert":2658,"other":1225,"telemetry_write":235,"set_session":1,"delete":1}; AI refusals {}; degraded stages {"keyword_arm_timeout":165,"safe_index_pending":1040,"projection_pending":1040,"vector_candidates_incomplete":43,"keyword_relaxed_carried":31,"keyword_count_unavailable":14,"keyword_candidates_incomplete":233,"keyword_arm_timeout_episodes":124}; grep export deleted true.
