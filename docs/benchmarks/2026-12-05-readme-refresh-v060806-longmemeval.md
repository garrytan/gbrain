# LongMemEval-S refresh on stable gbrain v0.60.806.0 (Row 2 results)

Tracking issues: `GST-5196` (under `GST-4916`). Preregistration: [2026-12-05-readme-refresh-v060806-preregistration.md](2026-12-05-readme-refresh-v060806-preregistration.md) (registry entry `readme-refresh-v060806-longmemeval` in [preregistrations.d/readme-refresh-v060806.json](preregistrations.d/readme-refresh-v060806.json), committed at `97c4997ba149`).
Measured on promoted `stable` gbrain `v0.60.806.0` (`754180980e9f52ea57515e923d8985d6f5aa9bf4`), frozen for every counted run.
Machine-readable artifacts: [report.json](2026-12-05-readme-refresh-v060806-longmemeval/report.json) and [verdicts.jsonl](2026-12-05-readme-refresh-v060806-longmemeval/verdicts.jsonl).

**Settled call:** Publish the `v0.60.806.0` LongMemEval-S numbers into `garrytan/gbrain` `README.md` and `docs/proof.md` beside a model-generation upgrade note. On LongMemEval-S, `gbrain v0.60.806.0` retrieves all required evidence sessions in the top 5 for **446 of 470** answerable questions (**94.9%** vs **88.1%** for plain Postgres hybrid search, `+6.81 pp`, exact McNemar `p = 5.61e-6`), beats plain Postgres hybrid search on end-to-end 500-question accuracy across all four tested models (**+4.2 to +4.6 pp**, `p <= 0.0099` on every model), stays within **1.3 to 3.3 pp** of pasting the entire ~48-session history at **6.1x to 7.3x** lower reader cost per correct answer, and clears blind three-family judge calibration on both cross-family judges (`kappa = 0.964` and `0.957`; checked by a model panel, not people).

## Takeaways

- **We learned that `gbrain v0.60.806.0` holds a consistent +4.2 to +4.6 point accuracy lead over plain Postgres hybrid search across every frontier and low-cost reader we tested.** Across all 500 LongMemEval-S questions, `gbrain` reaches **94.0%** with `claude-opus-5-5`, **93.2%** with `gemini-4-neon`, **92.0%** with `gpt-6.2-sol`, and **90.8%** with `particle-1`, beating plain Postgres full-text plus `pgvector` RRF by `+4.6`, `+4.4`, `+4.6`, and `+4.2` points respectively (`p <= 0.0099` on each). The gain comes directly from finding more of the multi-session and temporal evidence in the top 5 (**94.9%** strict `recall_all@5` vs **88.1%**, and **100%** on single-session and knowledge-update queries). **You should use `gbrain` retrieval instead of a hand-rolled Postgres hybrid ranker when multi-session and temporal recall matter.**
- **We learned that `gbrain` keeps nearly full-context accuracy at a fraction of the reader token cost — and avoids safety-filter refusals triggered by unrelated history sessions.** On the stratified 150-question `whole-history-paste` sample (`seed 42`), pasting all ~48 sessions (~106K to 171K reader input tokens per question) scores **1.3 to 3.3 points** higher than `gbrain`'s top-5 notes (~14K to 22K tokens), but costs **6.1x to 7.3x more per correct answer** in reader tokens. On `claude-opus-5-5`, whole-history paste also triggered **2 provider safety refusals** (`stop_reason: "refusal"`) on unrelated distractor history sessions, whereas `gbrain` had **0** refusals across all 2,000 reader calls. **You should retrieve top-5 sessions with `gbrain` instead of pasting full histories once conversation histories grow past a few dozen sessions.**
- **We learned where the remaining limits sit: `whole-history-paste` still leads slightly on raw accuracy, `particle-1` trails Opus by 3.2 points, and benchmark-style per-question embedding narrows `particle-1`'s all-in savings.** On `gbrain`, `particle-1` cuts reader cost per correct answer by **23.4x** vs `claude-opus-5-5` (**$0.0043** vs **$0.1003**) while trailing by **-3.20 pp** (95% CI `[-5.20, -1.40]`, `p = 0.0015`). Because LongMemEval-S builds a fresh index per question, adding the amortized retrieval cost ($0.0154 per question) makes `particle-1` all-in **$0.0213** per correct answer (**5.5x** cheaper than Opus all-in, and only **1.35x** cheaper than pasting the whole history into `particle-1` at **$0.0286**); production workloads that ingest each session once and query repeatedly amortize ingest further. LongMemEval-S is also a public benchmark dev set, not an unseen holdout. **You should treat these numbers as a clean cross-build and cross-baseline check, not as proof of unseen-domain generalization.**

