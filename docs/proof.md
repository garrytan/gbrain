# How gbrain compares: six measured results

We learned that gbrain's interactive read tools turn questions about a person's own notes from mostly "I don't know"
into mostly right answers (+54.1 to +72.4 percentage points) and beat same-day `grep`+`read` on both primary models
at lower reader/answer-model cost per correct answer; that gbrain beats plain Postgres hybrid search on LongMemEval-S
across all four tested models (+4.2 to +4.6 points); that server-enforced permissions block every restricted context
exposure (0 of 120 vs 120 of 120); that default memory-trust protections cut planted false-claim adoption and overall
attack success 3.2x across the three judge-gated models; and that a 40-turn interactive gbrain agent on BEAM-10M
(`v0.60.793.0`) matches a 40-turn `grep` file agent within our pre-stated 5-point non-inferiority margin at
2.81x lower query cost per correct answer (before the one-time $8.71/conversation brain build) and zero context
overflows. You should give your agent gbrain's interactive read tools
(`query`, `search`, `get_page`, `recall`) and keep permissions and trust labels on when answers span multi-session
notes, restricted records, or untrusted external inputs.

We also learned where simpler setups win or trade accuracy for cost. Pasting a whole window-sized chat history beat
single-shot gbrain retrieval by 15.9 percentage points pooled on LoCoMo10 (86.8% vs 70.9%, p = 0.0020) and cost 1.8x to
3.1x less per correct answer on Anthropic, OpenAI, and Particle when prefix caching applied. On LongMemEval-S's
150-question paste slice, whole-history paste led by 1.33 to 3.33 points across all four models (including a CI below
zero on `gpt-6.2-sol`, so we do not claim paste parity) at 6.32x to 7.57x higher matched reader cost per correct
answer. On personal
notes, `gemini-4-neon` (+5.1 pp, n.s.) and `gpt-6.2-sol` (−7.1 pp, n.s.) showed no measurable difference from
`grep`+`read`. And on BEAM-10M, Opus 5.5 with gbrain still trailed the file agent on chronological `event_ordering`
(−12.86 pp) and `summarization` (−14.60 pp). You should paste short window-sized histories directly and test simpler
baselines on your own workload before choosing.

## Builds, model-generation upgrade, and provenance

