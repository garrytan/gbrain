# Preregistration: Changing-facts confirmation on gbrain v0.60.809.0 (BG1-C2)

Registered 2026-12-06. Tracking issues: GST-2853 (parent), GST-5235. Registry: [preregistrations.d/bg1-c2-v060809.json](preregistrations.d/bg1-c2-v060809.json).

Target build: **`gbrain v0.60.809.0`** (`2006bf8fa90e10c44f173e8a0519f7d5f7966708`), frozen before any paid cell runs. This confirmation re-tests the existing published changing-facts benchmark ([BG1](2026-11-15-changing-facts-battleground-results.md) and [BG1-C](2026-11-19-changing-facts-confirmation-results.md)) on 40 newly minted sealed worlds rather than minting an unrelated task set, because `gbrain v0.60.809.0` cleared the GST-2853 public `dev20` bar with 480/480 (100.0%) accuracy and exposure on time-indexed questions (`S6` to `S8`, +2.9 points ahead of both comparators) and 788/800 (98.5%) on current facts (`S1` to `S5`, +4.4 points ahead of the memory-bank server and +2.9 points ahead of the extract-first server). Where this plan is silent, the [BG1-C preregistration](2026-11-19-changing-facts-confirmation-preregistration.md) governs.

## Question and decision (R97)

On 40 newly minted, sealed changing-facts worlds (~200,000 tokens each, 64 questions per world, 2,560 questions total), does `gbrain v0.60.809.0` at an 8,000-token reading budget beat the memory-bank server (`ext-memory-bank`, `recipe`) and the extract-first server (`ext-extract-first`, `common`) on:

- **what is true now** (`S1` to `S5`: updated, corrected, repeated stale, conflicting sources, withdrawn; 40 questions per world), and
- **questions about the past** (`S6` to `S8`: as of a date, as known at a date, history in order; 24 questions per world)?

Each of the four comparisons (`now|memory-bank`, `now|extract-first`, `past|memory-bank`, `past|extract-first`) gets one frozen verdict word from `eval/runner/bg1/confirm.ts`: **ahead**, **behind**, **level within 3 points**, **not behind by 3 points or more**, or **no measurable difference**. `eval/runner/bg1/verdict.ts confirm --set BG1-C2` selects the first matching row of the frozen outcome table:

| # | Result (first match wins) | What we publish | README changing-facts line | What happens next |
|---|---|---|---|---|
| 1 | **Incomplete:** any comparison exceeds the 5% drop cap, any row falls below the 0.90 context fill gate, or either gating judge fails its R138 blind panel check | Each comparison marked descriptive (or held unchecked on judge failure); no headline claim | "A confirmation on new sealed worlds (`gbrain v0.60.809.0`) was incomplete: <reason>." Prior BG1/BG1-C rows stay | Diagnose and repair by dated amendment; never rerun to flip a verdict |
| 2 | **Any comparison behind** | Losses lead the headline and bullets, followed by the remaining comparisons | Losing comparisons first, labelled `gbrain v0.60.809.0, BG1-C2`, with BG1 and BG1-C rows below | Losing class per-kind rows and entity-scoped exposure go to gbrain maintainers as issues |
| 3 | **All four comparisons ahead** | "gbrain leads the two leading memory servers on changing facts" with all four intervals | Same headline and four comparisons, labelled `gbrain v0.60.809.0, BG1-C2`, with BG1 and BG1-C rows below | Close GST-2853; gbrain maintainers hear the lead held on fresh sealed worlds |
| 4 | **Both servers ahead in one class, none behind** | "gbrain leads both servers on <class>" followed by the other class's readings | Same summary, labelled `gbrain v0.60.809.0, BG1-C2`, with BG1 and BG1-C rows below | Send the non-leading class's per-kind rows and exposure to gbrain maintainers |
| 5 | **Any comparison ahead, none behind** | Leading comparisons first, then the remaining comparisons | Same summary, labelled `gbrain v0.60.809.0, BG1-C2`, with BG1 and BG1-C rows below | Send every non-leading comparison's per-kind rows and exposure to gbrain maintainers |
| 6 | **None ahead and none behind** | "gbrain is level with the two leading memory servers on changing facts" if all four are level within 3 points, else each comparison's reading | Same summary, noting where `level within 3 points` or `not behind by 3 points or more` replaces prior `behind` | Send per-kind rows and exposure for all four comparisons to gbrain maintainers |

## Worlds and custody