## Table 1: Primary pair (`claude-opus-5-5` and `particle-1`) with cost per correct answer

500-question LongMemEval-S reader accuracy on frozen prompts from `gbrain v0.60.806.0` (`754180980e9f`) and `plain-pg-hybrid`, plus the 150-question stratified `whole-history-paste` sample (`seed 42`). Both primary readers were judged cross-family by `gemini:gemini-4-neon` (checked by a model panel, not people: `kappa = 0.964`, 120/120 decided, 0% drop rate).

| Reader | Arm | Right / N | Accuracy | Paired vs `plain-pg-hybrid` (95% CI, McNemar `p`) | Reader cost / correct | All-in cost / correct |
|---|---|---:|---:|---|---:|---:|
| `claude-opus-5-5` | `gbrain-v060806` | **470 / 500** | **94.0%** | **+4.60 pp** (`[+1.80, +7.60]`, `p = 0.0027`) | **$0.1003** | **$0.1167** |
| `claude-opus-5-5` | `plain-pg-hybrid` | 447 / 500 | 89.4% | baseline | $0.1054 | $0.1172 |
| `claude-opus-5-5` | `whole-history-paste` (150 Q) | 147 / 150 | 98.0%* | `gbrain` 145/150 (96.7%), `-1.33 pp` (`p = 0.625`) | $0.7037 | $0.7037 |
| `particle-1` | `gbrain-v060806` | **454 / 500** | **90.8%** | **+4.20 pp** (`[+1.20, +7.40]`, `p = 0.0099`) | **$0.0043** | **$0.0213** |
| `particle-1` | `plain-pg-hybrid` | 433 / 500 | 86.6% | baseline | $0.0045 | $0.0166 |
| `particle-1` | `whole-history-paste` (150 Q) | 144 / 150 | 96.0% | `gbrain` 142/150 (94.7%), `-1.33 pp` (`p = 0.727`) | $0.0286 | $0.0286 |

*On `gbrain-v060806` (500 Q), `particle-1` trails `claude-opus-5-5` by **-3.20 pp** (95% CI `[-5.20, -1.40] pp`, discordant 4 vs 20, exact McNemar `p = 0.0015`) at **23.4x** lower reader cost per correct answer (**5.5x** lower all-in including per-question retrieval). On `claude-opus-5-5` `whole-history-paste`, 2 of the 3 missed questions were Anthropic provider safety refusals (`stop_reason: "refusal"`); excluding those 2 safety stops (`n = 148`), `gbrain` is 144/148 (97.3%) vs 147/148 (99.3%), `-2.03 pp` (`p = 0.250`). All-in cost adds per-question retrieval ($0.0154/Q for `gbrain`, $0.0105/Q for `plain-pg-hybrid`, $0 for `whole-history-paste`).*

## Table 2: All four readers — 500-Q `gbrain-v060806` vs `plain-pg-hybrid`

All four R54 models read the exact same frozen SHA-256 prompt manifests. `claude-opus-5-5`, `particle-1`, and `gpt-6.2-sol` are judged by `gemini:gemini-4-neon`; `gemini-4-neon` is judged by `openai:gpt-6.2-astra` (both checked by a model panel, not people). `gpt-6.2-sol` ran via OpenAI Batch (`0.5x` confirmed on pilot); both batch and equivalent direct list unit costs are shown.

| Reader (effort, transport) | Judge | `gbrain-v060806` | `plain-pg-hybrid` | Delta (`gbrain - plain`) | 95% CI | Discordant (gbrain / plain) | McNemar `p` | 80% MDD | `gbrain` reader $/correct |
|---|---|---:|---:|---:|---|---:|---:|---:|---:|
| `claude-opus-5-5` (`low`, direct) | `gemini-4-neon` | **470 / 500 (94.0%)** | 447 / 500 (89.4%) | **+4.60 pp** | `[+1.80, +7.60]` | 39 / 16 | `0.00267` | 4.16 pp | $0.1003 |
| `gemini-4-neon` (`medium`, direct) | `gpt-6.2-astra` | **466 / 500 (93.2%)** | 444 / 500 (88.8%) | **+4.40 pp** | `[+1.80, +7.20]` | 36 / 14 | `0.00260` | 3.96 pp | $0.0595 |
| `gpt-6.2-sol` (`medium`, batch 0.5x) | `gemini-4-neon` | **460 / 500 (92.0%)** | 437 / 500 (87.4%) | **+4.60 pp** | `[+2.00, +7.40]` | 36 / 13 | `0.00140` | 3.92 pp | $0.0187 ($0.0374 list) |
| `particle-1` (`high`, direct) | `gemini-4-neon` | **454 / 500 (90.8%)** | 433 / 500 (86.6%) | **+4.20 pp** | `[+1.20, +7.40]` | 41 / 20 | `0.00985` | 4.38 pp | $0.0043 |