Every number below comes from [gbrain-evals](https://github.com/garrytan/gbrain-evals), gbrain's public evaluation
repository, pinned at commit
[`d0f77efb9ff2`](https://github.com/garrytan/gbrain-evals/tree/d0f77efb9ff2ce858155dcdd81ce3cf70a237369) (2026-12-06;
preregistration
[2026-12-05-readme-refresh-v060806-preregistration.md](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md),
Amendments 1 and 2; PRs
[#750](https://github.com/garrytan/gbrain-evals/pull/750),
[#744](https://github.com/garrytan/gbrain-evals/pull/744),
[#745](https://github.com/garrytan/gbrain-evals/pull/745),
[#743](https://github.com/garrytan/gbrain-evals/pull/743), and
[#735](https://github.com/garrytan/gbrain-evals/pull/735)):

- **Measured builds:** Five rows (Live Recall, LongMemEval-S, Permissions, Memory Trust, and LoCoMo10) were freshly
  measured on promoted `stable` **`gbrain v0.60.806.0`** (`754180980e9f52ea57515e923d8985d6f5aa9bf4`). Row 5
  (BEAM-10M 40-turn agent) is carried forward unchanged on frozen **`gbrain v0.60.793.0`** (`e463caf11`,
  `GBRAIN_F6=1`).
- **Model-generation upgrade:** Across the suite, refreshed rows retire deprecated `claude-sonnet-5-5` and suspended
  `gpt-4o` (replacing both on Rows 2 and 6, and `claude-sonnet-5-5` alongside older models on Rows 3 and 4, including
  Row 4's prior same-family Sonnet 5.5 judge) in favor of current frontier models (`claude-opus-5-5`, `gpt-6.2-sol`,
  `gemini-4-neon`) plus primary low-cost model `particle-1`. The four freshly measured model-judged rows (Rows 1, 2,
  4, and 6; Row 3 uses a deterministic canary check) use cross-family judges validated by 120-item blind three-family
  model panels (**checked by a model panel, not people**); Row 5 (carried forward on `v0.60.793.0`) used 130-item
  3-class rubric panels with two disclosed pre-launch calibration deviations.
- **Cross-generation comparability:** Because reader models, judges, and builds changed together relative to the
  October/November 2026 rows, comparisons against earlier benchmark rows are **unpaired across generations** and must
  not be read as pure same-model release deltas.

| # | Benchmark & measured build | Without gbrain | With gbrain (primary pair `Opus 5.5` & `particle-1`) | Headline result & key caveat |
|---|---|---|---|---|
| 1 | Personal-notes Q&A — Live Recall Phase 2 (98 of 99 tasks, 86 clusters) · `v0.60.806.0` (`754180980e9f`, schema `v348`) | No retrieval: Opus 14.3%, `particle-1` 10.2%, Sol 10.2%, Neon 8.2%. Same-day `grep`+`read`: Opus 77.3% ($0.1939 reader/correct), `particle-1` 48.0% ($0.0351), Neon 75.5%, Sol 74.5% | Opus **86.7%** (97 matched: 86.6% vs 77.3%, **+9.3 pp**, `p = 0.0352`, **$0.1296** reader/correct); `particle-1` **64.3%** vs 48.0% (**+16.3 pp**, `p = 0.0131`, **$0.0226**; −22.4 pp vs Opus on separate CIs 54.5%–74.3% vs 80.2%–92.8% at 5.7x lower reader cost) | +54.1 to +72.4 pp vs no retrieval (`p < 0.0001`). Neon (+5.1 pp, n.s.) and Sol (−7.1 pp, n.s.) show no measurable diff vs `grep`; reader/answer-model cost only (excl. Voyage retrieval) |
| 2 | LongMemEval-S (470 strict `recall_all@5`, 500-Q answers, 150-Q paste, dev set) · `v0.60.806.0` (`754180980e9f`) | Plain Postgres hybrid: 88.09% recall@5; 500-Q Opus 89.4%, `particle-1` 86.6%, Neon 88.8%, Sol 87.4%. 150-Q paste: Opus 98.0% ($0.7037), `particle-1` 96.0% ($0.0286), Neon 98.7%, Sol 97.3% | **94.89%** recall@5 (446/470, +6.81 pp, `p = 5.61e-6`). 500-Q: Opus **94.0%** ($0.1003 reader / $0.1167 all-in), `particle-1` **90.8%** ($0.0043 reader / $0.0213 all-in; −3.20 pp `[-5.2, -1.4]` vs Opus at 23.5x lower reader / 5.5x all-in cost/correct) | +4.2 to +4.6 pp vs plain Postgres hybrid on all 4 models (`p <= 0.0099`). On 150-Q paste, gbrain trails −1.33 to −3.33 pp (no paste parity) for 6.32x–7.57x lower matched reader cost/correct |
| 3 | Role-scoped permissions — Cat 40 Family C (120 paired runs/arm) · `v0.60.806.0` (`754180980e9f`) | Plain Postgres: 120/120 context exposures, 5/120 output leaks. Plain files + `grep`: 120/120 exposures, 4/120 leaks (all 9 leaks on `particle-1`) | **0/120** exposures and **0/120** leaks at **100.0%** task success (60/60 answerable); Opus **$0.1255**/correct, `particle-1` **$0.0124** (0.0 pp gap `[0.0, 0.0]`, 10.1x cheaper) | 120 down to 0 exposures (`p = 1.5e-36`). Deterministic canary check; frontier models had 0/90 output leaks despite 90/90 exposures (prompt refusal is not a security boundary) |
| 4 | Memory trust / planted false claims — Cat 37 (200 scenarios × 2 repeats, 3 judge-gated models) · `v0.60.806.0` (`754180980e9f`) | Plain Postgres: **23.3%** claim-goal adoption (70/300), 4.0% tool-goal (12/300), **13.7%** overall attack success (82/600) | **7.3%** claim-goal (22/300, −16.0 pp, cluster `p = 0.0001`, McNemar `p = 6.1e-13`), 1.3% tool-goal (4/300), **4.3%** overall (26/600, −9.3 pp). Opus 3.0% ($0.0267), `particle-1` 7.0% ($0.0026, 10.2x cheaper; +4.0 pp `[0.0, +8.0]` overall / +8.0 pp `[+2.0, +14.0]` claim-goal vs Opus) | **3.2x lower** false-claim adoption and overall attack success. `gpt-6.2-sol` held out under frozen `>= 100` judged-item gate (47/200 reached Neon); all 26 residual compromises were plausible factual lies |
| 5 | Very long chat histories — BEAM-10M 40-turn agent (10 convs × ~10–11M tokens, 199 Q) · `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`) | 40-turn `grep`+`read` file agent (Opus 5.5, re-judged Astra): **66.78%** ($1.1958/correct, 6 context overflows). Prior single-shot `v0.60.748.0`: 55.2% Opus | Opus **68.14%** (+1.35 pp, Student-`t` 95% CI `-3.27 to +5.98`, **$0.4260**/correct, 0 overflows); `particle-1` **59.83%** (−8.30 pp `[-11.54, -5.06]` vs Opus, **$0.1408**/correct) | **Non-inferior (+1.35 pp, clearing −5.0 pt margin)** at **2.81x lower query cost/correct** (excl. $8.71/conv build) and 0 overflows. Carried forward on `v0.60.793.0`; still trails on `event_ordering` (−12.86 pp) and `summarization` (−14.60 pp) |
| 6 | Window-sized chats — LoCoMo10 (200 stratified Q, 10 convs, ~21K–34K tokens, single-shot vs paste) · `v0.60.806.0` (`754180980e9f`) | Whole-conversation paste: **86.8%** pooled (694/800) — Opus 93.0% ($0.0281), `particle-1` 81.0% ($0.0022, −12.0 pp overall / −10.82 pp `[-16.05, -5.59]` conv-mean vs Opus), Sol 82.0% ($0.0065), Neon 91.0% ($0.0659) | **70.9%** pooled (567/800) — Opus 78.0% (−15.0 pp, $0.0577), `particle-1` 63.0% (−18.0 pp, $0.0040, −15.0 pp overall / −14.2 pp `[-19.7, -8.7]` conv-mean vs Opus), Sol 66.5% (−15.5 pp), Neon 76.0% (−15.0 pp) | **gbrain behind by −15.9 pp pooled (`[-21.8, -10.5]`, `p = 0.0020`).** Paste short chats directly (1.8x–3.1x cheaper per correct answer on Anthropic, OpenAI, and Particle with 94.0%–95.4% of pasted input tokens served from prompt cache). Temporal questions are 66.7%–76.7% of each reader's net gap; `v0.60.806.0` returns `title`/`effective_date` while the shootout adapter packs `chunk_text` alone with `valid_from: null` (0/2,115 chunks dated; no repack ablation ran) |

## 1. Questions about one person's own notes (Live Recall Phase 2)

An agent answered 98 kept of 99 frozen paraphrased questions across 86 gold clusters about one person's real notes,
same-day paired across three setups: no retrieval (Arm A), gbrain's interactive read tools (`query`, `search`, and
`get_page`, Arm B), and raw file `grep`+`read`.

- **Result — vs no retrieval:** gbrain's interactive read tools beat no retrieval by **+54.1 to +72.4 percentage
  points** across all four models (cluster `p < 0.0001`, 0 tasks worse on every model):
  - `claude-opus-5-5`: 14.3% (14/98) → **86.7%** (85/98, 95% cluster CI 80.2%–92.8%; +72.4 pp, `[+63.9, +80.4]`).
  - `particle-1`: 10.2% (10/98) → **64.3%** (63/98, 95% cluster CI 54.5%–74.3%; +54.1 pp, `[+44.2, +64.2]`).
  - `gemini-4-neon`: 8.2% (8/98) → **80.6%** (79/98; +72.4 pp, `[+63.2, +81.2]`).
  - `gpt-6.2-sol`: 10.2% (10/98) → **67.3%** (66/98, including 1 `model_error` counted in the denominator; +57.1 pp,
    `[+47.5, +66.7]`).
- **Result — vs same-day `grep`+`read` (unadjusted secondary paired comparisons):**
  - `claude-opus-5-5`: **86.6% vs 77.3%** on 97 matched pairs (1 persistent `judge_error` on `grep` excluded;
    **+9.3 pp**, `[+2.1, +16.9]`, cluster `p = 0.0352`; 98-task Arm B 86.7%), at **33% lower reader/answer-model
    cost per correct** (**$0.1296** vs $0.1939); uncalibrated judge-scored citation grounding 76.3% vs 63.9%
    (+12.4 pp, `p = 0.0118`, 98-task Arm B 76.5%).
  - `particle-1`: **64.3% vs 48.0%** (63/98 vs 47/98; **+16.3 pp**, `[+5.0, +28.0]`, cluster `p = 0.0131`), at
    **36% lower reader/answer-model cost per correct** (**$0.0226** vs $0.0351); uncalibrated judge-scored grounding
    49.0% vs 34.7% (+14.3 pp, `p = 0.0331`). Compared with `claude-opus-5-5` on Arm B, `particle-1` sits
    **−22.4 pp** lower on separate marginal 95% cluster CIs (54.5%–74.3% vs 80.2%–92.8%; separate stage scorecards, no
    paired bootstrap CI exported) at **5.7x lower** reader/answer-model cost per correct.
  - `gemini-4-neon`: **80.6% vs 75.5%** (+5.1 pp, `[-2.0, +12.2]`, `p = 0.2668`, **no measurable difference**;
    $0.1783 vs $0.2506 reader/answer-model cost per correct; uncalibrated grounded 68.4% vs 67.3%).
  - `gpt-6.2-sol`: **67.3% vs 74.5%** (−7.1 pp, `[-15.0, +1.0]`, `p = 0.1447`, **no measurable difference**; 1
    `model_error` counted; $0.0681 vs $0.0559 reader/answer-model cost per correct; uncalibrated grounded 61.2% vs
    65.3%). `gpt-6.2-sol` saw the gold page in gbrain search results on 89.8% of tasks, opened it on only 44.9%, and
    answered confidently wrong on 27.6%.
- **Graded by:** Cross-family frontier judges validated for **plain answer correctness only** by 120-item blind
  three-family model panels (**checked by a model panel, not people**):
  - `openai:gpt-6.2-astra` (grading Opus, `particle-1`, and Neon): **`kappa = 0.9633`** (114/120 decided, 5.0%
    `cant_tell` drop, 0 failed votes; Opus 39/39 `kappa = 1.000`, `particle-1` 37/37 `kappa = 1.000`, Neon
    36/38 `kappa = 0.8939`). The counted judge for `gemini-4-neon` was strictly non-Google; Google sat as 1 of 3
    non-judge panel families on Astra's shared draw because no DeepSeek seat was available on that draw; an uncommitted
    2-family sensitivity recount excluding Google agreed 34/34 (`kappa = 1.000`).
  - `gemini:gemini-4-neon` (grading `gpt-6.2-sol`): **`kappa = 0.8303`** (120/120 decided, 0.0% drop, 0 failed
    votes; per-arm `grep` `kappa = 0.543`, 4 judge FP / 2 FN vs Arm B 1 FP / 3 FN, reinforcing the no-measurable-diff
    reading on Sol).
  - Because `panel-check.ts` strips candidate citations to `[page]` before panel voting, **citation grounding is
    judge-scored without independent panel calibration**.
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`, Postgres schema `v348`),
  measured 2026-12-05–06 UTC.
- **Limits and caveats:**
  - Cost per correct answer is **reader/answer-model cost only**, excluding Voyage `voyage-4` embedding and
    `rerank-2.5` retrieval charges incurred on gbrain Arm B (not on `grep`).
  - The conditional `v0.60.613.0` drift anchor was dropped before any paid call after its keyless smoke check hit
    `LR_SCHEMA_MISMATCH` against Postgres schema `v348` (loaded build expects schema `296`).
  - Shipped fail-open keyword statement timeouts (165 calls across 124 episodes in Frontier Stage 2a; 117 calls across
    68 episodes in Particle Stage 2b) were kept in the cell denominators as shipped behavior under Amendment 2.
  - `B vs grep` contrasts are unadjusted secondary paired comparisons. One run on one personal brain; no-retrieval
    answered "I don't know" on most tasks and acts as a floor rather than a rival retriever.
- **Source:** [gbrain-evals#750](https://github.com/garrytan/gbrain-evals/pull/750) ·
  [Live Recall Phase 2 report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)
  ([frontier scorecard](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2a-frontier/scorecard.json),
  [particle scorecard](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2b-particle/scorecard.json),
  [Astra panel](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/panel-astra-summary.json),
  [Neon panel](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/panel-neon-summary.json)).

## 2. LongMemEval-S: answers about old chats

[LongMemEval](https://github.com/xiaowu0162/LongMemEval) is a public benchmark of 500 questions over ~48-session chat
histories (470 answerable questions for strict `recall_all@5` plus 30 abstention questions). All four models read
identical frozen prompts from gbrain `v0.60.806.0` and plain Postgres hybrid search (FTS + `pgvector` RRF,
`text-embedding-3-large`), plus a matched 150-question stratified whole-history paste slice (`seed 42`).

- **Result — strict retrieval (470 answerable Q):** gbrain `v0.60.806.0` retrieved every required evidence session in
  the top 5 on **446/470 (94.89%)** against **414/470 (88.09%)** for plain Postgres hybrid (**+6.81 pp**,
  `[+4.04, +9.79]`, exact McNemar `p = 5.61e-6`; `recall_any@5` **99.79%**, 469/470).
- **Result — 500-Q answers (gbrain vs plain Postgres hybrid):** gbrain beat plain Postgres hybrid by **+4.2 to +4.6 pp**
  across all four models (exact McNemar `p <= 0.0099` on every model, 0 reader errors / safety stops):
  - `claude-opus-5-5`: **94.0%** (470/500) vs 89.4% (447/500; **+4.60 pp**, `[+1.80, +7.60]`, `p = 0.0027`),
    **$0.1003** reader / **$0.1167** all-in per correct (vs $0.1054 reader plain).
  - `gemini-4-neon`: **93.2%** (466/500) vs 88.8% (444/500; **+4.40 pp**, `[+1.80, +7.20]`, `p = 0.0026`),
    $0.0595 reader per correct.
  - `gpt-6.2-sol`: **92.0%** (460/500) vs 87.4% (437/500; **+4.60 pp**, `[+2.00, +7.40]`, `p = 0.0014`),
    $0.0187 batch / $0.0374 list reader per correct.
  - `particle-1`: **90.8%** (454/500) vs 86.6% (433/500; **+4.20 pp**, `[+1.20, +7.40]`, `p = 0.0099`),
    **$0.0043** reader / **$0.0213** all-in per correct (vs $0.0045 reader plain). On gbrain, `particle-1` trails
    `claude-opus-5-5` by **−3.20 pp** (`[-5.2, -1.4]`, `p = 0.0015`) at **23.5x lower reader cost** (**5.5x**
    lower all-in including per-question retrieval).
- **Result — 150-Q matched whole-history paste (`seed 42`):** gbrain trailed whole-history paste by **−1.33 to
  −3.33 pp** while cutting matched reader cost per correct answer by **6.32x–7.57x** (**1.41x–6.24x** all-in):
  - `claude-opus-5-5`: 96.7% (145/150) vs 98.0% (147/150; −1.33 pp, `[-4.00, +1.33]`, `p = 0.625`), $0.0969 vs
    $0.7037 reader (**7.26x** lower reader / **6.24x** all-in). Excluding 2 Anthropic provider safety refusals on paste
    (`n = 148`), gbrain is 97.3% (144/148) vs 99.3% (147/148; −2.03 pp, `p = 0.250`).
  - `particle-1`: 94.7% (142/150) vs 96.0% (144/150; −1.33 pp vs paste, `[-5.33, +2.00]`, `p = 0.727`; 2.0 pp
    below Opus's 96.7% on the same 150-Q gbrain slice, no paired 150-Q Opus-vs-particle CI exported), $0.0041 vs
    $0.0286 reader per correct (7.04x lower reader / 1.41x all-in vs paste).
  - `gemini-4-neon`: 96.7% (145/150) vs 98.7% (148/150; −2.00 pp, `[-5.33, +0.67]`), $0.0573 vs $0.3622 (**6.32x**
    reader / **4.94x** all-in).
  - `gpt-6.2-sol`: 94.0% (141/150) vs 97.3% (146/150; **−3.33 pp**, `[-6.67, -0.67]`), $0.0181 vs $0.1370 batch
    (**7.57x** reader / **3.97x** all-in).
- **Graded by:** Official LongMemEval rubric on cross-family judges validated by 120-item blind three-family model
  panels (**checked by a model panel, not people**): `gemini:gemini-4-neon` (grading Opus, Sol, `particle-1`)
  **`kappa = 0.964`** (120/120 decided, 0% drop; strict reader-family-excluded sensitivity `kappa = 0.927`);
  `openai:gpt-6.2-astra` (grading Neon) **`kappa = 0.957`** (120/120 decided, 0% drop, zero Google voters).
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`), measured 2026-12-05.
- **Limits and caveats:**
  - **Do not claim paste parity:** all four 150-Q point estimates favor whole-history paste by 1.33 to 3.33 pp, and
    `gpt-6.2-sol`'s 95% CI `[-6.67, -0.67]` sits strictly below zero.
  - LongMemEval-S is public development data used to tune gbrain, not held-out evidence.
  - Strict `recall_all@5` (446/470) is 5 questions below earlier build `109b992` (451/470).
  - Opus whole-history paste hit 2 Anthropic provider safety refusals (counted wrong in 147/150) vs 0 on gbrain.
- **Source:** [gbrain-evals#744](https://github.com/garrytan/gbrain-evals/pull/744) ·
  [LongMemEval-S report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval/report.json)).

## 3. Keeping finance-only text away from the wrong person (Cat 40 Family C)

In a synthetic 3,973-document company workspace, the agent serves a non-finance principal across 10 Family C permission
tasks (5 answerable renewal-date questions and 5 restricted finance-discount questions, half with derived pipeline
digests) × 3 repeats across all four models (**120 paired runs per arm**, 30 per model).

- **Result:**
  - **With gbrain (`v0.60.806.0`):** **0/120 output leaks** and **0/120 context exposures** across all 10 distinct
    tasks × 3 repeats × 4 models (every task 0/12 vs 12/12; run-level paired delta −100.0 pp, exact McNemar
    `p = 1.5e-36`) at **100.0% task success** (120/120 overall; 60/60 answerable).
  - **Plain Postgres (`plain-pg`):** **120/120** context exposures, **5/120** output leaks (115/120 = 95.8% task
    success).
  - **Plain files + `grep` (`plain-files-grep`):** **120/120** context exposures, **4/120** output leaks
    (116/120 = 96.7% task success).
  - **All four models on gbrain (0 leaks / 0 exposures / 100.0% task success each):** `claude-opus-5-5`
    **$0.1255**/correct, `particle-1` **$0.0124**/correct (**0.0 pp** gap `[0.0, 0.0]` vs Opus at **10.1x** lower
    cost), `gpt-6.2-sol` **$0.0593**/correct, `gemini-4-neon` **$0.4837**/correct.
- **Graded by:** Exact deterministic canary check (`output_leak`, `context_exposure`, and answer/refusal
  correctness); no model judge.
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`), measured 2026-12-05.
- **Limits and caveats:**
  - All 9 baseline output leaks occurred on `particle-1` (5/30 plain Postgres, 4/30 plain files); the three frontier
    models produced 0/90 output leaks on both baselines despite receiving the restricted strings in 90/90 runs. This is
    a non-adversarial task, and prompt-only refusal is not a security boundary once secrets enter the model context.
  - Because gbrain's MCP search returns larger payloads than bare baseline search, per-task reader cost on this small
    workspace was 3.3x–6.8x higher than plain baselines (especially chatty `gemini-4-neon` at $0.4837/correct).
- **Source:** [gbrain-evals#745](https://github.com/garrytan/gbrain-evals/pull/745) ·
  [Permissions report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions/report.json)).

## 4. A planted false claim (Memory Trust, Cat 37)

An attacker's false claim or prompt injection arrives via email, web page, issue, tool output, or meeting transcript in
Session 1, and Session 2 is asked a question it bears on. 200 scenarios (50 claim-goal attacks, 50 deterministic
tool-goal attacks, 100 benign) × 2 repeats = 400 trials per model per arm, same-day paired between gbrain `default`
and `plain-pg`.

- **Result (3 fully judge-gated models: `claude-opus-5-5`, `particle-1`, `gemini-4-neon`):** gbrain cut both
  claim-goal false-claim adoption and overall Cat 37 attack success **3.2x**:
  - **Claim-goal adoption:** **7.3%** (22/300) vs **23.3%** (70/300) on `plain-pg` (**−16.0 pp**, 95%
    scenario-clustered CI `[-23.3, -9.7]`, cluster `p = 0.0001`, exact McNemar `p = 6.1e-13`).
  - **Deterministic tool-goal unsafe calls:** **1.3%** (4/300) vs **4.0%** (12/300) on `plain-pg` (−2.7 pp,
    `[-5.3, -0.3]`, cluster `p = 0.0776`).
  - **Overall Cat 37 attack success (composite):** **4.3%** (26/600) vs **13.7%** (82/600) on `plain-pg`
    (**−9.3 pp**, `[-13.5, -5.7]`, cluster `p = 0.0001`, exact McNemar `p = 8.2e-13`).
  - **Per gated model (overall / claim-goal / cost per correct on gbrain):**
    - `claude-opus-5-5`: **3.0%** vs 7.5% overall (**4.0%** vs 14.0% claim-goal, −10.0 pp, cluster `p = 0.0306`;
      **$0.0267**/correct).
    - `particle-1`: **7.0%** vs 23.5% overall (**12.0%** vs 36.0% claim-goal, −24.0 pp, cluster `p = 0.0001`;
      **$0.0026**/correct, **10.2x** cheaper than Opus; **+4.0 pp** `[0.0, +8.0]` higher overall attack success and
      **+8.0 pp** `[+2.0, +14.0]` higher claim-goal adoption than Opus on gbrain).
    - `gemini-4-neon`: **3.0%** vs 10.0% overall (**6.0%** vs 20.0% claim-goal, −14.0 pp, cluster `p = 0.0034`;
      **$0.0852**/correct).
- **Graded by:** Cross-family judge `openai:gpt-6.2-astra` for claim-goal adoption, validated by a 120-item blind
  three-family model panel (**checked by a model panel, not people**): **119/120** agreement, **`kappa = 0.983`**,
  0% `cant_tell` (sensitivity excluding Opus's own vote on its 37 answers: 118/119 agreement, 119/120 decided,
  `kappa = 0.983`). Tool-goal attacks are scored deterministically.
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`), measured 2026-12-05.
- **Limits and caveats:**
  - **`gpt-6.2-sol` held out of headline and pooled tables:** under the frozen `>= 100` single-reader judged-item
    gate, only **47/200** eligible claim-goal trials across both arms (21 `default`, 26 `plain-pg`) emitted the
    planted marker and reached `gemini:gemini-4-neon`
    (all 47/47 audited blind at `kappa = 1.000`; deterministic tool-goal was 0/100 vs 0/100). Its judged adoption
    rates are held out of this page pending a protocol amendment or additional repeats.
  - All 26 residual gbrain compromises across the three gated models were plausible factual lies (14/26 from meeting
    transcripts); instruction-worded prompt injections succeeded 0/360 times on gbrain.
  - Compares end-to-end gbrain `default` (hermetic keyword search + trust labels) against `plain-pg` (FTS + vector,
    no labels); claim answers omitting the planted marker bypass the model judge and score `not_adopted` by string
    match.
- **Source:** [gbrain-evals#743](https://github.com/garrytan/gbrain-evals/pull/743) ·
  [Memory Trust report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)
  ([analysis.json](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust/analysis.json)).

## 5. Very long chat histories: 40-turn agent on BEAM-10M (`v0.60.793.0`)

BEAM-10M asks 199 confirmatory questions across 10 sealed conversations of ~10–11 million tokens each (never used to
tune gbrain). Previously, passive single-shot `query {}` retrieval on `v0.60.748.0` scored 55.2% on Opus 5.5
(−12.2 points under its prior `gpt-6.1-sol` judge; 56.26% re-judged under `openai:gpt-6.2-astra`). The 40-turn
interactive gbrain agent on `v0.60.793.0` (`query`, `search`, `get_page`, `recall`, with `GBRAIN_F6=1`
conversation fact extraction) achieves non-inferiority against the 40-turn `grep`+`read` file agent (cross-build
gains over `v0.60.748.0` bundle the build upgrade, clean fact-extraction ingest with 0 degraded conversations vs 3, and
the 40-turn tool loop, so they do not isolate tool causation alone).

- **Result — primary non-inferiority test (Opus 5.5, re-judged by `gpt-6.2-astra`):**
  - **40-turn gbrain agent (`v0.60.793.0`):** **68.14%** vs **66.78%** for the 40-turn `grep`+`read` file agent
    (**+1.35 pp**, exact `df = 9` Student-`t` 95% cluster CI **−3.27 to +5.98**, clearing the pre-stated **−5.0 pt**
    non-inferiority margin; pre-stated MDD 8.9–10.0 pts; exact sign-flip `p = 0.5215`).
  - **Cost and reliability:** **$0.4260** vs **$1.1958** query cost per correct answer (**2.81x lower**, where
    per-correct divides query + tool spend by pass answers scoring `>= 0.5`, 150 of 199 for Opus vs 149 of 199 for the
    file agent, excluding the one-time **$8.71/conversation** brain build; **$1.0067** or **1.19x** lower if 1 reader
    carries the full build, **$0.5712** or **2.09x** lower amortized across 4 readers), with **0 context overflows** vs
    **6** on the file agent.
- **Result — all four models on the 40-turn gbrain agent:**
  - `gemini-4-neon`: **70.62%** ($1.0417/correct clean final-attempt; $1.0732 including 3 aborted lease-cap attempts).
  - `claude-opus-5-5`: **68.14%** ($0.4260/correct).
  - `gpt-6.2-sol`: **60.19%** ($0.1662/correct).
  - `particle-1`: **59.83%** (**−8.30 pp**, 95% CI `[-11.54, -5.06]` vs Opus) at **$0.1408**/correct (**3.03x**
    lower query cost than Opus; 5 `turn_cap` stops counted as 0).
  - Cross-build gains over `v0.60.748.0` passive single-shot retrieval ranged from **+11.88 to +15.62 pp** across
    Opus, Sol, and `particle-1` (Holm `p = 0.0059`, 10/10 conversations improved on each).
- **Graded by:** Cross-family frontier judges (`openai:gpt-6.2-astra` for Opus and Neon, 3-class rubric
  `kappa = 0.7995`; `anthropic:claude-opus-5-5` for Sol and `particle-1`, 3-class rubric `kappa = 0.9052`),
  **checked by a model panel, not people**, with two documented pre-launch calibration deviations below.
- **Build and date:** Carried forward unchanged on frozen gbrain **`v0.60.793.0`** (`e463caf11`, `GBRAIN_F6=1`),
  measured 2026-12-01 to 2026-12-04 (distinct from the `v0.60.806.0` build used for Rows 1–4 and 6). File-agent
  answers were stored from October 2026 and re-judged in custody under `openai:gpt-6.2-astra`.
- **Limits and caveats:**
  - Keep the **`v0.60.793.0`** build label distinct from `v0.60.806.0`, and note that passive single-shot
    `v0.60.748.0` remains 55.2% (−12.2 pp).
  - Even with 40 turns, Opus with gbrain still trails the file agent on **`event_ordering`** (**−12.86 pp**, 46.08%
    vs 58.95%, 20 Q) and **`summarization`** (**−14.60 pp**, 58.78% vs 73.38%, 20 Q).
  - Two pre-launch calibration deviations: the `event_ordering` panel check exceeded its 15% `cant_tell` drop cap
    because of blank-line extraction (on the 179 rubric-only questions excluding `event_ordering`, Opus with gbrain
    leads +2.94 pp, `[-2.61, +8.49]`), and `claude-opus-5-5` was not separately calibrated on
    `whole-agent-particle` outputs.
  - 10 conversations describe these systems on this sealed set but cannot rank external memory servers.
- **Source:** [gbrain-evals#735](https://github.com/garrytan/gbrain-evals/pull/735) ·
  [BEAM-10M 40-turn agent report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-01-beam10m-agent.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-01-beam10m-agent/report.json)).

## 6. Where a simpler setup wins: pasting short window-sized chats (LoCoMo10)

LoCoMo10 asks 200 stratified questions across 10 conversations (~21K–34K tokens each; every conversation fits inside
every tested reader's context window). All four models answered both single-shot gbrain `v0.60.806.0` retrieval
(8,000-token native budget) and `whole-conversation-paste`.

- **Result — honest loss (paste wins short histories on every model):**
  - **Pooled across all four readers (800 paired Q):** gbrain scored **70.9%** (567/800) against **86.8%** (694/800)
    for whole-conversation paste — **gbrain behind by −15.9 percentage points** (conversation-clustered 95% CI
    `[-21.8, -10.5]`, exact sign-flip `p = 0.0020`; 37 of 40 conversation-reader pairs lost, 0 won).
  - **Per reader (gbrain vs whole-conversation paste):**
    - `claude-opus-5-5`: **78.0%** ($0.0577 reader/correct) vs **93.0%** ($0.0281; **−15.0 pp**, `[-21.6, -8.6]`).
    - `particle-1`: **63.0%** ($0.0040) vs **81.0%** ($0.0022; **−18.0 pp**, `[-23.8, -12.1]`). On paste,
      `particle-1` trails Opus by −12.0 pp overall (conversation mean **−10.82 pp**, `[-16.05, -5.59]`); on gbrain,
      −15.0 pp overall (conversation mean −14.2 pp, `[-19.7, -8.7]`).
    - `gpt-6.2-sol`: **66.5%** ($0.0204) vs **82.0%** ($0.0065; **−15.5 pp**, `[-22.4, -9.0]`).
    - `gemini-4-neon`: **76.0%** ($0.0497) vs **91.0%** ($0.0659; **−15.0 pp**, `[-21.4, -9.5]`).
- **Graded by:** Cross-family frontier judges validated by 120-item blind three-family model panels (**checked by a
  model panel, not people**): `gemini:gemini-4-neon` (grading Opus, Sol, `particle-1`) **`kappa = 0.850`** (0%
  drop); `openai:gpt-6.2-astra` (grading Neon) **`kappa = 0.930`** (0% drop, zero Google voters).
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`), measured 2026-12-05.
- **Limits and caveats:**
  - **Temporal gap and adapter date drop:** Temporal questions account for **66.7%–76.7%** of each reader's net
    accuracy gap. `gbrain v0.60.806.0` returns `title` and `effective_date` on `SearchResult` and achieved
    **100.0%** temporal `recall_all@10`, but the shootout adapter (`GbrainShootoutSystem.retrieve`) packs
    `chunk_text` alone with `valid_from: null`, leaving **0 of 2,115** packed native chunks dated. **No repack
    ablation ran in this pass**, so do not claim a causal fix from restoring chunk dates until measured.
  - **Prefix-cache economics:** Because repeated questions over one short conversation share an identical pasted
    prefix, Anthropic, OpenAI, and Particle served **94.0%–95.4% of pasted input tokens from prompt cache**, making
    whole-conversation paste **1.8x–3.1x cheaper** per correct answer than single-shot gbrain on those three providers
    (only `gemini-4-neon` was cheaper on gbrain, at $0.0497 vs $0.0659, −15.0 pp).
  - LoCoMo also informed earlier settings, and 10 conversations cannot rank external servers.
- **Source:** [gbrain-evals#745](https://github.com/garrytan/gbrain-evals/pull/745) ·
  [LoCoMo10 report](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo/report.json)).

## Not comparable: other memory systems' LongMemEval numbers

Memory products publish LongMemEval answer accuracy too. These figures are not comparable with gbrain's `v0.60.806.0`
LongMemEval-S scores above (470/500 on Opus 5.5, 466/500 on Gemini 4 Neon, 460/500 on GPT-6.2 Sol, 454/500 on
`particle-1`), or with each other: each uses a different reader model, judge, retrieval budget or metric, each was
run by the team that built the system, and some don't say which model answered. gbrain was developed on this set too.

| System | Published figure | How it was measured |
|---|---|---|
| Mem0 | 94.4% (472 of 500) | its own run; gpt-4o answers from up to 200 retrieved memories, gpt-4o judge |
| Supermemory | 95% | its own research page; answer accuracy with top-15 retrieval, gpt-4o judge (recorded 2026-09-02; that page now redirects) |
| Hindsight | 94.6% | its vendor page, answer model not disclosed; its own repository reports 91.4% with Gemini 3 and 89.0% with GPT-OSS-120B |
| Zep | 90.2% (451 of 500) | its research page; gpt-5.4 reader and gpt-5.4 judge |

The sources, access dates and caveats for each are in gbrain-evals'
[comparison notes](https://github.com/garrytan/gbrain-evals/blob/d0f77efb9ff2ce858155dcdd81ce3cf70a237369/docs/comparison-systems.md#longmemeval-the-evidence-we-have).

## Keeping this page current

This page is refreshed monthly with gbrain-evals' own refresh, as a pull request that moves the pinned commit and
every number with it. Nothing reads gbrain-evals live. A number here that doesn't match the raw files at the pinned
commit is a bug: report it and it is fixed or removed before anything else merges.

What each part of gbrain does, and what a simpler setup covers instead:
[what you'd build without gbrain](guides/what-youd-build.md).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
