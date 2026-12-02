# Paragraph citations, full-mode refresh, and starter-surface entity views: results on gbrain v0.60.793.0

- **We learned that paragraph-level citations and `mode: 'full'` refresh on gbrain `v0.60.793.0` (`e463caf1`) close the two biggest pinned-question gaps from `v0.60.769.0`, without slowing writes. You should stay on `v0.60.793.0+` for standing questions and keep `mode: 'full'` enabled.** On 240 unseen keyless questions (960 sentences, seeds 31 to 40), contradiction sentence-flag recall jumped from 0 of 60 (0%) on `v0.60.769.0` to **60 of 60 (100.0%)**, unrelated edits on cited pages dropped from 90 of 120 false flags (75.0%) to **0 of 120 (0.0%)**, and overall sentence flagging reached **150 of 150 true positives, 0 false positives, 0 false negatives, and 810 true negatives** under both `--citation all` and `--citation one`. Measured write-path overhead stayed inside the 5% bar at **-3.41% median**, **+3.35% p95**, and **-0.01% database size** against `v0.60.792.0`.
- **We learned that `particle-1` matches `claude-opus-5-5` on standing-question refreshes at 0.057x the model answer cost per correct answer (about 18x cheaper). You should use `particle-1` as the low-cost default for standing-question refreshes, or `claude-opus-5-5` / `gemini-4-neon` when you want frontier headroom.** Across 960 counted questions (240 per model on seeds 31 to 40, checked by a model panel, not people), `claude-opus-5-5` and `gemini-4-neon` each scored **240 of 240 (100.0%)**, `particle-1` scored **239 of 240 (99.6%)** (-0.4 percentage points vs Opus, 95% interval -1.3 to 0.0, Holm `p = 1.0`, non-inferior well inside the 10-point margin; its sole miss was a one-character CEO spelling typo on seed 36), and all four models finished with **0 of 1,920 output-cap truncations** at gbrain's 8,192-token default cap and **0 errors**.
- **We learned where three real caveats remain, and you should not generalize past what was counted.** First, adding any unrelated new page still triggers `new_evidence_since_watermark` across all 23 other pinned questions in the world (`spillover_per_change = 23.0`), causing 150 total refreshes across the 30 unrelated new-page trials under the scheduler's 5-per-run cap (unchanged from `v0.60.769.0`). Second, `gpt-6.2-sol` scored **226 of 240 (94.2%)** on the frozen primary judge labels (-5.8 points vs Opus, 95% interval -8.8 to -2.9, Holm `p = 0.00037`), but raw-row inspection shows all 14 misses are `claude-opus-5-5` judge flips on identical three-sentence omissions of a removed chief executive (30 of 30 deterministic rule-correct, mirroring the same judge's 6 flips on `v0.60.769.0`); on contradictions, `gpt-6.2-sol` did disclose both conflicting values less often (**43.3%** vs **98.3% to 100.0%** for Opus, Neon, and Particle). Third, **Track 2 (starter-surface `find_conflicts` and `entity_timeline`) halted after pilot seed 201 with zero counted seeds run** because the baseline still exceeded the preregistered 75% headroom ceiling after the single allowed ceiling raise (13 of 16, 81.25% across all four models; 10 of 12, 83.3% across the three frontier models). Track 2 is reported below strictly as an exploratory halted-pilot diagnostic, not a counted result.

Settled call: keep paragraph-level citations and `mode: 'full'` pinned-question refresh shipped on `v0.60.793.0+`, recommend `particle-1` as the low-cost default for standing-question refreshes (non-inferior to `claude-opus-5-5` at 0.057x model answer cost per correct answer), and halt Track 2 without launching a counted wave after baseline accuracy stayed above 75% on the single allowed ceiling raise.

This is the results report for the [December 1 preregistration](2026-12-01-b1-citations-entity-views-preregistration.md) (including Amendment A1). Every counted number below measures gbrain `v0.60.793.0` (`e463caf114003cae24ad9570b7064a32a6934c31`) on synthetic, fictional-company worlds from public generators on unseen seeds 31 to 40, with Track 3 comparing `v0.60.793.0` against `v0.60.792.0` (`0bb8750487f81e286605e33eaf71293aea10910f`).

