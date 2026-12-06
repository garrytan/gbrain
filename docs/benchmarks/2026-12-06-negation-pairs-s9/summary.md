# S9 Conflict Cosine-Band Calibration & 50x2 Negation Minimal-Pairs Benchmark

## Takeaways

- **We learned that `gbrain` S9 contradiction detection needs per-model unbounded cosine floors (`max: null`), not an upper cosine cap.** On `voyage-4@1024`, explicit negations ("enables X" vs "does not enable X") sit at cosine **0.914-0.974** (median **0.943**), and on `text-embedding-3-large@1536` they sit at **0.810-0.938** (median **0.880**). Capping the upper bound at `0.75` (the external `[0.40, 0.75)` band) drops **100%** of explicit negations on both models (4.0% and 18.0% total recall); even a `0.95` cap (`[0.70, 0.95)`) drops **40%** of explicit negations on `voyage-4@1024` (80.0% total recall, 0.808 F2 vs 0.971 F2), and a `0.90` cap (`[0.65, 0.90)`) drops **24%** of explicit negations and **4%** of implicit contradictions on `text-embedding-3-large@1536` (86.0% total recall, 0.876 F2 vs 0.990 F2). **You should keep `max: null` on S9 and let S9's pair judge separate duplicates from superseding contradictions.**
- **We learned that `gbrain`'s shipped `[0.80, ∞)` floor misses implicit lexical-shift contradictions, and `voyage-4@1024` median cosines run +0.05 to +0.07 higher than `text-embedding-3-large@1536` on the contradiction and hard-distractor slices (+0.16 on all distractors).** Shipped `[0.80, ∞)` misses **28%** of implicit contradictions on `voyage-4@1024` (86.0% overall recall) and **76%** on `text-embedding-3-large@1536` (62.0% overall recall). **You should configure per-model S9 floors: `{ min: 0.70, max: null }` for `voyage-4@1024` (100.0% LIMIT-5 recall, 87.0% precision, 0.971 F2) and `{ min: 0.65, max: null }` for `text-embedding-3-large@1536` (100.0% LIMIT-5 recall, 95.2% precision, 0.990 F2), using `{ min: 0.65, max: null }` only as a high-recall fallback for uncalibrated embedders.** Because `max` is `null`, pinned `proposals-store.ts` (`LIMIT 5` then band check) is mathematically identical to SQL-pushed band filtering.
- **What hit ceiling:** On the pairwise negation retrieval ranking arm (100 polarity-explicit queries over 115 short passages, `pool_k = 20`, 100.0% pre-rerank coverage), both dense embedders already sit at **99.0%-100.0%** accuracy before reranking, matching `voyage:rerank-3-lite` (**99.0%** on both models, pair-clustered sign-flip `p = 1.0000`). Because the baseline is at ceiling, this synthetic corpus shows no statistically significant reranker lift on pairwise polarity ranking; the decision-bearing evidence is the S9 cosine-band calibration.

## Provenance

- **Measured build:** `gbrain v0.60.809.0` (commit `2006bf8fa90e10c44f173e8a0519f7d5f7966708`)
- **Dataset:** [eval/benchmarks/negation-pairs/dataset.json](../../../eval/benchmarks/negation-pairs/dataset.json) (`50` pairs = `25` explicit negations + `25` implicit contradictions, `15` domain-matched same-entity distractors, `115` corpus items, `100` pairwise decisions; SHA-256 `64f04f91082ac31ddc8e77009f7a2ce3e2a20b7853cb61618de9fb6fcac16c28`)
- **Live calibration invariants:** `publishable = true`, `pre_rerank_coverage_measured = true`, `reranker_calls_succeeded = 200`, `reranker_fallbacks_observed = 0`, `reranker_fail_open_aborted = false`
- **Run ID:** `negation-pairs-2026-12-06T21-39-03-634Z-acf0c6d5` (208 metered requests, 123,973 input tokens, 0 reservations charged on missing usage)
- **Raw runner report (per-question decisions & full S9 sweep):** [report.json](report.json) (SHA-256 `5499ac1bf3ecd6fe9d3598fcccfb984f9f6285a9340451d6aed3d70930852ee6`)
- **Public receipt (spend-redacted):** [receipt-public.json](receipt-public.json) (SHA-256 `3574a72580e5771f48e5069cf35f5098c06debf011753418c3f7655e6e971604`; raw unredacted receipt SHA-256 `21c2ede0cc83b269968debfd540d4ef10f2ffe34f4e43667687ba359ae4967ae` archived privately)
- **Summary calibration handoff (derived from `report.json`):** [calibration-results.json](calibration-results.json)