Zero reader errors, zero `max_tokens` truncations, and zero safety stops occurred across all 4,000 calls in this 500-Q retrieval comparison.

## Table 3: Retrieval — 470-Q strict evidence recall@5

Evaluated on all 470 non-abstention questions of LongMemEval-S (30 abstention questions have no gold evidence session). `gbrain v0.60.806.0` uses `balanced` search with `openai:text-embedding-3-large` (1536d) and `voyage:rerank-3-lite` (`top_k = 5`, `autocut = off`, `0` reranker skips, `0` vector degradations, `0` raw `answer_` session ID leaks). `plain-pg-hybrid` uses Postgres full-text search plus `pgvector` cosine search on the exact same `text-embedding-3-large` (1536d) embeddings fused by RRF (`k = 60`) without reranking or query expansion.

| Metric / Category (N) | `gbrain-v060806` | `plain-pg-hybrid` | Delta (`gbrain - plain`) | 95% CI / Discordant | McNemar `p` |
|---|---:|---:|---:|---|---:|
| **Strict `recall_all@5` (470)** | **446 / 470 (94.89%)** | **414 / 470 (88.09%)** | **+6.81 pp** | `[+4.04, +9.79]` (41 / 9, MDD 4.21 pp) | **`5.61e-6`** |
| **Any-hit `recall_any@5` (470)** | **469 / 470 (99.79%)** | **453 / 470 (96.38%)** | **+3.40 pp** | `[+1.70, +5.11]` (17 / 1, MDD 2.53 pp) | **`1.45e-4`** |
| `single-session-user` (64) | 64 / 64 (100.0%) | 61 / 64 (95.3%) | +4.7 pp | 3 / 0 | — |
| `single-session-assistant` (56) | 56 / 56 (100.0%) | 56 / 56 (100.0%) | 0.0 pp | 0 / 0 | — |
| `single-session-preference` (30) | 30 / 30 (100.0%) | 25 / 30 (83.3%) | +16.7 pp | 5 / 0 | — |
| `knowledge-update` (72) | 72 / 72 (100.0%) | 71 / 72 (98.6%) | +1.4 pp | 1 / 0 | — |
| `temporal-reasoning` (127) | 113 / 127 (89.0%) | 101 / 127 (79.5%) | +9.4 pp | 15 / 3 | — |
| `multi-session` (121) | 111 / 121 (91.7%) | 100 / 121 (82.6%) | +9.1 pp | 17 / 6 | — |

`gbrain v0.60.806.0` found every required session on **222 / 222 (100.0%)** single-session and knowledge-update questions; all 24 strict-recall misses occur on multi-session (10) and temporal-reasoning (14) questions that require pulling multiple evidence sessions simultaneously into top-5, and only 1 of 470 questions missed all gold sessions.

## Table 4: 150-Q `whole-history-paste` comparison (`seed 42`) and R95 safety stops

Stratified 150-question sample across all seven question categories (`seed 42`, 0 prompt truncations, mean 47.95 sessions / 503K chars per prompt vs 4.90 sessions / 63K chars for `gbrain-v060806`).

| Reader | `gbrain-v060806` (150 Q) | `whole-history-paste` (150 Q) | Delta (`gbrain - paste`, 95% CI) | McNemar `p` | 80% MDD | Paste / `gbrain` reader $/correct | Paste safety stops |
|---|---:|---:|---|---:|---:|---:|---:|
| `claude-opus-5-5` (all 150 Q) | 145 / 150 (96.7%) | 147 / 150 (98.0%) | `-1.33 pp` (`[-4.00, +1.33]`) | `0.625` | 3.74 pp | **7.02x** ($0.7037 vs $0.1003) | **2** (`refusal`) |
| `claude-opus-5-5` (excl. 2 safety stops, `n=148`) | 144 / 148 (97.3%) | 147 / 148 (99.3%) | `-2.03 pp` (`[-4.73, 0.00]`) | `0.250` | 3.28 pp | — | excluded |
| `gemini-4-neon` | 145 / 150 (96.7%) | 148 / 150 (98.7%) | `-2.00 pp` (`[-5.33, +0.67]`) | `0.375` | 4.18 pp | **6.09x** ($0.3622 vs $0.0595) | 0 |
| `gpt-6.2-sol` (batch 0.5x) | 141 / 150 (94.0%) | 146 / 150 (97.3%) | `-3.33 pp` (`[-6.67, -0.67]`) | `0.0625` | 4.18 pp | **7.32x** ($0.1370 vs $0.0187; list $0.2739 vs $0.0374) | 0 |
| `particle-1` | 142 / 150 (94.7%) | 144 / 150 (96.0%) | `-1.33 pp` (`[-5.33, +2.00]`) | `0.727` | 5.28 pp | **6.68x** ($0.0286 vs $0.0043) | 0 |