## Settled decisions

- **Keep paragraph citations and `mode: 'full'` pinned-question refresh shipped on `v0.60.793.0+`.** Track 1A cleared the >= 50% contradiction recall bar at **100.0% (60 of 60)** with **0.0%** unrelated-edit false flags, Track 1B stayed at **0.0%** output-cap truncation (bar <= 5%), and Track 3 stayed under the 5% write-overhead bar (**-3.41%** median, **+3.35%** p95).
- **Recommend `particle-1` as the low-cost default for standing-question refreshes.** `particle-1` cleared the non-inferiority bar against `claude-opus-5-5` (-0.4 points, 95% interval -1.3 to 0.0, lower bound well above -10 points) at **0.057x** Opus's model-only answer cost per correct answer, while matching Opus and Gemini 4 Neon on contradiction disclosure (98.3%).
- **Halt Track 2 without launching a counted wave.** After Amendment A1's single allowed baseline ceiling raise (`b1-audit-gen/2`), frontier baseline accuracy on seed 201 remained above the 75% headroom gate (83.3% frontier; 81.25% all four models). We stopped per preregistered policy rather than raising the ceiling a second time. Reopen Track 2 only on a genuinely harder multi-hop/corpus task family where frontier baseline accuracy sits below 75% in Stage-0 smoke.

## Track 1B: Paid standing-question refresh across four models (counted)

Primary results across 240 unseen questions per model (seeds 31 to 40, 960 counted questions in all), graded by a cross-family judge under the preregistered `conflict-aware` rubric (which credits naming the newer value or explicitly disclosing both conflicting values on contradiction classes) alongside the frozen `single-answer` bridge rubric from `v0.60.769.0`. Every model's judge calibration was **checked by a model panel, not people** (see [Judge calibration](#judge-calibration-and-internal-mechanics)).

The primary pair (`claude-opus-5-5` and `particle-1`) leads the table, followed by `gemini-4-neon` and `gpt-6.2-sol`. Answer cost per correct answer counts only the model under test's pin and refresh calls at list token rates, normalized to `claude-opus-5-5 = 1.00` (excluding judge calls; ratios in [track1b-paid-counted.json](b1-citations-entity-views/track1b-paid-counted.json)).

| Model | Primary refreshed correct (of 240) | Paired difference vs `claude-opus-5-5` (95% CI, Holm p) | Contradiction both-values disclosed (of 60) | Secondary `single-answer` bridge (of 240) | Output-cap truncations (of 480) | Answer cost per correct answer, Opus = 1 |
|---|---:|---|---:|---:|---:|---:|
| `claude-opus-5-5` | 240 (100.0%) | reference | 60 (100.0%) | 221 (92.1%) | 0 (0.0%) | 1.00 |
| `particle-1` | 239 (99.6%) | -0.4 pp (-1.3 to 0.0; Holm p = 1.0; non-inferior) | 59 (98.3%) | 195 (81.3%) | 0 (0.0%) | 0.057 |
| `gemini-4-neon` | 240 (100.0%) | 0.0 pp (0.0 to 0.0; Holm p = 1.0; non-inferior) | 59 (98.3%) | 206 (85.8%) | 0 (0.0%) | 1.17 |
| `gpt-6.2-sol` | 226 (94.2%) | -5.8 pp (-8.8 to -2.9; Holm p = 0.00037; see judge note) | 26 (43.3%) | 233 (97.1%) | 0 (0.0%) | 0.38 |

Every one of the 960 refreshes published cleanly (120 `full` and 120 `incremental` per model), with zero provider errors, zero safety stops, zero judge errors, and zero output-cap truncations at gbrain's 8,192-token default cap. First answers before mutations were 240 of 240 for `claude-opus-5-5` and `gemini-4-neon`, 239 of 240 for `gpt-6.2-sol`, and 238 of 240 for `particle-1`.

