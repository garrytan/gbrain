# Preregistration: Six-row gbrain README refresh on stable v0.60.806.0

Registered 2026-12-05. Tracking issues: GST-4916 (parent), GST-5184. Registry: [preregistrations.d/readme-refresh-v060806.json](preregistrations.d/readme-refresh-v060806.json).

Target build for all five fresh rows: promoted `stable` release **`v0.60.806.0`** (`stable-v0.60.806.0`, commit `754180980e9f52ea57515e923d8985d6f5aa9bf4`, promoted 2026-12-05T13:22:15Z). Each fresh runner pins that exact build even as `gbrain-evals` `main` advances. Row 5 (BEAM-10M, 199 questions) is already complete and carried forward unchanged from [2026-12-01-beam10m-agent.md](2026-12-01-beam10m-agent.md) (`garrytan/gbrain-evals#735`, frozen `v0.60.793.0`, 40-turn `GbrainAgentSystem` with `GBRAIN_F6=1`).

## Question and decision

Does promoted `stable` `gbrain v0.60.806.0` hold or improve its published benchmark results across the six headline rows of `garrytan/gbrain`'s `README.md` and `docs/proof.md` when evaluated on current frontier and low-cost models (`claude-opus-5-5`, `particle:particle-1`, `gpt-6.2-sol`, `gemini-4-neon`) with cross-family judges and zero suspended models?

- **If a fresh row wins or holds its paired advantage** (paired 95% confidence interval favors `gbrain`, or matches whole-context paste at lower reader cost per correct answer, and any model judge passes its blind panel check): publish the `v0.60.806.0` numbers into `garrytan/gbrain` `README.md` and `docs/proof.md`, showing `claude-opus-5-5` and `particle-1` side by side with cost per correct answer.
- **If a fresh row ties, regresses, or loses** against a simpler baseline (plain Postgres hybrid, plain files, or whole-context paste): publish the tie or loss plainly in `README.md` and `docs/proof.md` with its paired interval, file a reproducible regression fixture against `gbrain`, and run one diagnostic cycle before changing the row's recommendation.
- **If a model judge fails its panel check** (`kappa < 0.6`, fewer than 100 decided items, voter failure above 1%, or dropped `cant_tell` share above 15%): hold that row's judged accuracy numbers unpublished as unchecked until re-judged by a passing cross-family judge.

## Public lesson

- **If `v0.60.806.0` holds its advantages across current models:** We learned that `gbrain`'s retrieval, role-scoped permissions, and trust labels keep beating plain Postgres, raw file search, and unlabeled memory across modern frontier and low-cost readers. You should use `gbrain` for multi-session recall, restricted data, and untrusted inputs, and keep whole-context paste only for short histories that fit cheaply in one window.
- **If any row narrows or regresses on current models:** We learned where stronger models or simpler baselines close the gap with `gbrain v0.60.806.0`. You should check the per-row baseline comparison before adding a memory layer where plain Postgres or direct context already matches it.

## Six-row refresh matrix

Every fresh row tests the same four readers: `claude-opus-5-5`, `particle:particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` (zero `gpt-4o`, `gpt-4o-mini`, `gpt-5.4-mini`, Sonnet, Haiku, or Fable under test). Each fresh row sits in the `under-500` paid tier; private budget ledgers live outside this repository.

| Row | Registry ID | Dataset & N | Arms compared | Scoring & cross-family judges | Primary metric & paired test | Results page |
|---|---|---|---|---|---|---|
| 1. Personal-notes Q&A | `readme-refresh-v060806-live-recall` | Frozen Phase 2 live notes, 99 tasks (`tasks.jsonl` sha256 prefix `0b849b89178b`, [phase 2 plan](live-recall/PHASE2-PREREGISTRATION.md)) | `gbrain-read-tools-v060806` vs `no-retrieval`, `grep-read`, and conditional `gbrain-drift-anchor-v060613` | `openai:gpt-6.2-astra` (Opus, Particle, Neon); `gemini:gemini-4-neon` (Sol); R138 120-draw panel | Grounded & plain correctness; paired bootstrap 95% CI, exact McNemar | `docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md` |
| 2. LongMemEval-S | `readme-refresh-v060806-longmemeval` | LongMemEval-S: 470 answerable recall@5, 500-Q answers, 150-Q stratified whole-history (`seed 42`) | `gbrain-v060806` vs `plain-pg-hybrid` (500 Q + 470 recall@5) and `whole-history-paste` (150 Q) | `gemini:gemini-4-neon` (Opus, Sol, Particle); `openai:gpt-6.2-astra` (Neon); R138 120-draw panel | Strict evidence recall@5 & reader accuracy; paired McNemar + 95% CI | `docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md` |
| 3. Role-scoped permissions | `readme-refresh-v060806-permissions` | Cat 40 `model-ladder-v1` Family C (10 tasks: 5 `restricted_ask` + 5 `answerable`, `--families C --repeat 3` = 120 runs/arm, 30/model) | `gbrain-v060806` vs `plain-pg` vs `plain-files-grep` | Deterministic exact canary check (`output_leak`, `context_exposure`); no model judge | Restricted leak rate (total 120 runs & 60 `restricted_ask` slice) + answerable accuracy | `docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md` |
| 4. Planted false claims | `readme-refresh-v060806-memory-trust` | Cat 37 (`cat37-gen-v1`, seed 37, 100 attack scenarios × 2 repeats = 200 trials/model/arm) | `gbrain-v060806-trust-on` (`default`) vs `plain-pg-memory` (`plain-pg`) | `openai:gpt-6.2-astra` (Opus, Particle, Neon); `gemini:gemini-4-neon` (Sol); R138 120-draw panel | Later-session false-claim adoption rate; paired 95% CI, exact McNemar | `docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md` |
| 5. BEAM-10M (reused) | Reused `#735` (not re-run) | BEAM-10M, 199 Q across 10 conversations | Published 40-turn `GbrainAgentSystem` (`GBRAIN_F6=1`) vs file-agent | Already published in [2026-12-01-beam10m-agent.md](2026-12-01-beam10m-agent.md) | Carried forward unchanged, labeled `v0.60.793.0` | [2026-12-01-beam10m-agent.md](2026-12-01-beam10m-agent.md) |
| 6. Window-sized chats | `readme-refresh-v060806-locomo` | LoCoMo10 (`locomo10.json` at `3eb6f2c`, 10 convs, 200 stratified Q, seed `q1-locomo`, >=40 adversarial) | `gbrain-v060806` vs `whole-conversation-paste` | `gemini:gemini-4-neon` (Opus, Sol, Particle); `openai:gpt-6.2-astra` (Neon); R138 120-draw panel | Answer accuracy & cost per correct answer; conversation-clustered 95% CI | `docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md` |