## S9 Conflict Band Calibration (`LIMIT 5` Same-Entity Selector)

Evaluated directly against pinned `gbrain` `src/core/ai/decide/proposals-store.ts:95-108` (`LIMIT 5` nearest same-entity active facts, then cosine-band check, counting every non-partner same-entity fact surviving into S9's judge as a false positive across all 100 directed sweeps). Every band row below recounts verbatim from [report.json](report.json).

### `voyage-4@1024`

| Band | Explicit Recall | Implicit Recall | LIMIT-5 Recall (Pinned / SQL-Band) | LIMIT-5 Non-Partner FPs | LIMIT-5 Precision | LIMIT-5 F2 | Hard-Distractor FPR |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Recommended F2: `[0.70, ∞)`** | **100.0%** | **100.0%** | **100.0% / 100.0%** | **15** | **87.0%** | **0.971** | **7.0%** |
| Recommended F1: `[0.75, ∞)` | 100.0% | 92.0% | 96.0% / 96.0% | 7 | 93.2% | 0.954 | 3.0% |
| Shared fallback `[0.65, ∞)` | 100.0% | 100.0% | 100.0% / 100.0% | 50 | 66.7% | 0.909 | 17.0% |
| Shipped `gbrain` `[0.80, ∞)` | 100.0% | 72.0% | 86.0% / 86.0% | 4 | 95.6% | 0.878 | 0.0% |
| Upper-capped `[0.70, 0.95)` | 60.0% | 100.0% | 80.0% / 80.0% | 15 | 84.2% | 0.808 | 7.0% |
| External `[0.40, 0.75)` | 0.0% | 8.0% | 4.0% / 4.0% | 373 | 1.1% | 0.026 | 96.0% |

### `text-embedding-3-large@1536`

| Band | Explicit Recall | Implicit Recall | LIMIT-5 Recall (Pinned / SQL-Band) | LIMIT-5 Non-Partner FPs | LIMIT-5 Precision | LIMIT-5 F2 | Hard-Distractor FPR |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Recommended F2 / F1: `[0.65, ∞)`** | **100.0%** | **100.0%** | **100.0% / 100.0%** | **5** | **95.2%** | **0.990** | **3.0%** |
| Upper-capped `[0.65, 0.95)` | 100.0% | 100.0% | 100.0% / 100.0% | 5 | 95.2% | 0.990 | 3.0% |
| Shared `[0.70, ∞)` | 100.0% | 84.0% | 92.0% / 92.0% | 3 | 96.8% | 0.929 | 1.0% |
| Upper-capped `[0.65, 0.90)` | 76.0% | 96.0% | 86.0% / 86.0% | 5 | 94.5% | 0.876 | 3.0% |
| Shipped `gbrain` `[0.80, ∞)` | 100.0% | 24.0% | 62.0% / 62.0% | 0 | 100.0% | 0.671 | 0.0% |
| External `[0.40, 0.75)` | 0.0% | 36.0% | 18.0% / 18.0% | 350 | 4.9% | 0.117 | 86.0% |

### Per-Model vs Shared Band Trade-off

Because `voyage-4@1024` median cosines sit **+0.05 to +0.07** higher than `text-embedding-3-large@1536` on the contradiction and hard-distractor slices (+0.063 explicit, +0.049 implicit, +0.068 all contradictions, +0.064 hard distractors; +0.161 on all distractors), a single shared band forces an avoidable loss on one model: sharing `[0.65, ∞)` triples non-partner false positives on `voyage-4@1024` (50 vs 15, precision 66.7% vs 87.0%), while sharing `[0.70, ∞)` drops `text-embedding-3-large@1536` implicit contradiction recall from 100.0% to 84.0%. Shipping per-model floors (`voyage-4@1024` -> `[0.70, ∞)`, `text-embedding-3-large@1536` -> `[0.65, ∞)`) achieves 100.0% recall on both models with high precision (87.0% and 95.2%).

## Empirical Cosine Distributions

Every distribution slice below recounts verbatim from [report.json](report.json).

### `voyage-4@1024`

| Slice | n | min | p10 | p25 | median | p75 | p90 | max |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `explicit_negation` | 25 | 0.914 | 0.923 | 0.933 | 0.943 | 0.955 | 0.965 | 0.974 |
| `implicit_contradiction` | 25 | 0.729 | 0.754 | 0.799 | 0.825 | 0.874 | 0.898 | 0.912 |
| `all_contradictions` | 50 | 0.729 | 0.785 | 0.827 | 0.913 | 0.942 | 0.963 | 0.974 |
| `hard_distractors` | 100 | 0.393 | 0.458 | 0.480 | 0.543 | 0.626 | 0.681 | 0.764 |
| `all_distractors` | 1500 | 0.157 | 0.269 | 0.313 | 0.370 | 0.432 | 0.495 | 0.764 |

### `text-embedding-3-large@1536`

| Slice | n | min | p10 | p25 | median | p75 | p90 | max |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `explicit_negation` | 25 | 0.810 | 0.844 | 0.859 | 0.880 | 0.894 | 0.926 | 0.938 |
| `implicit_contradiction` | 25 | 0.674 | 0.694 | 0.731 | 0.776 | 0.796 | 0.847 | 0.919 |
| `all_contradictions` | 50 | 0.674 | 0.731 | 0.777 | 0.845 | 0.887 | 0.912 | 0.938 |
| `hard_distractors` | 100 | 0.304 | 0.384 | 0.427 | 0.479 | 0.551 | 0.599 | 0.703 |
| `all_distractors` | 1500 | 0.004 | 0.124 | 0.163 | 0.209 | 0.261 | 0.337 | 0.703 |

## Pairwise Negation Ranking Accuracy (Ceiling Result)

Pre-rerank `pool_k = 20` coverage was frozen before any reranker call (**100.0%** both-in-pool on both embedders). Primary p-values use exact pair-clustered sign-flip tests across the 50 minimal-pair clusters.

| Embedding Model | Pre-Rerank Both-in-Pool@20 | Raw Cosine (ties) | BM25+Vector RRF (ties) | `voyage:rerank-3-lite` (ties) | Rerank vs Cosine (p_cluster / unadj McNemar) | Rerank vs RRF (p_cluster / unadj McNemar) |
|---|---:|---:|---:|---:|---:|---:|
| `voyage-4@1024` | 100.0% | 99.0% (0) | 99.0% (5) | 99.0% (0) | +0.0 pp (p=1.0000 / unadj 1.0000) | +0.0 pp (p=1.0000 / unadj 1.0000) |
| `text-embedding-3-large@1536` | 100.0% | 100.0% (0) | 100.0% (4) | 99.0% (0) | -1.0 pp (p=1.0000 / unadj 1.0000) | -1.0 pp (p=1.0000 / unadj 1.0000) |

Both embedders operate at ceiling (99%-100%) on these short, polarity-explicit synthetic queries, so the pairwise arm does not distinguish raw cosine, RRF, and `voyage:rerank-3-lite` (`p = 1.0000`). On `voyage-4@1024`, `rerank-3-lite` fixed the single cosine/RRF miss (`np-01-q-pos`) and missed one query (`np-15-q-pos`, target `0.922482` vs foil `0.922573`); on `text-embedding-3-large@1536`, cosine and RRF scored 100/100 and `rerank-3-lite` missed the same single query (`np-15-q-pos`).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