### Breakdown by change class (30 questions per class)

| Change class | Refresh mode | `claude-opus-5-5` | `particle-1` | `gemini-4-neon` | `gpt-6.2-sol` |
|---|---|---:|---:|---:|---:|
| `edit_claim_page` | `incremental` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| `edit_claim_fact` | `full` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| `remove_source_page` | `full` | 30 / 30 | 30 / 30 | 30 / 30 | 16 / 30 (30 / 30 rule; see note) |
| `contradict_new_page` | `full` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| `contradict_existing_page` | `full` | 30 / 30 | 29 / 30 | 30 / 30 | 30 / 30 |
| `unrelated_edit_cited_page` | `incremental` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| `unrelated_edit_uncited_page` | `incremental` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| `unrelated_new_page` | `incremental` | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |

### What the dual rubric and raw rows show

- **`mode: 'full'` delivers both disagreeing sources, and three of four models disclose the conflict almost every time.** On `v0.60.793.0`, every contradiction refresh ran in `mode: 'full'` (60 of 60 per model, vs 0 of 60 in `v0.60.769.0`). `claude-opus-5-5` disclosed both conflicting cities on **60 of 60 (100.0%)** contradiction refreshes, `particle-1` and `gemini-4-neon` each disclosed both on **59 of 60 (98.3%)**, and `gpt-6.2-sol` disclosed both on **26 of 60 (43.3%)** while silently resolving to the newer city on the other 34. That behavioral split explains the inverted secondary `single-answer` bridge scores: because the legacy `single-answer` rubric penalizes citing an older city beside the newer one, `particle-1` scored 0 of 30 on `contradict_new_page` under `single-answer` precisely because it faithfully disclosed both sources every time, while `gpt-6.2-sol` scored 97.1% overall under `single-answer` because it hid more than half the conflicts.
- **`particle-1`'s sole counted miss (seed 36, `companies/drazi`, `contradict_existing_page`) is a genuine one-character typo.** It properly disclosed both conflicting cities (`Fetrathford` and `Brabrunford`) and got the flagship product and founding year right, but spelled CEO `Fibil Gredind` as `Fibili Gredind`. Both `gpt-6.2-astra` and the deterministic rule oracle flagged the CEO claim.
- **Judge note for `gpt-6.2-sol`'s 14 `remove_source_page` misses.** After the chief executive's page was deleted, all four models omitted the chief executive cleanly on all 120 deleted-source questions (30 each), never once leaking the removed name. `openai:gpt-6.2-astra` graded all 90 of those identical three-sentence omissions from `claude-opus-5-5`, `gemini-4-neon`, and `particle-1` as correct. `anthropic:claude-opus-5-5`, judging `gpt-6.2-sol`, graded 16 of its 30 identical omissions `ceo: "correct"` and 14 of them `ceo: "missing"` under the primary `conflict-aware` rubric (and 3 of 30 `ceo: "missing"` under the secondary `single-answer` rubric), even though both rubrics specify that a removed claim is correct when not asserted. These 14 rows are the **only** disagreements between a judge and deterministic rules across all 960 counted questions (Sol deterministic rule score: 220 of 220 unambiguous, 0 rule failures; 446 of 460 agree = 97.0%, 445 both-correct, 1 both-wrong, 14 rule-only; live kappa is 0.121 because nearly every label is positive). The same judge had already shown 5 primary and 3 secondary `rule_only` disagreements on `gpt-6.2-sol` during pre-launch calibration (see [Judge calibration](#judge-calibration-and-internal-mechanics)). The preregistered primary score keeps the judge's labels untouched (226 of 240), matching the exact policy established in [v0.60.769.0 pinned-questions results](pinned-questions-results.md) where the same judge showed the same artifact on 6 of 30 deleted-source rows.

## Track 1A: Keyless staleness flags and refresh scheduling (counted)

On unseen counted seeds 31 to 40 (240 questions, 960 sentences, 0 errors, scripted oracle, zero network calls), `v0.60.793.0` achieved identical exact flagging under both `--citation all` and `--citation one`:

| Metric | `v0.60.769.0` (seeds 11 to 20) | `v0.60.793.0` (seeds 31 to 40, `--citation all` & `one`) | Change |
|---|---:|---:|---|
| Contradiction sentence-flag recall | 0 / 60 (0.0%) | **60 / 60 (100.0%)** (95% CI 1.00 to 1.00) | +100.0 pp (target >= 50%) |
| Documented edit/delete sentence-flag recall | 90 / 90 (100.0%) | **90 / 90 (100.0%)** (95% CI 1.00 to 1.00) | unchanged |
| Unrelated edit on cited page false flags | 90 / 120 (75.0%) | **0 / 120 (0.0%)** (95% CI 0.00 to 0.00) | -75.0 pp |
| Overall sentence-flag precision / recall / F1 | 0.300 / 0.600 / 0.400 | **1.000 / 1.000 / 1.000** (150 TP, 0 FP, 0 FN, 810 TN) | clean sweep |
| Contradiction in existing note scheduled | 0 / 30 (0.0%) | **30 / 30 (100.0%)** | fixed |
| Unrelated new page question-level spillover | 23.0 other Qs / change | **23.0 other Qs / change** (150 scheduler-capped refreshes) | **still open** |

**What remains open in Track 1A:** Sentence-level flagging is now exact (0 false flags across 810 unchanged sentences), and editing an unrelated paragraph on a cited page no longer triggers a refresh at all (0 of 30). However, writing any brand-new page (`unrelated_new_page` or `contradict_new_page`) still fires question-level `new_evidence_since_watermark` across all 23 other pinned questions in the brain (`spillover_per_change = 23.0`), producing 150 total refreshes across the 30 unrelated new-page trials under the scheduler's 5-per-run cap (matching `v0.60.769.0`). Scoping `new_evidence_since_watermark` by entity or linked scope remains an open efficiency improvement for gbrain.

## Track 3: Keyless write-cost overhead (counted)

Comparing `v0.60.793.0` (`e463caf1`) against `v0.60.792.0` (`0bb87504`) over 5 interleaved ABBA repeats across 10 full worlds (7 `b1-audit-gen/1` worlds at 289 pages each generated at commit `72627b5f2` before Amendment A1 upgraded `b1-audit-gen` to v2, plus 3 `pinned-questions-gen/1` worlds, 0 blocked outbound fetches, embeddings disabled, [track3-write-overhead.json](b1-citations-entity-views/track3-write-overhead.json)):

| Metric | `v0.60.792.0` baseline | `v0.60.793.0` treatment | Overhead delta | Preregistered bar |
|---|---:|---:|---:|---|
| Combined ingest median latency | 128,828 ms | 124,436 ms | **-3.41%** | < +5.0% (PASS) |
| Combined ingest p95 latency | 132,733 ms | 137,177 ms | **+3.35%** | < +5.0% (PASS) |
| Entity-audit worlds median delta | — | — | **-5.33%** | < +5.0% (PASS) |
| Pinned-questions worlds median delta | — | — | **-4.12%** | < +5.0% (PASS) |
| Median PGLite database size | 109.71 MB | 109.69 MB | **-0.01%** | report-only |
| Blocked outbound network fetches | 0 | 0 | **0** | 0 (PASS) |

## Track 2: Starter-surface entity views (halted pilot diagnostic — NOT a counted result)

> **Important scope notice:** Track 2 **never entered counted evaluation**. Zero counted seeds (1001 to 1040) were run. The numbers below come from a single pilot seed (`seed = 201`, 4 tasks per model per arm = 16 paired tasks across four models) and are reported strictly as an **exploratory halted-pilot diagnostic**, not as a published counted benchmark score.

**Why Track 2 halted:** On the initial corpus (`b1-audit-gen/1`), `baseline-792-starter` hit a 12 of 12 (100.0%) ceiling on frontier seed 201 because conflict updates and milestones lived in telltale `notes/<slug>-*` slugs surfaced directly by `get_backlinks`. Under the single allowed baseline ceiling raise (Amendment A1, `b1-audit-gen/2`), we kept all 6 entity pages intact so baseline tasks stayed fairly solvable and replaced all `notes/*` files with 52 uniform `logs/<slug>-2025-w01..w52` operations logs per entity (318 pages per world). On `b1-audit-gen/2` seed 201, frontier baseline accuracy stayed at **10 of 12 (83.3%)** — still above the preregistered `< 75%` baseline headroom threshold (13 of 16, **81.25%** including `particle-1`). Following policy (one ceiling raise maximum; halt instead of tuning a benchmark until it breaks), we stopped Track 2 after seed 201.

**What the halted seed-201 diagnostic showed (`b1-audit-gen/2`, 4 tasks/arm/model, [track2-halted-pilot-seed201.json](b1-citations-entity-views/track2-halted-pilot-seed201.json)):**

| Model | Baseline pass (of 4) | Treatment pass (of 4) | Unforced Turn-1 view activation | Mean turns (baseline -> treatment) | Relative total cost (treatment vs baseline) | Relative cost/correct (treatment vs baseline) | Retracted leaks |
|---|---:|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | 4 / 4 (100%) | 4 / 4 (100%) | 4 / 4 (100%) | 5.25 -> 4.00 (-1.25) | -59.5% | -59.5% | 0 |
| `particle-1` | 3 / 4 (75%) | 4 / 4 (100%) | 3 / 4 (75%) | 7.00 -> 4.75 (-2.25) | -26.9% | -45.2% | 0 |
| `gemini-4-neon` | 4 / 4 (100%) | 4 / 4 (100%) | 4 / 4 (100%) | 6.75 -> 5.25 (-1.50) | -34.0% | -34.0% | 0 |
| `gpt-6.2-sol` | 2 / 4 (50%) | 4 / 4 (100%) | 3 / 4 (75%) | 8.25 -> 3.25 (-5.00) | -56.9% | -78.4% | 0 |
| **Pooled (diagnostic only)** | **13 / 16 (81.3%)** | **16 / 16 (100%)** | **14 / 16 (87.5%)** | **6.81 -> 4.31 (-2.50)** | **-26.9% to -59.5%** | **-34.0% to -78.4%** | **0** |

The behavioral mechanism on seed 201 was consistent across all four models: `claude-opus-5-5` and `gemini-4-neon` brute-forced 52 uniform weekly logs with broad multi-call sweeps (25 to 33 tool calls per task on Neon) to stay at 4 of 4 on baseline, whereas `gpt-6.2-sol` (missed buried milestones `AT1` and `AT2` at the 9-turn cap) and `particle-1` (missed `AT1` at the 9-turn cap) ran out of turns without `entity_timeline`. Exposing `find_conflicts` and `entity_timeline` on `--surface starter` gave **87.5% (14 of 16)** unforced Turn-1 activation, **0** retracted-fact leaks across all 32 runs, **16 of 16** task completion, and **27% to 60%** lower per-task token cost across every model. These are exploratory single-seed signals only and should not be cited as counted accuracy lift.

## Judge calibration and internal mechanics

Every Track 1B judge was calibrated **before** any counted seed launched, using unseen calibration seeds 25 to 28 (96 questions per model), primary (`conflict-aware`) and secondary (`single-answer`) stale probes, and an independent three-family blind model panel (1.0 vote weight per provider family; Google split 0.5 `gemini-4-neon` + 0.5 `gemini-4-carbon`; judge family always excluded; xAI `grok-4.7` seated at 1.0 whenever exclusions left fewer than three families). **All model-panel calibration labels were checked by a model panel, not people.**

| Model under test | Cross-family judge | Primary rule + stale-probe kappa (n) | Secondary bridge kappa (n) | 3-family blind model panel voters (judge excluded) | Panel decided / `cant_tell` | Panel kappa |
|---|---|---:|---:|---|---:|---:|
| `claude-opus-5-5` | `openai:gpt-6.2-astra` | 1.000 (250) | 1.000 (132) | `gemini-4-neon` (0.5), `gemini-4-carbon` (0.5), `claude-opus-5-5` (1.0), `grok-4.7` (1.0) | 120 / 0 (0.0%) | **1.000** |
| `particle-1` | `openai:gpt-6.2-astra` | 1.000 (242) | 1.000 (132) | `gemini-4-neon` (0.5), `gemini-4-carbon` (0.5), `claude-opus-5-5` (1.0), `grok-4.7` (1.0) | 120 / 0 (0.0%) | **1.000** |
| `gemini-4-neon` | `openai:gpt-6.2-astra` | 1.000 (247) | 1.000 (132) | `gemini-4-neon` (0.5), `gemini-4-carbon` (0.5), `claude-opus-5-5` (1.0), `grok-4.7` (1.0) | 120 / 0 (0.0%) | **1.000** |
| `gpt-6.2-sol` | `anthropic:claude-opus-5-5` | 0.946 (241; 5 rule-only) | 0.957 (143; 3 rule-only) | `gemini-4-neon` (0.5), `gemini-4-carbon` (0.5), `gpt-6.2-astra` (1.0), `grok-4.7` (1.0) | 120 / 0 (0.0%) | **1.000** |

Every arm passed the preregistered half-N interim look (seeds 31 to 35, 0 truncations, 0 errors, verified before passing `--continue-after-interim`) before running seeds 36 to 40. Frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) ran at branch commit `84fa0cd5b487`; `particle-1` ran in its own isolated window at `4f4fcb3fba72` after adding validated `--judge-estimate-from` preflight sizing and fixing `staleProbesMain`'s window-isolation check (zero change to grading, prompts, worlds, or gbrain `v0.60.793.0`).

### Result files

| Artifact | Scope | File |
|---|---|---|
| Track 1A keyless (`--citation all`) | Counted seeds 31 to 40, 240 Q | [track1a-keyless-citation-all.json](b1-citations-entity-views/track1a-keyless-citation-all.json) |
| Track 1A keyless (`--citation one`) | Counted seeds 31 to 40, 240 Q | [track1a-keyless-citation-one.json](b1-citations-entity-views/track1a-keyless-citation-one.json) |
| Track 1B paid summary (all 4 models) | Counted seeds 31 to 40, 960 Q | [track1b-paid-counted.json](b1-citations-entity-views/track1b-paid-counted.json) |
| Track 1B paid per-question rows | 960 slim rows (NDJSON) | [records/track1b-paid-counted-rows.ndjson](b1-citations-entity-views/records/track1b-paid-counted-rows.ndjson) |
| Track 1B judge-check, stale probes & R138 panel | Calibration seeds 25 to 28 | [track1b-paid-judge-check.json](b1-citations-entity-views/track1b-paid-judge-check.json) |
| Track 3 keyless write-cost overhead | 5 ABBA repeats, `v0.60.793.0` vs `v0.60.792.0` | [track3-write-overhead.json](b1-citations-entity-views/track3-write-overhead.json) |
| Track 2 halted-pilot diagnostic | Exploratory seed 201 only (not counted) | [track2-halted-pilot-seed201.json](b1-citations-entity-views/track2-halted-pilot-seed201.json) |
| Source receipt SHA-256 manifest | Digests of all 19 full source receipts | [manifest.json](b1-citations-entity-views/manifest.json) |

### Reproduce keyless checks

```bash
bun eval/runner/b1-entity-audit.ts --verify-commitments
bun eval/runner/pinned-questions.ts --seeds 31,32,33,34,35,36,37,38,39,40 --citation all --output eval/reports/b1-track1a-all
bun eval/runner/pinned-questions.ts --seeds 31,32,33,34,35,36,37,38,39,40 --citation one --output eval/reports/b1-track1a-one
```

To reproduce Track 3's exact `b1-audit-gen/1` write-overhead corpus (`corpus_sha256` in [track3-write-overhead.json](b1-citations-entity-views/track3-write-overhead.json)), check out commit `72627b5f2` (before Amendment A1 upgraded `b1-audit-gen` to v2).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
