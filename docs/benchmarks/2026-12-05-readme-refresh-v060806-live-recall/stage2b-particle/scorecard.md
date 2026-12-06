# Live recall phase 2 task scorecard

Public copy: the run's cap, its cost totals and each cell's spend are removed by `eval/runner/live-recall/redact-scorecard.ts`; each cell's answer cost per correct answer is kept.

Status: complete. gbrain 0.60.806.0 at 754180980e9f52ea57515e923d8985d6f5aa9bf4, barrier no_write_privilege, runner 2b6ea4e84623e41b311e298aa99ae241fb09c70d.

Tasks: 98 kept at run (99 frozen, 1 dropped at the freeze as unreachable to a remote caller, 1 lost since), in 86 gold clusters (11 hold tasks that share a gold page, sizes 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2). Intervals and p-values treat each gold cluster as one unit.

## Primary models, paraphrase form

| Arm | Model | Correct % (95% CI) | Correct and grounded % | Answer cost per correct |
|---|---|---|---|---|
| A | particle-1 | 10.2 (4.9–16.7), n=98 | n/a | $0.0073 |
| B | particle-1 | 64.3 (54.5–74.3), n=98 | 49.0 (38.8–59.1), n=98 | $0.0226 |
| grep | particle-1 | 48.0 (38.7–57.3), n=98 | 34.7 (25.3–44.3), n=98 | $0.0351 |

## Primary comparisons (paraphrase form, Holm over four)

| Comparison | Pairs | A | B | B − A (95% CI) | Reading | Tasks worse | Exact p (gold clusters) | Holm p | Observed MDE |
|---|---|---|---|---|---|---|---|---|---|
| p1_b_vs_a_particle | 98 | 10.2 | 64.3 | 54.1 (44.2 to 64.2) | B above A | 0 | 0 | 0 | 14.4 |

## Original tasks against replacement tasks (descriptive)

Original tasks (kept from the first task file): 36 tasks (identifier 12, error_string 19, time_window 2, cross_source 0, topic 3).
Replacement tasks (written after the first freeze): 62 tasks (identifier 6, error_string 1, time_window 18, cross_source 20, topic 17).

The four primaries on each group alone, unadjusted and without Holm: descriptive only, never a verdict.

| Comparison | Tasks | Pairs | A | B | B − A (95% CI) | Reading |
|---|---|---|---|---|---|---|
| p1_b_vs_a_opus (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_particle (original) | 36 | 36 | 5.6 | 72.2 | 66.7 (50.0 to 82.3) | B above A |
| p2_c_vs_b_opus (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_opus (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_particle (replacement) | 62 | 62 | 12.9 | 59.7 | 46.8 (34.3 to 59.3) | B above A |
| p2_c_vs_b_opus (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |

## Every cell

| Form | Arm | Model | Counted | Excluded | Correct % | Grounded % | Abstained % | Confidently wrong % | Gold seen / opened / cited |
|---|---|---|---|---|---|---|---|---|---|
| paraphrase | A | particle-1 | 98 | 0 | 10.2 | n/a | 87.8 | 2.0 | n/a / n/a / n/a |
| paraphrase | B | particle-1 | 98 | 0 | 64.3 | 49.0 | 0.0 | 16.3 | 86.7 / 68.4 / 65.3 |
| paraphrase | grep | particle-1 | 98 | 0 | 48.0 | 34.7 | 0.0 | 6.1 | n/a / n/a / 49.0 |

## Descriptive comparisons

| Comparison | Pairs | B − A (95% CI) | Reading | Tasks worse | p |
|---|---|---|---|---|---|
| b_vs_a_correct_paraphrase_particle (a primary: read it above, with Holm) | 98 | 54.1 (44.2 to 64.2) | B above A | 0 | 0 |
| b_vs_grep_correct_paraphrase_particle | 98 | 16.3 (5.0 to 28.0) | B above grep | 10 | 0.0131 |
| b_vs_grep_correct_grounded_paraphrase_particle | 98 | 14.3 (2.8 to 26.0) | B above grep | 10 | 0.0331 |
| grep_vs_a_correct_paraphrase_particle | 98 | 37.8 (28.0 to 47.5) | grep above A | 2 | 0 |

## Judges

Second judge: not run. Owner audit: not run.

Judge versions: gpt-6.2-astra 230 rows, 0 truncated (gpt-6.2-astra).

Judge check before the run: deferred to R138 blind 3-family model panel (readme-refresh-v060806).

Custody: read-only verified at start true, at end true; guard refusals {"insert":1468,"other":706,"telemetry_write":131,"set_session":1,"delete":3}; AI refusals {}; degraded stages {"keyword_arm_timeout":117,"safe_index_pending":682,"projection_pending":682,"keyword_candidates_incomplete":127,"vector_candidates_incomplete":13,"keyword_relaxed_carried":12,"keyword_count_unavailable":1,"keyword_arm_timeout_episodes":68}; grep export deleted true.