By contrast, `plain-pg-hybrid` trails `whole-history-paste` on the same 150-Q slice by **-5.33 to -8.67 pp** across all four models (`Opus` 137/150 = 91.3%, `p = 0.0063`; `Neon` 138/150 = 92.0%, `p = 0.0063`; `Sol` 133/150 = 88.7%, `p = 0.00024`; `particle-1` 136/150 = 90.7%, `p = 0.077`).

**Provider safety-filter stops (reported separately from model failures):** Two calls out of 4,600 hit a provider safety stop — both on `claude-opus-5-5` `whole-history-paste` (`gpt4_7f6b06db` and `gpt4_9a159967`, both returning empty text with `stop_reason: "refusal"`). Neither question triggered a refusal on `gbrain-v060806` or `plain-pg-hybrid` because top-5 retrieval omitted unrelated distractor ShareGPT sessions. On the `n = 150` total, those two refusals score 0; the `n = 148` row isolates pure model accuracy excluding provider refusals.

## Table 5: Per-category accuracy on 500-Q `gbrain-v060806` vs `plain-pg-hybrid`

| Category (N) | Opus (`gbrain` / `plain`) | Neon (`gbrain` / `plain`) | Sol (`gbrain` / `plain`) | `particle-1` (`gbrain` / `plain`) |
|---|---:|---:|---:|---:|
| `single-session-user` (64) | 64 / 61 (100% / 95.3%) | 62 / 59 (96.9% / 92.2%) | 63 / 60 (98.4% / 93.8%) | 64 / 59 (100% / 92.2%) |
| `single-session-assistant` (56) | 56 / 56 (100% / 100%) | 56 / 56 (100% / 100%) | 56 / 56 (100% / 100%) | 56 / 56 (100% / 100%) |
| `single-session-preference` (30) | 30 / 25 (100% / 83.3%) | 28 / 26 (93.3% / 86.7%) | 29 / 24 (96.7% / 80.0%) | 27 / 21 (90.0% / 70.0%) |
| `knowledge-update` (72) | 70 / 70 (97.2% / 97.2%) | 71 / 70 (98.6% / 97.2%) | 71 / 70 (98.6% / 97.2%) | 67 / 67 (93.1% / 93.1%) |
| `temporal-reasoning` (127) | 115 / 109 (90.6% / 85.8%) | 114 / 108 (89.8% / 85.0%) | 113 / 105 (89.0% / 82.7%) | 112 / 105 (88.2% / 82.7%) |
| `multi-session` (121) | 107 / 96 (88.4% / 79.3%) | 105 / 95 (86.8% / 78.5%) | 100 / 93 (82.6% / 76.9%) | 100 / 96 (82.6% / 79.3%) |
| `abstention` (30) | 28 / 30 (93.3% / 100%) | 30 / 30 (100% / 100%) | 28 / 29 (93.3% / 96.7%) | 28 / 29 (93.3% / 96.7%) |
| **Total (500)** | **470 / 447 (94.0% / 89.4%)** | **466 / 444 (93.2% / 88.8%)** | **460 / 437 (92.0% / 87.4%)** | **454 / 433 (90.8% / 86.6%)** |

## Blind three-family judge calibration (checked by a model panel, not people)

Both cross-family judges used the verbatim LongMemEval official grading rubric (`evaluate_qa.py`) and were checked against independent blind three-family model panels (120 stratified items each, `seed 42`, 40 per arm, weighted 1.0 vote per provider family, strict family majority, zero judge-family voters; checked by a model panel, not people).