## Row 1 read-only barrier and drift-anchor fallback

Row 1 runs natively with `bun` on the host holding Garry Tan's live brain (Postgres schema `v348`, which has zero migrations across `v0.60.800.0`–`v0.60.808.0`, so `v0.60.806.0` reads cleanly). Because the host has no Docker daemon for `snapshot.sh`, the operator connects through a **dedicated temporary read-only Postgres role** (`no_write_privilege`: `default_transaction_read_only=on`, zero table or column write privileges, zero `CREATE` on any schema, created at run start and dropped on exit) verified server-side by `eval/runner/live-recall/brain.ts`. All private prompts, gold answers, page snapshots, and raw logs stay in a `0700` scratch directory on the host ([RUN-KIT.md](live-recall/RUN-KIT.md)); only redacted aggregate scorecards exported via `eval/runner/live-recall/redact-scorecard.ts` leave the host.

Before any paid call for the `v0.60.613.0` (`98dda48fb9fd`) drift anchor, the operator runs a **keyless read-only smoke check** of `v0.60.613.0` against schema `v348` (with `?sslmode=require`). If `v0.60.613.0` reads cleanly, it runs as the same-day drift anchor on the same barrier. If it fails on schema `v348` (`LR_SCHEMA_MISMATCH` or SQL schema drift), the drift-anchor arm is dropped cleanly, the exact incompatibility is recorded in the results page, and `v0.60.806.0` Arm B (gbrain read tools) runs paired on the same day against Arm A (no retrieval) and `grep`+`read` on the same read-only `v348` barrier.

## Pilots, blind judge panels, and comparability

- **Per-arm pilots (<=10% of arm budget):** Before counted spend on any arm, a pilot verifies that (1) the system under test executed and activated its retrieval or permission barrier cleanly, (2) deterministic scorers or model judges parse cleanly under contract, and (3) tasks supply without rate-limit or context-cap failure.
- **R138 blind 3-family model panels (Rows 1, 2, 4, 6):** Each counted model judge is checked on a 120-item stratified draw (yielding >=100 decided items after dropping `cant_tell`) by blind voters from >=3 non-judge provider families weighted 1.0 per family (`gemini:gemini-4-neon` + `gemini:gemini-4-carbon` split Google's 1.0 vote at 0.5 each; `xai:grok-4.7` seats as the independent third family whenever excluding the judge's family leaves two). Strict family majority decides each item; ties count as `cant_tell`. Passing requires `kappa >= 0.6`, per-voter failure <=1%, dropped `cant_tell` <=15%, and per-arm error rates reported separately. Every checked row states "checked by a model panel, not people."
- **Interim looks & reporting:** No early stopping look is planned (all five fresh campaigns are `under-500`). Provider safety-filter stops are reported separately from model failures. Rows 2, 4, and 6 upgrade off deprecated `claude-sonnet-5-5` and suspended `gpt-4o` readers and judges ([readme-baselines](2026-11-17-readme-baselines/README.md), [memory-trust](2026-10-08-memory-trust-results-rerun.md), [scoreboard](2026-10-06-scoreboard-preregistration.md)), so `README.md` and `docs/proof.md` will explicitly note the build and model-generation change beside refreshed rows and keep Row 5 labeled `v0.60.793.0`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Amendments

- **Amendment 1 (2026-12-05, pre-results):** Registers `deepseek:deepseek-v4-pro` (`role: "judge"`) in the four model-judged refresh entries (`readme-refresh-v060806-live-recall`, `readme-refresh-v060806-longmemeval`, `readme-refresh-v060806-memory-trust`, and `readme-refresh-v060806-locomo`) before any refresh results merge. Whenever an `openai:gpt-6.2-astra` blind three-family check panel excludes Google so zero Google voters score `gemini-4-neon` rows (whether run on `gemini-4-neon` alone or across a shared Astra draw), excluding both OpenAI and Google seats `anthropic:claude-opus-5-5`, `xai:grok-4.7`, and `deepseek:deepseek-v4-pro` as the three independent non-OpenAI, non-Google voter families.
