# Live recall phase 2 task scorecard

Public copy: the run's cap, its cost totals and each cell's spend are removed by `eval/runner/live-recall/redact-scorecard.ts`; each cell's answer cost per correct answer is kept.

Status: complete. gbrain 0.60.791.0 at 13e70cb42366a43d1911a395679742c2de8dcbb7, barrier no_write_privilege, runner 650723de6cf0033afed8472ce3db9db67371bf89.

Tasks: 98 kept at run (99 frozen, 1 dropped at the freeze as unreachable to a remote caller, 1 lost since), in 86 gold clusters (11 hold tasks that share a gold page, sizes 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2). Intervals and p-values treat each gold cluster as one unit.

## Primary models, paraphrase form

| Arm | Model | Correct % (95% CI) | Correct and grounded % | Answer cost per correct |
|---|---|---|---|---|
| grep | claude-opus-5-5 | 73.5 (65.0–82.1), n=98 | 60.2 (50.0–70.5), n=98 | $0.1948 |
| grep | particle-1 | 52.0 (42.4–62.0), n=98 | 36.7 (27.3–46.9), n=98 | $0.0374 |

## Primary comparisons (paraphrase form, Holm over four)

| Comparison | Pairs | A | B | B − A (95% CI) | Reading | Tasks worse | Exact p (gold clusters) | Holm p | Observed MDE |
|---|---|---|---|---|---|---|---|---|---|

## Original tasks against replacement tasks (descriptive)

Original tasks (kept from the first task file): 36 tasks (identifier 12, error_string 19, time_window 2, cross_source 0, topic 3).
Replacement tasks (written after the first freeze): 62 tasks (identifier 6, error_string 1, time_window 18, cross_source 20, topic 17).

The four primaries on each group alone, unadjusted and without Holm: descriptive only, never a verdict.

| Comparison | Tasks | Pairs | A | B | B − A (95% CI) | Reading |
|---|---|---|---|---|---|---|
| p1_b_vs_a_opus (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_particle (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_opus (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (original) (untested) | 36 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_opus (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p1_b_vs_a_particle (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_opus (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |
| p2_c_vs_b_particle (replacement) (untested) | 62 | 0 | n/a | n/a | n/a | n/a |

## Every cell

| Form | Arm | Model | Counted | Excluded | Correct % | Grounded % | Abstained % | Confidently wrong % | Gold seen / opened / cited |
|---|---|---|---|---|---|---|---|---|---|
| paraphrase | grep | claude-opus-5-5 | 98 | 0 | 73.5 | 60.2 | 2.0 | 11.2 | n/a / n/a / 66.3 |
| paraphrase | grep | particle-1 | 98 | 0 | 52.0 | 36.7 | 0.0 | 4.1 | n/a / n/a / 45.9 |

## Descriptive comparisons

| Comparison | Pairs | B − A (95% CI) | Reading | Tasks worse | p |
|---|---|---|---|---|---|

## Judges

Second judge (claude-opus-5-5 on particle-1 rows of grep, paraphrase): 55 of 55 agree on correct, kappa 1. Owner audit: not run.

Judge versions: gpt-6-astra 140 rows, 0 truncated (gpt-6-astra); claude-opus-5-5 55 rows, 0 truncated (claude-opus-5-5).

Judge check before the run: passed. gpt-6-astra: correct kappa 1 on 54 labels (caught 5 of 5 bad, failed 0 of 49 good; labellers agree kappa 1), correct_grounded kappa 0.957 on 52 labels (caught 17 of 17 bad, failed 1 of 35 good; labellers agree kappa 0.9168).

Custody: read-only verified at start true, at end true; guard refusals {"insert":212}; AI refusals {}; grep export deleted true.