| Judge under check | Readers graded | Blind voters (3 families, 1.0 each) | Decided / N (`cant_tell` drop) | Voter fail | Agreement | Cohen's `kappa` (95% CI) | Per-arm judge error (`gbrain` / `plain` / `paste`) | Verdict |
|---|---|---|---|---:|---:|---|---|---|
| `gemini:gemini-4-neon` | Opus, Sol, `particle-1` | `openai:gpt-6.2-astra`, `anthropic:claude-opus-5-5`, `xai:grok-4.7` | 120 / 120 (0.0%) | 0.0% | 98.3% (118/120) | **0.964** (`[0.914, 1.000]`) | 0.0% / 2.5% / 2.5% (by reader: Opus 2.5%, Sol 0.0%, `particle-1` 2.5%) | **PASS** |
| `gemini:gemini-4-neon` (strict reader-family-excluded sensitivity) | Opus, Sol, `particle-1` | Replaces Anthropic with `deepseek:deepseek-v4-pro` on Opus items and OpenAI on Sol items | 120 / 120 (0.0%) | 0.0% | 96.7% (116/120) | **0.927** (`[0.856, 0.997]`) | zero judge family and zero reader family on every item | **PASS** |
| `openai:gpt-6.2-astra` | `gemini-4-neon` | `anthropic:claude-opus-5-5`, `xai:grok-4.7`, `deepseek:deepseek-v4-pro` (zero OpenAI, zero Google) | 120 / 120 (0.0%) | 0.0% | 98.3% (118/120) | **0.957** (`[0.897, 1.000]`) | 2.5% / 0.0% / 2.5% | **PASS** |

Both judges clear every preregistered bar (`>= 100` decided items, `kappa >= 0.6`, voter fail `<= 1%`, `cant_tell` drop `<= 15%`, `>= 10` reference items per class).

## Model-generation and build upgrade note (vs November 17 baseline)

Compared with the prior LongMemEval-S baseline row ([2026-11-17-readme-baselines/README.md](2026-11-17-readme-baselines/README.md)), this refresh changes both the measured `gbrain` build (promoted `stable` `v0.60.806.0`, `754180980e9f`) and the model roster:

- Deprecated `claude-sonnet-5-5` is retired from the reader roster, and suspended `gpt-4o` is retired from the judge role.
- All four current frontier and low-cost models (`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`) run on frozen prompts generated from `v0.60.806.0`'s house notes renderer, scored by cross-family judges (`gemini:gemini-4-neon` and `openai:gpt-6.2-astra`) verified by blind three-family panels.
- On strict 470-Q `recall_all@5`, `plain-pg-hybrid` reproduces the exact November 17 baseline (**414 / 470**, 88.1%), while `gbrain v0.60.806.0` scores **446 / 470** (94.9%, vs 451 / 470 on the earlier build — a 5-question difference on multi-session/temporal recall well within the `+6.81 pp` lead over `plain-pg-hybrid`). On 500-Q `claude-opus-5-5`, `gbrain` scores **470 / 500** (94.0%) vs **447 / 500** (89.4%) for `plain-pg-hybrid` (compared with 474 vs 445 on the earlier build under the suspended `gpt-4o` judge).

## Method notes and caveats

- **Build & dataset integrity:** Every retrieval shard and prompt freeze asserted exact commit `754180980e9f52ea57515e923d8985d6f5aa9bf4` (`VERSION = 0.60.806.0`) and LongMemEval-S SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`. Zero raw `answer_` session IDs appeared in any rendered `<chat_session id="...">` block.
- **Transport deviation (transparently noted):** The preregistration planned Anthropic Message Batches (`0.5x`) for `claude-opus-5-5`. After all three 10-question pilot batches sat queued for over 60 minutes without completing, those pilot batches were canceled and all 1,150 counted `claude-opus-5-5` calls ran via the direct Anthropic Messages API (`1.0x`) with identical model (`claude-opus-5-5`), prompt bytes, `max_tokens: 4096`, and `output_config: { effort: "low" }`. Unit costs for Opus therefore reflect direct `1.0x` list pricing; `gpt-6.2-sol` completed via OpenAI Batch (`0.5x` confirmed on pilot) and reports both batch and equivalent `1.0x` list unit costs.
- **Public dev-set caveat:** LongMemEval-S is a public benchmark dataset. While retrieval, prompt construction, and judging are strictly paired across arms, results on LongMemEval-S should be read alongside sealed-world benchmarks (such as Live Recall Phase 2, Cat 37, and Cat 40).

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
- Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Changelog

### 2026-12-05: Initial Row 2 LongMemEval-S refresh results on gbrain v0.60.806.0

Published full 470-Q strict retrieval recall@5, 500-Q `gbrain-v060806` vs `plain-pg-hybrid`, and 150-Q `whole-history-paste` (`seed 42`) results across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon`, with cross-family judges (`gemini:gemini-4-neon` and `openai:gpt-6.2-astra`) verified by blind three-family R138 model panels (checked by a model panel, not people).
