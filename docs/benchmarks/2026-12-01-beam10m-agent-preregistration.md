# BEAM-10M 40-turn gbrain agent: preregistration

Written on 2026-12-01 for `GST-4551` (`gbev-audit` A1, Phase 2), the first of two pull requests per experiment (R77:
this preregistration, then one results pull request). No counted S1 cell, no R111 `v0.60.793.0` pilot and no R138
judge-calibration panel run have started. Only the prior Stage-0 mechanical smoke on public BEAM-1M dev conversation
`1m-16` (at `v0.60.791.0`) ran to validate the Phase 1 harness (`#711`) before this plan was frozen. This file is
frozen by its merge commit; any change after launch is a dated amendment under [Amendments](#amendments), never an edit
to the frozen text.

## Question

On sealed BEAM-10M (10 conversations of about 10 to 11 million tokens each, 199 confirmatory questions, never used to
tune gbrain), does letting frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) and `particle-1` (in
its own isolated cell) drive gbrain's 40-turn interactive agent tools (`query` with the 5,500-token facts block,
`search`, `get_page`, and `recall`, with `GBRAIN_F6=1` conversation fact extraction at gbrain `v0.60.793.0`) close or
overturn `baseline-file-agent`'s lead over single-shot gbrain retrieval?

The published BEAM-10M loss (`55.2%` vs `67.4%`, `−12.2` percentage points, 95% interval `−18.4` to `−6.4`, Opus 5.5
frontier view in [BEAM-10M on gbrain's newest release](2026-11-19-beam10m-newest/results/README.md)) pitted a single
bare gbrain `query {}` call returning an average of 7.5 rows against a 40-turn interactive file-search agent
(`list_dir`, `grep`, `read_file`). Matching both sides on the exact same 40-turn agent loop (`AGENT_ARM_PARITY`) tests
whether the gap came from single-shot retrieval or from gbrain's index and tools themselves.

## Public lesson

- **If the 40-turn gbrain agent closes the gap or beats `baseline-file-agent`:** "We learned that giving a frontier
  agent gbrain's interactive search, recall and page-reading tools closes (or overturns) the BEAM-10M gap that passive
  single-shot `query {}` retrieval lost to a `grep` file agent. You should wire gbrain's interactive tools into your
  agent loop rather than injecting one-shot `query` context on multi-million-token chat logs."
- **If the 40-turn gbrain agent stays behind `baseline-file-agent` or cannot be separated from single-shot retrieval:**
  "We learned that even with 40 interactive tool turns, `recall` and `GBRAIN_F6=1` fact extraction, gbrain still trails
  a plain `list_dir`/`grep`/`read_file` agent on 10-million-token chat logs (or adds too little to resolve on 10
  conversations). You should keep a plain file-search agent as your default baseline on very long chat histories until
  gbrain fixes the retrieval and synthesis failure modes this run surfaces."

## Evidence class

**Held-out confirmation** on sealed BEAM-10M `S1` (`eval/decisions/splits/beam-10m.json`, exposure `E0`: never used to
tune gbrain) for the primary Opus 5.5 paired comparison against frozen S1 `baseline-file-agent`, paired with
cross-build comparisons against frozen S1 single-shot `bn10-newest` (`v0.60.748.0`) and new-model descriptive rows for
`gemini-4-neon`, `gpt-6.2-sol`, and `particle-1`.

Public BEAM-1M dev conversation `1m-16` (`S2b-ingest`, exposure `E2`) is used solely for Stage-0 mechanical smoke
verification, R111 per-arm pilots, and R138 blind judge calibration, never for confirmatory BEAM-10M claims.

## Build and data

- **gbrain release pinned for launch (R100):** `v0.60.793.0`, commit `e463caf114003cae24ad9570b7064a32a6934c31`,
  installed `node_modules/gbrain` deterministic package content SHA-256
  `221a4a41a3b76ecb0bf508a1702293331c3d4516a2f955c198b0c80883464ff9` (newest tag on `garrytan/gbrain` `master` checked
  via `git ls-remote --tags` on 2026-12-01). Tags are checked once more immediately before the first counted S1 shard
  starts; if a newer master tag exists then, moving to it requires a dated amendment, manifest re-pin and passing
  `1m-16` pilot. Once the first counted S1 shard starts, the gbrain build freezes for both counted cells
  (`s1.gbrain-defaults.bn10-agent` and `s1.gbrain-defaults.bn10-agent-particle`).
- **gbrain-evals harness:** Phase 1 40-turn in-process `GbrainAgentSystem` + metering-proxy + `GBRAIN_F6=1` + `recall`
  wiring landed in `#711` (`ea315b85fef5`), `v0.60.793.0` repo pin in `#712` (`93423af9303e`), and the `BN10-agent`
  manifest pin alignment to `v0.60.793.0` lands on `main` before launch. The exact runner commit SHA and campaign
  manifest hash (verified on and off the custody host) are recorded in Amendment A1 (Freeze) before the first counted S1
  shard starts.
- **Confirmatory dataset (`S1`):** `eval/decisions/splits/beam-10m.json` (salt `gbrain-evals-heldout-split-v1`), 10
  sealed BEAM-10M conversations (`10m-1` through `10m-10`, about 110M tokens and 70,000 messages total), 200 raw
  questions, **199 scheduled confirmatory questions** after the existing preregistered exclusion of `10m-1:abstention:0`
  (exposed 2026-10-06; kept out of confirmatory denominators).
- **Public pilot and calibration dataset (`S2b-ingest` / BEAM-1M dev):** `eval/decisions/splits/beam-1m.json` (dev
  conversations only, led by `1m-16`, 928 sessions / 926,773 cl100k tokens, stratified 10-question pilot selection with
  seed `q1-ingest-probe`, plus additional public BEAM-1M dev conversations as needed to supply 130 rubric items per
  judge for R138 calibration).

### Prior Stage-0 mechanical smoke (R139: mechanics verified, clean `PASS` receipt required at pilot)

Before this preregistration was written, the Phase 1 harness (`#711`) ran live Stage-0 verification on public `1m-16`
at `v0.60.791.0` (`bn10-agent-stage0` and confirmation `bn10-agent-stage0-f6fix`, zero `particle-1` calls, all
Ubicloud VMs destroyed):

- The first Stage-0 pass caught a real F6 conversation-page formatting bug (`bold-name-no-time` vs `shim.py`'s
  `imessage-slack` format skipping 574 of 928 sessions, 61.9%), which was fixed in `#711`.
- The confirmation run (`bn10-agent-stage0-f6fix`) verified `f6_build.ok = true` with **928 of 928** `1m-16` pages
  processed, 0 skipped, 0 failed, and **4,726 facts** inserted in one pass; **100% unforced gbrain tool activation**
  across `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon` on all 17 scored answers (104 tool calls, 0 failed
  calls); and fail-closed budget enforcement when Gemini's 6th question stopped against the smoke ledger limit.
- **Actual Stage-0 runner verdict:** Because Gemini's 6th question stopped on the smoke cap (leaving 17 of 18 expected
  answers scored), `eval/runner/bn10/stage0-smoke.ts` marks a stopped cell with fewer scored than expected answers as
  `r139_verdict: "FAIL"`, not `PASS`. Keeping the cap intact proved fail-closed enforcement rather than end-to-end
  completion. Therefore, the pre-counted `v0.60.793.0` `1m-16` pilot for `whole-agent` must finish every expected
  answer across all three frontier readers with zero budget stops and emit a complete `r139_verdict: "PASS"` receipt
  before Stage 0 is treated as cleared and before any counted S1 shard launches.
- **Target-set baseline ceiling (R139 `<75%`):** On the sealed target set `S1`, published `baseline-file-agent` sits at
  **67.2%** (three-reader Q1 mean on 199/199, 95% interval `64.0%` to `70.7%`; `67.4%` on Opus 5.5 frontier view;
  `71.3%` on Opus 5.5 bridge view), well below the 75% ceiling.

## Arms

Both agent arms share the exact same Cat 40 execution loop (`AGENT_ARM_PARITY` in
`eval/runner/systems/gbrain-agent.ts` and `eval/runner/systems/file-agent.ts`): `max_turns = 40`, reasoning effort
`medium`, `max_tool_chars = null` (untruncated tool results), prose `submit_answer`, output token limits of 8,192
(Anthropic) and 16,000 (OpenAI, Gemini, Particle), user turn format `Current Date: <query time>\nQuestion: <question>`,
and metering-proxy containment failing closed on any out-of-proxy URL. They differ only in the tools exposed and the
system prompt naming them.

### 1. `whole-agent` (frontier cell `s1.gbrain-defaults.bn10-agent`, block `BN10-agent`)

- **System:** In-process `GbrainAgentSystem` on gbrain `v0.60.793.0` (`e463caf11400`), 10 S1 shards (one conversation
  per shard). Every shard verifies `GBRAIN_SHA`, installed version `0.60.793.0`, and `GBRAIN_PACKAGE_SHA256` before
  ingest and refuses on any mismatch.
- **Brain build:** One conversation page per session (`chat/<id>`, ISO event date, `imessage-slack` speaker-turn
  formatting), `facts.default_visibility = 'world'`, `GBRAIN_F6=1` conversation fact extraction
  (`runExtractConversationFactsCore` using gbrain's shipped default utility model `anthropic:claude-haiku-5-5` under
  `GBRAIN_F6_EXTRACT_CAP_USD`), `repair safe-chunks`, fact index, and gbrain's shipped default embedder
  (`voyage:voyage-4`) and reranker (`voyage:rerank-3-lite`). Any non-budget `f6_build.ok !== true` halts the shard
  fail-closed before answers or judges run. No long-lived idle server runs, so idle upkeep cannot mutate the brain
  mid-shard.
- **Tools (`GBRAIN_AGENT_F6_TOOLS`):** `query` (defaulting `token_budget: 5500` when the caller omits `token_budget` so
  `search.query_facts_block` activates, while honoring any explicit `token_budget`), `search`, `get_page`, and `recall`,
  dispatched in-process through gbrain's MCP `buildToolDefs` / `dispatchToolCall` with `takes` holders `world`.
- **System prompt:** `GBRAIN_AGENT_F6_SYSTEM` (SHA-256
  `2de2d94b6d0a0ede7977841663c562153ab12ecfe456e0f0eb184be006250c60`).
- **Readers (frontier, zero `PARTICLE_API_KEY` on cell or VM):**
  - `anthropic:claude-opus-5-5` (effort `medium`, max output 8,192)
  - `openai:gpt-6.2-sol` (effort `medium`, max output 16,000)
  - `gemini:gemini-4-neon` (effort `medium`, max output 16,000)

### 2. `whole-agent-particle` (isolated cell `s1.gbrain-defaults.bn10-agent-particle`, block `BN10-agent-particle`)

- **System:** Identical `GbrainAgentSystem` (`v0.60.793.0`, `GBRAIN_F6=1`, same four tools, same prompt SHA-256
  `2de2d94b6d0a0ede7977841663c562153ab12ecfe456e0f0eb184be006250c60`, same 40-turn loop, 10 S1 shards).
- **Isolation:** Kept in its own cell and block so frontier units never carry `PARTICLE_API_KEY` and `particle-1` runs
  strictly inside a crew-granted paid Particle window (`--paid-window`).
- **Reader:** `particle:particle-1` (effort `medium`, max output 16,000).
- **Brain-build reuse rule:** Each S1 conversation's `v0.60.793.0` brain build is identical for `whole-agent` and
  `whole-agent-particle`. If `whole-agent-particle` reads a verified, read-only byte snapshot of the `v0.60.793.0` brain
  built by `whole-agent` for the same conversation (to avoid redundant fact-extraction calls), Amendment A1 (or a
  pre-Particle dated amendment) records the snapshot hash verification procedure before launch, and shared brain-build
  cost is still reported once beside the first table; otherwise each shard builds the identical `v0.60.793.0` brain under
  its own ledger.

### 3. `baseline-file-agent` (comparator, frozen S1 `s1.baseline-file-agent.baseline.whole-agent`)

- **System:** 40-turn `FileAgentSystem` (`list_dir`, `grep`, `read_file` over dated `YYYY/MM/DD/<id>.md` Markdown
  files; prompt `FILE_AGENT_SYSTEM`, SHA-256 `2144502121e3f949d3b867439e4dd29af0ad8d8253718bae48d760607c713920`).
- **Frozen on S1 (not re-run for Opus 5.5):** `baseline-file-agent` reads only raw Markdown files with zero gbrain
  dependency, so no gbrain release changes its answers. Its frozen S1 `claude-opus-5-5` answers (199/199 scheduled, 6
  `context_overflow` product failures scored 0) were published in Q1 (`71.3%` bridge `gpt-4.1-mini`; three-reader Q1 mean
  `67.2%`, 95% interval `64.0%` to `70.7%`) and re-judged in `bn10-newest` (`67.4%` frontier `gpt-6.1-sol`).
- **Same-judge custody alignment:** Before computing the primary paired contrast, those 199 frozen S1 `claude-opus-5-5`
  `baseline-file-agent` answers are re-judged in custody by `openai:gpt-6.2-astra` at `PER_READER_JUDGE_SETTINGS`
  (medium effort, 8,000 max output tokens) so both arms of the primary pair share the identical current-generation
  frontier judge and settings.

### Frozen single-shot `BN10` reference rows (secondary cross-build comparison)

To separate the impact of moving from single-shot retrieval to the 40-turn agent loop, we also compare against the
frozen single-shot `bn10-newest` S1 rows measured on `v0.60.748.0`
([results](2026-11-19-beam10m-newest/results/README.md)):

- `whole` (bare `query {}`, 7.5 avg rows): Opus 5.5 `55.2%` frontier / `57.4%` bridge, GPT-6.2 Sol `46.7%` / `56.2%`,
  `particle-1` `49.9%` / `55.6%`.
- `P` (8,000-token packed): Opus 5.5 `59.1%` / `60.7%`, GPT-6.2 Sol `54.8%` / `58.8%`, `particle-1` `53.6%` / `55.8%`.

For exact same-judge pairing, stored `bn10-newest` Opus 5.5 `whole` (and `P`) answers are re-judged in custody by
`openai:gpt-6.2-astra` and stored `bn10-newest` `particle-1` `whole` (and `P`) answers are re-judged in custody by
`anthropic:claude-opus-5-5` at `PER_READER_JUDGE_SETTINGS`. Stored `bn10-newest` `gpt-6.2-sol` answers were already
judged by `anthropic:claude-opus-5-5` at the identical `PER_READER_JUDGE_SETTINGS` and are reused directly.

### What is same-S1 paired vs cross-build vs new-model descriptive

| Comparison | Readers | Judge alignment | Evidence label |
|---|---|---|---|
| `whole-agent` (`v0.60.793.0`) vs frozen `baseline-file-agent` | `claude-opus-5-5` | Identical `openai:gpt-6.2-astra` (re-judged in custody) | **Primary confirmatory** (same S1, same reader, same judge) |
| `whole-agent` / `whole-agent-particle` (`v0.60.793.0`) vs frozen `bn10-newest` `whole` and `P` (`v0.60.748.0`) | `claude-opus-5-5`, `gpt-6.2-sol`, `particle-1` | Identical per-reader frontier judge (`gpt-6.2-astra` on Opus; `claude-opus-5-5` on Sol and `particle-1`) | **Same-S1 paired, cross-build** (bundles 40-turn agent + 45-release delta & clean F6 ingest) |
| `whole-agent` (`v0.60.793.0`) on `gemini-4-neon` | `gemini-4-neon` | `openai:gpt-6.2-astra` (no prior S1 `gemini-4-neon` baseline exists) | **New-model descriptive** |
| `whole-agent` on `gpt-6.2-sol` and `whole-agent-particle` on `particle-1` vs Q1 `baseline-file-agent` | `gpt-6.2-sol`, `particle-1` vs Q1's `gpt-6.1-sol` / `claude-sonnet-5-5` | Different readers; never subtracted as paired | **Descriptive standalone rows** |
| Multi-reader means (3-frontier mean, 4-reader mean) | Opus + Sol + Neon (+ `particle-1`) | Frontier per-reader judges | **Descriptive summary** (never subtracted directly from Q1's 67.2% 3-reader mean) |

## Judges and amended R138 calibration

### Primary cross-family frontier judges (`BN10_AGENT_JUDGES`)

No model judges its own provider family's counted rows, no Google model judges `gemini-4-neon`, `particle-1` never
judges any counted row, and neither `gpt-4o` nor `gpt-4o-mini` is used in any role. All primary frontier judgments run
at `PER_READER_JUDGE_SETTINGS` (`effort: "medium"`, `max_tokens: 8000`) under BEAM's rubric instrument.

| Reader under test | Primary gating judge | Historical bridge (descriptive only; decoupled before launch) |
|---|---|---|
| `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | `openai:gpt-4.1-mini` (separate descriptive pass only) |
| `openai:gpt-6.2-sol` | `anthropic:claude-opus-5-5` | `openai:gpt-4.1-mini` (separate descriptive pass only; same provider family as Sol so never gating) |
| `gemini:gemini-4-neon` | `openai:gpt-6.2-astra` | `openai:gpt-4.1-mini` (separate descriptive pass only) |
| `particle:particle-1` | `anthropic:claude-opus-5-5` | `openai:gpt-4.1-mini` (separate descriptive pass only) |

- **`openai:gpt-4.1-mini` decoupling requirement before launch:** In the current `eval/runner/q1/cells/bn10.ts`
  definitions, `descriptive_view` is not yet disabled, so `eval/runner/q1/cell.ts` currently schedules
  `openai:gpt-4.1-mini` on every scored answer and `requiredJudges` treats a missing bridge judgment as incomplete.
  Before any counted S1 shard launches, the launch branch must set `descriptive_view: false` on both
  `s1.gbrain-defaults.bn10-agent` and `s1.gbrain-defaults.bn10-agent-particle` so cell completeness depends solely on
  each reader's cross-family frontier gating judge (`BN10_AGENT_JUDGES`) and a `gpt-4.1-mini` outage or OpenAI's
  announced 2027-01-14 retirement can never strand otherwise complete cells. Any historical `gpt-4.1-mini` bridge link
  to Q1 / F6 / `bn10-newest` runs as a separate, non-gating descriptive re-judge job only and never decides any primary
  or secondary confirmatory verdict.

### Amended R138 blind model-panel calibration (before any counted S1 cell)

Before any counted S1 shard runs, both primary gating judges (`openai:gpt-6.2-astra` and `anthropic:claude-opus-5-5`)
must pass an amended R78/R131/R138 blind model-panel check (`eval/runner/stats/panel.ts`, following
`eval/runner/ontology-sql/beam-judge-check.ts`) on **public BEAM-1M dev outputs only** (so zero sealed S1 text leaves
custody or enters Capy transcripts):

1. **Sample and oversampling buffer:** Draw **130 BEAM rubric items per judge** (a 30% buffer above the 100-item floor)
   from public BEAM-1M dev answers across `whole-agent`, `whole-agent-particle`, and `baseline-file-agent` (stratified
   by arm and judge score class `1.0` / `0.5` / `0.0` with a floor of 15 per class where available, rotated across arms
   and readers so per-arm error rates are read separately, never pooled).
2. **Seated panel and R138 4th-family seating (`minFamilies: 3`):** Base roster is `gemini:gemini-4-neon` (Google),
   `gemini:gemini-4-carbon` (Google), `openai:gpt-6.2-astra` (OpenAI), and `anthropic:claude-opus-5-5` (Anthropic),
   excluding the judge's own provider family. Because excluding the judge's family leaves 2 families in the base roster
   for both judges, R138 seats the independent 4th family **`xai:grok-4.7`** at weight `1.0`:
   - Checking `openai:gpt-6.2-astra` (excludes OpenAI): Google `1.0` (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`),
     Anthropic `1.0` (`claude-opus-5-5`), xAI `1.0` (`grok-4.7`) — 3 distinct families. Because each family carries 1.0
     of 3.0 weight, no single family (including Google) can decide any calibration item alone, and no Google model ever
     grades `gemini-4-neon`'s counted S1 rows.
   - Checking `anthropic:claude-opus-5-5` (excludes Anthropic): Google `1.0` (`gemini-4-neon` `0.5` + `gemini-4-carbon`
     `0.5`), OpenAI `1.0` (`gpt-6.2-astra`), xAI `1.0` (`grok-4.7`) — 3 distinct families.
3. **Blind voting and family weighting (R138):** Every voter sees only the question, reference/rubric criterion, and
   answer text (never the judge's verdict, arm, or answering model) in its own seeded order, replying with strict JSON
   `{"label": "...", "reason": "..."}` (one blind format-only re-ask permitted for prose-wrapped JSON, logged verbatim).
   Each active provider family carries weight `1.0` (`0.5` each for Neon and Carbon). An item's label requires strictly
   more than 50% of active family weight (failed votes stay in the denominator); ties, splits without a strict family
   majority, or majority `cant_tell` become `cant_tell`.
4. **Pass gates (per judge, fail-closed):**
   - At least **100 decided items** with both a panel majority label and a judge verdict.
   - **`cant_tell` drop rate at most 15.0%** (calibration FAILS if `> 15%` of drawn items drop as `cant_tell`).
   - **3-class Cohen's `kappa >= 0.60`** against the family-weighted panel majority at BEAM's exact rubric score
     resolution **`{complete (1.0), partial (0.5), none (0.0)}`** with at least **5 panel labels per class**
     (`minPerClass = 5`, matching `eval/runner/ontology-sql/beam-judge-check.ts:200–208`), so a judge that swaps `0.5`
     and `1.0` cannot pass calibration while reversing primary scores. Weighted kappa, binary `>= 0.5` vs `0`
     agreement, and per-arm 3×3 confusion matrices (false-pass, false-fail, and `1.0`/`0.5` swap rates) are reported
     separately **per arm** and per reader (`read_per_arm: true`).
   - **`event_ordering` equivalence audit:** Because `event_ordering` (20 of 199 S1 questions) uses binary event-match
     equivalence calls alongside rubric scoring, each primary judge's equivalence calls are also audited on public
     BEAM-1M dev `event_ordering` answers and reported beside the 3-class rubric calibration receipt.
   - At most `1%` failed votes per voter and at most `1%` judge output-limit truncations.
5. **Disclosure and stop rule:** Every results table citing this check carries the exact disclosure **"checked by a
   model panel, not people."** If either primary judge fails calibration, zero counted S1 shards launch until the judge
   prompt or judge model is repaired and passes calibration under a dated amendment.

## Metric and denominator

- **Primary metric (production `beam-v1` instrument, `eval/runner/memory-qa/instruments.ts:345–355`):** Matches BEAM's
  `report_results.py` and the frozen S1 `baseline-file-agent` and `bn10-newest` comparators on both sides of every
  paired contrast:
  - For the **179 non-`event_ordering` questions** (`abstention` 19, and 20 each for `contradiction_resolution`,
    `information_extraction`, `instruction_following`, `knowledge_update`, `multi_session_reasoning`,
    `preference_following`, `summarization`, and `temporal_reasoning`), the question score is the arithmetic mean of
    its rubric-item scores (`0`, `0.5`, or `1`).
  - For the **20 `event_ordering` questions**, the question score is **normalized Kendall's τ**
    (`tau_norm = (tau_b + 1) / 2`, with `NaN` mapped to `0`) computed by `beamEventOrdering` over the reference event
    sequence aligned by the same judge's equivalence check.
  - Overall accuracy is the unweighted mean across all 199 scheduled questions multiplied by `100` to percentage points.
    Both arms of every paired contrast (including custody re-judged frozen S1 `baseline-file-agent` and `bn10-newest`
    answers) use this identical `beam-v1` rule so any recount reproduces the runner and frozen comparator exactly.
- **Denominator:** All **199 scheduled confirmatory questions** across the 10 S1 conversations (`10m-1:abstention:0`
  excluded).
- **Analysis and cluster unit:** Paired question-level differences clustered by **conversation** (10 clusters), because
  all 19–20 questions within a conversation share one 10M-token history and brain build.
- **Errors and completeness:** Product failures (`turn_cap`, `context_overflow`, `retrieval_error`, `unsupported`) score
  `0` and stay in the denominator. Harness failures (`reader_error`, `judge_error`, `harness_invalid`, `budget_not_run`,
  missing row) drop that question from the pair, are tallied by reason, and are bounded with best-case/worst-case
  sensitivity bounds. Provider safety-filter stops are tallied on their own line separate from model failures (R95). A
  confirmatory claim requires **at least 190 of 199 scheduled pairs (`>= 95%`)** scored on both sides (at most 9
  unrecoverable harness-dropped questions across all 10 conversations). Because the smallest S1 conversation (`10m-1`)
  has 19 scheduled questions (`199 − 19 = 180 < 190`), losing even one whole conversation makes a confirmatory claim
  unattainable, so all 10 conversations must complete `f6_build.ok = true` and stay in the pair.
- **First table and cost per correct answer (AGENTS.md / CLAUDE.md):** The results page's first table leads with
  `claude-opus-5-5` and `particle-1` (followed immediately by `gpt-6.2-sol` and `gemini-4-neon`), showing score, 95%
  conversation-cluster interval, questions scored, answers scoring `>= 0.5`, and **cost per correct answer** (the
  reader's own list-price proxy dollars plus its gbrain tool-call dollars divided by answers scoring `>= 0.5`, excluding
  judge dollars; shared brain-build cost per conversation and per scheduled question is reported separately beside the
  table).
- **Supported-subset sensitivity (descriptive):** Because [BEAM item support](2026-11-10-beam-item-support.md) found
  52.2% of cited BEAM-10M questions had reference answers flagged as unsupported by at least one validator (leaving 86
  validator-supported questions), the results report also shows a descriptive sensitivity row restricted to those 86
  questions alongside the full 199-question confirmatory result.

## Decision rule

- **Primary confirmatory contrast:** `whole-agent` (`v0.60.793.0`) minus frozen `baseline-file-agent`, paired on
  `claude-opus-5-5` across the 199 S1 questions, judged by `openai:gpt-6.2-astra` at `PER_READER_JUDGE_SETTINGS`. Because
  there is one primary confirmatory contrast, no multiple-comparison penalty applies to it; all cross-build single-shot
  comparisons and per-reader/per-ability breakdowns are secondary or descriptive (with Holm adjustment reported across
  the three cross-build single-shot `whole` comparisons on Opus, Sol, and `particle-1` if summarized jointly).
- **Interval and preserved alpha:** Conversation-cluster paired bootstrap, **10,000 resamples**, fixed seed
  `beam10m-agent-20261201`. Because the Half-1 interim look is **futility-only** (`alpha_1 = 0`, zero early efficacy
  declarations on 5 clusters), the full two-sided `alpha = 0.05` is preserved for the 10-conversation final look
  (`t = 1.0`, two-sided **95%** interval).
- **Pre-stated minimum detectable difference (MDD):** Using S1's observed conversation-clustered paired standard error
  between gbrain `whole` and `baseline-file-agent` on Opus 5.5 (`SE = 3.18` percentage points in
  [report.json](2026-11-19-beam10m-newest/results/report.json)), at two-sided `alpha = 0.05` and 80% power:
  - **Pre-stated MDD:** **`8.9` percentage points** under the normal approximation (`(1.96 + 0.842) × 3.18`; matching
    `bn10-newest`'s frozen `9.3` pp frontier SDD) and **`10.0` percentage points** under the exact `df = 9` Student-`t`
    critical values (`(2.262 + 0.883) × 3.18`).
  - The gap this experiment tests closing is `12.2` pp (`55.2%` single-shot `whole` vs `67.4%` `baseline-file-agent`),
    which exceeds the `8.9`–`10.0` pp MDD.
- **Pre-stated non-inferiority margin:** **`−5.0` percentage points** (smaller than half the historical `12.2` pp
  single-shot deficit). Removing BEAM-10M's "where gbrain loses" caveat without a wholly positive interval requires the
  primary 95% interval's lower bound to lie strictly above `−5.0` pp, ruling out any `>= 5` pp loss to
  `baseline-file-agent`. An unresolved interval extending to or below `−5.0` pp keeps the caveat even if `whole-agent`
  outscores the older `v0.60.748.0` single-shot build.

## What each outcome changes

| If it wins (overturns `baseline-file-agent`) | If it proves non-inferiority (within `−5.0` pp margin) | If unresolved (interval includes `0`, lower bound `<= −5.0` pp) | If still behind or stopped for futility |
|---|---|---|---|
| `whole-agent` minus `baseline-file-agent` (Opus 5.5) has its final 95% interval wholly above `0`: BEAM-10M leaves `README.md`'s "where gbrain loses" bullet and moves into the main results as a win for gbrain's 40-turn agent tools at `v0.60.793.0` (keeping the single-shot `55.2%` row labelled separately as passive one-shot retrieval). | The primary 95% interval includes `0` **and** its lower bound lies strictly above `−5.0` pp (ruling out a `>= 5` pp loss to `baseline-file-agent`): BEAM-10M leaves "where gbrain loses" as non-inferior / indistinguishable within `5` pp (naming the `8.9`–`10.0` pp MDD and cost per correct answer beside accuracy); the cross-build single-shot contrast (`v0.60.793.0` `whole-agent` vs `v0.60.748.0` `whole`) is reported beside it explicitly as a bundled cross-build comparison, never as proof of tool causation alone. | The primary 95% interval includes `0` **and** its lower bound lies at or below `−5.0` pp (even if `whole-agent` beats cross-build single-shot `bn10-newest` `whole`): **keep BEAM-10M's loss/uncertainty caveat in `README.md`** (do not promote an unresolved loss to parity), report both contrasts and intervals plainly, and run one R48/R61 diagnostic cycle before deciding whether to improve the agent or expand sample size. | The primary 95% interval lies wholly below `0` **or** the run stops at the Half-1 futility bound: BEAM-10M stays in `README.md`'s "where gbrain loses" section with the new 40-turn agent numbers, interval, and any early-stop provenance; complete one R48/R61 "Why null / why behind?" cycle over aggregate tool usage, turn caps, `get_page` coverage, and per-ability deltas ending in a `KEEP`, `FIX-METHOD`, or `CUT-CANDIDATE` verdict. |

## Pilot per arm (R111)

Every arm runs a pilot on at most a tenth (`<= 0.1`) of that arm's planned budget before counted S1 shards launch,
verifying three gates on that arm's own outputs: (a) the part under test ran, (b) the judge passed R138 3-class
calibration read per arm, and (c) tasks supplied cleanly at the planned rate. Before committing counted S1 spend, we
also verify that the pre-stated S1 MDD (`8.9`–`10.0` pp) can resolve the `12.2` pp decision effect and the upper end of
the pilot effect's interval.

- **`whole-agent`:** Run `s2b-ingest.gbrain-defaults.bn10-agent` (public BEAM-1M dev conversation `1m-16`, 10 stratified
  questions) at pinned `v0.60.793.0` (`e463caf11400`) with `descriptive_view: false`. Must complete every expected
  answer across all three frontier readers with zero budget stops, emit a complete `r139_verdict: "PASS"` receipt from
  `eval/runner/bn10/stage0-smoke.ts` (`f6_build.ok = true`, 928/928 pages parsed, `>0` facts, `>= 50%` unforced gbrain
  tool activation per reader), and pass R138 3-class blind-panel calibration for both `gpt-6.2-astra` and
  `claude-opus-5-5` read on this arm's outputs with zero unbudgeted retries or rate-limit stops.
- **`whole-agent-particle`:** Run a 10-question `1m-16` pilot for `particle-1` on `v0.60.793.0` (with
  `descriptive_view: false`) inside its own crew-granted paid Particle window. Must complete every expected answer with
  zero budget stops, pass `f6_build.ok = true` and `>= 50%` unforced gbrain tool activation, pass `claude-opus-5-5` R138
  3-class calibration read on `particle-1`'s own outputs, and finish with zero unbudgeted retries or unapproved Particle
  calls. An arm that fails its pilot is repaired or left out and reported as left out.
- **`baseline-file-agent`:** Because S1 `baseline-file-agent` answers are frozen and not re-run, its pilot verifies (1)
  `s2b-ingest.baseline-file-agent.baseline` on `1m-16` (10 questions) supplies public outputs for `gpt-6.2-astra`'s
  per-arm R138 3-class calibration and confirms `< 75%` baseline headroom cleanly, and (2) custody hash verification of
  the stored S1 Opus `s1.baseline-file-agent.baseline.whole-agent` receipts and a small custody re-judge dry check
  succeed cleanly before re-judging all 199 stored answers.

## Interim look (R113)

This campaign sits in the `over-500` paid tier, so it preregisters **exactly one interim look at half the S1 units (5
of 10 conversations)** in a fixed, pre-registered deterministic shard order computed from
`sha256("beam10m-agent-order-20261201:" + conversation_id)` ascending:

- **Half 1 (first 5 conversations — 99 confirmatory questions, `49.75%` of 199):**
  1. `10m-9` (`389cc8a8d711`, 20 questions)
  2. `10m-1` (`4967c952a5a8`, 19 confirmatory questions; `10m-1:abstention:0` excluded)
  3. `10m-5` (`524e40260009`, 20 questions)
  4. `10m-10` (`8afd58a8c734`, 20 questions)
  5. `10m-7` (`963fcf79c91d`, 20 questions)
- **Half 2 (remaining 5 conversations — 100 confirmatory questions, `50.25%` of 199):**
  6. `10m-3` (`9c568b34e331`, 20 questions)
  7. `10m-4` (`d7fb33cfde0c`, 20 questions)
  8. `10m-6` (`e47a62b672e1`, 20 questions)
  9. `10m-8` (`f7f010afc6a7`, 20 questions)
  10. `10m-2` (`faa3fd391905`, 20 questions)

### Stopping rules at the 5-conversation look (`t = 0.5`, futility-only; `alpha_1 = 0`, full `alpha = 0.05` at `t = 1.0`)

1. **No early efficacy declaration on 5 clusters (`alpha_1 = 0`):** With only `m = 5` independent conversation clusters
   at Half 1 (`df = 4`), there are only `2^5 = 32` cluster sign patterns (the two all-same-sign patterns occur with
   probability `2/32 = 6.25% > 5%`, where every cluster bootstrap resample excludes `0`), and applying a normal
   O'Brien-Fleming bound `|z_1| >= 2.963` to `df = 4` yields a `4.14%` Gaussian false-positive rate rather than `0.305%`.
   Therefore, **early efficacy stopping is explicitly disabled at Half 1** (conservative O'Brien-Fleming spending with
   `alpha_1 = 0`). Any passing Half-1 run completes Half 2 and spends the full two-sided `alpha = 0.05` only at the
   10-conversation final look (`t = 1.0`), preventing finite-cluster Type-I error inflation.
2. **Non-binding futility and completeness stop at Half 1:** Stop the remaining 5 shards of `whole-agent` (and hold
   `whole-agent-particle` unless the Captain approves a diagnostic-only run) if at Half 1 **any** of the following hold:
   - The primary Opus-paired delta (`whole-agent` minus frozen `baseline-file-agent`, judged by `gpt-6.2-astra`) has
     point estimate **`<= −10.0` percentage points** AND its exact `df = 4` Student-`t` one-sided 95% upper bound
     (`delta + 2.132 × SE_cluster`, requiring `SE_cluster > 0`) lies strictly below `0` (using exact `df = 4` Student-`t`
     rather than a 5-cluster bootstrap; at S1's empirical `SE_half ≈ 4.50` pp, conditional power to overturn
     `baseline-file-agent` at `t = 1.0` is `< 10%` even under a `+12.2` pp true effect); OR
   - Unforced gbrain tool activation on `claude-opus-5-5` across the 5 completed conversations falls below **`50%`**; OR
   - Unrecoverable harness failures (including **even 1** failed conversation after retry/repair, or `> 9` cumulative
     unrecoverable harness-dropped questions across completed shards) reduce the **maximum attainable scored pairs below
     190 of 199** (since the smallest S1 conversation, `10m-1`, has 19 questions and `199 − 19 = 180 < 190`, making any
     confirmatory outcome unattainable before paying for Half 2).
3. **Isolated `whole-agent-particle` half-N look:** Scheduled after the frontier wave passes Half 1 (in its own paid
   Particle window) using the identical Half 1 / Half 2 conversation order (futility-only, `alpha_1 = 0`); stops for
   futility after Half 1 if `particle-1` unforced tool activation falls below `50%`, attainable scored pairs fall below
   `190` of `199`, or `particle-1` trails frozen single-shot `bn10-newest` `particle-1` `whole` (re-judged by
   `claude-opus-5-5`) with exact `df = 4` one-sided 95% upper bound (`delta + 2.132 × SE_cluster`) below `0`.
4. **No other peeks:** Outside this one Half-1 look, operators inspect only shard completion, `f6_build.ok`, tool-call
   activation counts, error/truncation counts, and ledger usage — never accuracy or arm deltas.

## Custody, exposure, and provider data use

S1 lives inside the held-out custody directory on its custody host and follows the seven custody conditions established
for [BEAM-10M newest](2026-11-19-beam10m-newest-preregistration.md#custody-and-exposure):

1. Sealed S1 text stays inside custody (plus hash-checked single-conversation copies on ephemeral Ubicloud shard VMs
   outside the git checkout, deleted and destroyed on teardown with `ubi-runner.sh list --mine` verified empty). Zero
   sealed text and zero per-question S1 rows enter Capy drives, transcripts, pull requests, or messages; only aggregates
   leave custody.
2. Every S1 conversation file is verified byte-for-byte against recorded custody hashes before launch.
3. Every gbrain instance runs inside its shard's isolated `GBRAIN_HOME`, never opening any host brain.
4. Every step on the custody host runs non-interactively; `bun run eval:scoreboard doctor --for sealed` passes before
   launch and after teardown.
5. Every model, embedding, and rerank call passes through the metering proxy and an open SQLite budget ledger under a
   granted paid window; dollar totals and caps stay in `GST-4551` and the private spend ledger, never in this file
   (R79).

| Provider | Receives sealed S1 text for | Data-use status |
|---|---|---|
| Anthropic | `claude-opus-5-5` reads, `claude-opus-5-5` judging of Sol & `particle-1`, gbrain `claude-haiku-5-5` F6 extraction & expansion | No training on API data by default |
| OpenAI | `gpt-6.2-sol` reads, `gpt-6.2-astra` judging (and custody re-judging of frozen Opus answers), separate non-gating `gpt-4.1-mini` bridge if run | No training on API data by default |
| Google (Gemini API) | `gemini-4-neon` reads in `whole-agent` | Paid API tier (no training on paid API data; verified before sending S1 text) |
| Particle | `particle-1` reads in isolated `whole-agent-particle` cell only | Zero data retention |
| Voyage | gbrain `voyage:voyage-4` embeddings & `voyage:rerank-3-lite` reranking | Verified opt-out org key (2026-11-03 opt-out) checked before any S1 shard runs |
| xAI (`grok-4.7`) and `gemini-4-carbon` | **None** (public BEAM-1M dev R138 calibration panel only) | Never receive sealed S1 text |

## Known limitations

- **Small cluster count (10 conversations):** 10 conversations detect differences of about `8.9`–`10.0` pp and cannot
  rank gbrain against the broader field of memory servers.
- **Cross-build single-shot comparison:** Comparing `v0.60.793.0` `whole-agent` against frozen `v0.60.748.0`
  single-shot `bn10-newest` bundles the 40-turn interactive agent harness with 45 releases of gbrain changes and clean F6
  ingest (avoiding the 3 degraded-ingest conversations seen in `bn10-newest`). It is reported plainly as cross-build.
- **No same-reader S1 file-agent baseline for `gemini-4-neon`, `gpt-6.2-sol`, or `particle-1`:** Only
  `claude-opus-5-5` has frozen S1 `baseline-file-agent` answers. The other three readers' S1 agent rows are standalone
  descriptive measurements (with same-reader cross-build single-shot pairs for Sol and `particle-1`).
- **BEAM-10M reference-answer support noise:** About half (52.2%) of cited BEAM-10M questions had reference answers
  flagged as unsupported by at least one validator ([BEAM item support](2026-11-10-beam-item-support.md)). The results
  page reports the validator-supported 86-question subset descriptively beside the 199-question confirmatory denominator.
- **OpenAI bridge judge decoupling and retirement:** `gpt-4.1-mini` is scheduled for retirement on 2027-01-14. Because
  `eval/runner/q1/cells/bn10.ts` currently leaves `descriptive_view` enabled, the launch branch sets `descriptive_view: false`
  on both counted agent cells before launch so no bridge outage or retirement can strand a counted cell.

## Freeze (recorded in Amendment A1 before the first counted S1 shard)

- Confirmed gbrain release tag, commit SHA, and `package_sha256` (expected `v0.60.793.0`, `e463caf11400`).
- Runner commit SHA and campaign manifest hash computed on and off the custody host, confirming `descriptive_view: false`
  on `s1.gbrain-defaults.bn10-agent` and `s1.gbrain-defaults.bn10-agent-particle`.
- Complete `r139_verdict: "PASS"` Stage-0/pilot receipt at `v0.60.793.0` for `whole-agent` plus R111 `1m-16` pilot pass
  receipts for `whole-agent-particle` and `baseline-file-agent`, including the pilot-to-MDD check.
- R138 blind model-panel 3-class calibration receipts (`{complete, partial, none}`, `minPerClass = 5`, `kappa >= 0.60`)
  for `openai:gpt-6.2-astra` and `anthropic:claude-opus-5-5`, plus per-arm error breakdown and `event_ordering`
  equivalence audit.
- Custody re-judge aggregates for frozen S1 Opus `baseline-file-agent` and `bn10-newest` rows.

## Amendments

### Amendment A1 (2026-12-01, pre-paid — before any pilot, panel, custody re-judge, or S1 shard)

Recorded on branch `beam10m-agent-results` before any paid API call, confirming the pinned gbrain build (`v0.60.793.0`, commit `e463caf114003cae24ad9570b7064a32a6934c31`, installed `node_modules/gbrain` package SHA-256 `221a4a41a3b76ecb0bf508a1702293331c3d4516a2f955c198b0c80883464ff9`) and resolving the four pre-launch review notes from PR #715 plus runner decoupling and verified read-only brain-snapshot reuse:

1. **Decouple `gpt-4.1-mini` bridge judge (`descriptive_view: false`):** `eval/runner/q1/cells/bn10.ts` and `eval/runner/q1/cells/bn10-cells.json` set `descriptive_view: false` on all five `bn10-agent` cells (`s1.gbrain-defaults.bn10-agent`, `s1.gbrain-defaults.bn10-agent-particle`, `s2b-ingest.gbrain-defaults.bn10-agent`, `s2b-ingest.baseline-file-agent.baseline`, and `s2b-ingest.gbrain-defaults.bn10-agent-particle`). Counted and pilot runs execute only their cross-family gating judges (`instrument.judge: null` in receipts), so `gpt-4.1-mini`'s scheduled 2027-01-14 retirement or bridge rate limits cannot strand a cell. `gpt-4.1-mini` stays strictly an optional offline bridge step over archived S1 answers.
2. **Verified read-only `v0.60.793.0` brain-snapshot export, producer resume, and reuse for `particle-1`:** `s1.gbrain-defaults.bn10-agent` and `s2b-ingest.gbrain-defaults.bn10-agent` export an immutable, content-addressed PGLite brain snapshot per conversation after clean, non-degraded F6 ingest (`--export-brain-snapshot`, writing `snapshot.json` covering every file under `brain.pglite`, `sessions_sha256`, `pages_sha256`, `source_map`, `brain_settings`, `gbrain_build`, and full `f6_build`, plus `checksums.json`). On a producer shard restart mid-Phase-2, the exporting cell verifies and reloads its own immutable snapshot rather than re-running F6 ingest, keeping the indexed brain identical across restarts. `s1.gbrain-defaults.bn10-agent-particle` (from `s1.gbrain-defaults.bn10-agent`) and `s2b-ingest.gbrain-defaults.bn10-agent-particle` (from `s2b-ingest.gbrain-defaults.bn10-agent`) declare `brain_snapshot_reuse: { source_cell, read_only: true }` and run with `--brain-snapshot-dir`, failing closed if the snapshot directory, checksum, `gbrain_build`, `sessions_sha256`, `f6_build.ok`, or any tree file hash disagrees. Snapshots load into isolated scratch copies with read-only mutation guards (`ingestSession` and `deleteSource` throw on snapshot-backed namespaces; source snapshots stay untouched) so `particle-1` answers against the exact same `v0.60.793.0` F6-indexed brain as the frontier readers with zero redundant brain builds.
3. **Exact `df = 9` Student-`t` cluster interval for final 10-cluster decisions (PR #715 review note 1):** With `g = 10` conversation clusters, a percentile cluster bootstrap under-covers (~90.4% coverage instead of nominal 95%). Primary superiority (`CI_lo > 0`), loss (`CI_hi < 0`), and `-5.0` pp non-inferiority (`CI_lo > -5.0` pp) decisions therefore use the exact two-sided `df = g - 1 = 9` Student-`t` cluster interval (`delta +/- 2.262157 * SE_cluster`, implemented in `eval/runner/bn10/agent-gates.ts` via `studentTClusterCi` and `evaluateBn10AgentPrimaryDecision`), with restricted wild cluster bootstrap-`t` (Webb 6-point weights, `9,999` draws, seed `20261201`) reported alongside as a sensitivity check and exact sign-flip randomization `p` retained.
4. **Separate Stage-0 mechanical smoke from 10-question R111 pilot completeness (PR #715 review note 2):** Stage-0 mechanical verification runs `eval/runner/bn10/stage0-smoke.ts --limit 6` (plus `s2b-ingest.baseline-file-agent.baseline`) to verify `>= 50%` unforced gbrain tool activation and `< 75%` baseline headroom cleanly inside Stage-0's lightweight ceiling. Separately, full 10-question R111 per-arm pilot completeness on `1m-16` (`whole-agent`, `whole-agent-particle`, and `baseline-file-agent`) is verified by `evaluateR111Pilot` in `eval/runner/bn10/agent-gates.ts` over `cell.ts run` receipts (`run_status: "complete"`, `instrument.judge: null`, `10/10` scored answers and `10/10` scored gating judgments per reader, `f6_build.ok: true`, `>= 50%` unforced tool activation, and `read-only-reuse` snapshot provenance for `whole-agent-particle`).
5. **Non-inferiority power at true parity (PR #715 review note 3):** At true parity (`delta = 0`) with `g = 10` clusters (`df = 9`), observed `SE_cluster = 3.18` pp, and a `-5.0` pp margin, declaring non-inferiority from the two-sided 95% Student-`t` interval (`t_{0.975, 9} = 2.262`) has `29.0%` exact noncentral-`t` power (`24.5%` fixed-SE `t` approximation; `34.9%` normal `z = 1.96` approximation; implemented in `nonInferiorityPowerAtParity` in `eval/runner/bn10/agent-gates.ts`), and `80%` non-inferiority power requires a true advantage of `+5.02` pp. True parity is therefore likely to land in the `unresolved` region on 10 clusters and is reported plainly without upgrading to parity.
6. **Fail-closed binary `kappa >= 0.60` gate and sample-size limitation for `event_ordering` equivalence calls (PR #715 review note 4):** Before any S1 shard runs, `checkEventOrderingEquivalence` in `eval/runner/bn10/agent-gates.ts` enforces a fail-closed binary Cohen's `kappa >= 0.60` gate (`{yes, no}`, `minPerClass = 5`, `>= 20` decided pairs, `<= 15%` `cant_tell` drop rate, `<= 1%` voter/judge failures) for both `openai:gpt-6.2-astra` and `anthropic:claude-opus-5-5` against an R138 blind 3-family model panel. Whenever passing public BEAM-1M dev equivalence pairs fall below the 100-item R78 full-calibration floor, the audit emits an explicit `sample_limited: true` limitation note, and the final results page always publishes the 179-question rubric-only sensitivity row beside the 199-question confirmatory score (`event_ordering` is 20 of 199 S1 questions, `10.1%`).

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
- Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