BG1-C2 uses a fresh, strictly disjoint sealed slot namespace: **slots `bg1-101` through `bg1-166`** (66 mint slots planned by `changing-facts-gen@1` from BG1's custody seed and private phrasing; zero overlap with BG1 `bg1-001`..`bg1-030` or BG1-C `bg1-031`..`bg1-096`). Worlds are rendered by `gemini:gemini-3.8-flash` and validated by `gemini:gemini-3.8-flash` plus `anthropic:claude-haiku-5-5` in owner custody (`eval/custody/bg1/mint.sh --bg1c2`), keeping the **first 40 worlds that pass validation in slot order** pinned in [eval/decisions/datasets/bg1c2-manifest.json](../../eval/decisions/datasets/bg1c2-manifest.json) and listed in [eval/decisions/splits/bg1c2.json](../../eval/decisions/splits/bg1c2.json). Counted runs execute in 8 launch units of 5 kept worlds (`Half 1`: units 0–3, worlds 1–20; `Half 2`: units 4–7, worlds 21–40).

## Systems, readers, execution design, and judges

- **Systems under test (8,000-token reading budget):**
  - `gbrain`: `v0.60.809.0` (`2006bf8fa90e10c44f173e8a0519f7d5f7966708`), `rs1-stable` (`GBRAIN_F6=1`, shipped internal `anthropic:claude-haiku-5-5`, `voyage:voyage-4`, `voyage:rerank-3-lite`).
  - `ext-memory-bank`: `recipe` (pinned lock, shipped internal `openai:gpt-4o-mini`, tested strictly as `system-internal`).
  - `ext-extract-first`: `common` (pinned lock, shipped internal `openai:gpt-4.1-mini` and `openai:text-embedding-3-large`, tested strictly as `system-internal`).
- **Four readers under test (R54) via 1 live pass + 3 frozen-context re-reads:** Because retrieval and context packing (`mode: "packed"`) are 100% reader-independent, each system runs **one live retrieval and read pass with `anthropic:claude-opus-5-5`** (`effort: medium`), freezing `contexts.ndjson`. The three other readers — **`particle:particle-1`** (primary low-cost), **`openai:gpt-6.2-sol`**, and **`gemini:gemini-4-neon`** — re-read those exact byte-identical frozen contexts via `eval/runner/q1/reread-cell.ts --manifest bg1c2 --half 1|2` (verifying `prompt_sha256` and `context_sha256`). Every reader sees identical retrieved memory.
- **First result table (Table 1):** Shows **`claude-opus-5-5`** and **`particle-1`** first with overall accuracy and cost per correct answer, followed by **`gpt-6.2-sol`** and **`gemini-4-neon`**, with class, per-stratum (`S1`–`S8`), per-reader, and entity-scoped exposure tables directly beneath.
- **Cross-family gating judges (zero self-judging; zero `gpt-4o`/`gpt-4o-mini` in any chosen role):** Every answer gets exactly one cross-family gating judge under the `bg1` instrument (`PER_READER_JUDGE_SETTINGS`: `effort: medium`, `max_tokens: 8000`, `descriptive_view: false`):
  - **`openai:gpt-6.2-astra`** grades `claude-opus-5-5`, `particle:particle-1`, and `gemini-4-neon`.
  - **`anthropic:claude-opus-5-5`** grades `gpt-6.2-sol`.
- **R138 blind 3-family model-panel judge calibration:** Before counted results publish, each gating judge is verified on a stratified blind draw of **at least 120 outputs** (covering all three systems, both question classes, and both verdicts) using `eval/runner/bg1/panel-check.ts` and `eval/runner/stats/panel.ts` (weight `1.0` per active provider family; `kappa >= 0.6` on `>= 100` decided items, `<= 15%` `cant_tell` drop share, `<= 1%` per-voter failure share, per-arm error rates reported, published as *"checked by a model panel, not people"*):
  - **`openai:gpt-6.2-astra` panel** (excluding OpenAI and Google so zero Google voters score `gemini-4-neon` rows): `anthropic:claude-opus-5-5` (weight `1.0`, Anthropic API), `xai:grok-4.7` (weight `1.0`, blind external votes), and `deepseek:deepseek-v4-pro` (weight `1.0`, blind external votes); an Opus-self-vote-excluded sensitivity is also reported on `claude-opus-5-5` rows.
  - **`anthropic:claude-opus-5-5` panel** (excluding Anthropic and OpenAI so zero OpenAI voters score `gpt-6.2-sol` rows): Google (`gemini:gemini-4-neon` `0.5` + `gemini:gemini-4-carbon` `0.5` = weight `1.0`, Gemini API), `xai:grok-4.7` (weight `1.0`, blind external votes), and `deepseek:deepseek-v4-pro` (weight `1.0`, blind external votes).

## Pilots (R111), confirmatory estimator, and interim look (R113)

- **Pilots (`BG1C2-smoke` on `bg1-dev-01`, <=10% per arm):** Every arm runs its live Opus cell plus all three frozen-context re-reads (`particle-1`, `gpt-6.2-sol`, `gemini-4-neon`) on public dev world `bg1-dev-01` before Half 1, checking: (1) all 64 questions answered and graded by every reader's mapped judge plus nonzero gbrain brain counts (`tagged_facts`, `slotted_facts`, `changing_slots`) and nonzero comparator stored memories; (2) both R138 blind panel checks passing; and (3) per-world run cost within `1.5x` planned rate and mint supply rate `<= 504` Gemini requests per kept world across slots `bg1-101`..`bg1-105`. A comparator whose pilot fails may be omitted with its reason; `gbrain` cannot be omitted.
- **Confirmatory estimator and half-N interim look:** Within each world, per-question scores are averaged across the four readers on the common answered set, then paired world-cluster t-statistics (`df = 19` at Half 1, `df = 39` at Final) map to exact one-sided normal `z` scores tested by step-down Holm-Bonferroni (`alpha = 0.05/4 .. 0.05/1`) with **O'Brien-Fleming two-look bounds** (look bounds `3.183, 3.026, 2.797, 2.373`; final bounds `2.250, 2.140, 1.977, 1.678`). One planned interim look runs after **Half 1 (20 of 40 worlds, units 0–3)**, with **futility stop** when conditional power for "ahead" falls below `0.10` under the `v0.60.809.0` `dev20` planned effects (`+4.4`, `+2.9`, `+2.9`, `+2.9` points). The run stops at Half 1 only if every running comparison has crossed its bound or is futile and none is descriptive; otherwise Half 2 runs to 40 worlds. Simultaneous one-sided bounds (`alpha = 0.05/4`) govern the 3-point equivalence and non-inferiority readings, with worst-case missingness sensitivity and restricted wild cluster bootstrap-t reported alongside.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
