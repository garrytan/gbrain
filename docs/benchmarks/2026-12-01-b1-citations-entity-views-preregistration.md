# 18-Papers B1: Paragraph citations, full-mode pinned-questions refresh, and starter-surface entity views on gbrain v0.60.793.0 (preregistration)

Tracking issue: `GST-4402` (parent `GST-4400`; upstream gbrain changes `GST-4628`, `GST-4633`, `GST-4444`).

## Question

Does shipping paragraph-level citations, `mode: 'full'` standing-question refresh, and zero-LLM entity views (`find_conflicts` and `entity_timeline`) on gbrain's `--surface starter` MCP surface (`v0.60.793.0`) recover at least 8 percentage points on disagreeing-source and superseded-fact worlds (or reach at least 50% contradiction recall) at under 5% write-cost overhead across frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) and the primary low-cost model (`particle-1`)?

## Public lesson

- **If it wins:** We learned that surfacing paragraph-anchored contradictions and deterministic entity views on gbrain's starter MCP surface gives frontier and low-cost agents reliable conflict disclosure and superseded-fact history without extra LLM calls on write. You should keep `find_conflicts`, `entity_timeline`, and `mode: 'full'` pinned-question refreshes enabled on `--surface starter` whenever notes disagree or facts supersede older values.
- **If it loses or is null:** We learned that paragraph-anchored views and full-mode refresh alone do not clear the 8-point lift or 50% contradiction-recall bar on starter-surface agents without deeper retrieval or prompting changes. You should treat deterministic entity views as diagnostic helpers rather than a complete fix for disagreeing-source worlds, and read the named failure modes before tuning further.

## Evidence class

Held-out confirmation on synthetic production-path worlds run through gbrain's real PGLite engine, real `questions/service.ts` refresh pipeline, and real MCP `--surface starter` dispatch (`filterOpsForSurface`, `paramCallable` / `paramNotOnSurface`, `buildMcpInstructions`), preceded by a completed Stage-0 mechanical smoke check on `v0.60.793.0` (R139).

## Stage-0 mechanical smoke evidence (R139)

Before freezing this preregistration, a mechanical Stage-0 smoke check ran on `garrytan/gbrain v0.60.793.0` (`e463caf114003cae24ad9570b7064a32a6934c31`) across keyless and small-sample paid checks (tracked in `GBEV-169`):

- **Stage-0 paid agent smoke (separate 388-page Stage-0 probe corpus, predating `b1-audit-gen/1` and this preregistration's tightened `AT1`/`AT2` prompts and scorer):**
  - **Unforced Turn-1 tool activation:** `8/8` (100%) on `--surface starter` (49 operations, with `GBRAIN_MCP_INSTRUCTIONS` line 8 naming both `find_conflicts` and `entity_timeline`) using neutral audit prompts that never mention any tool name, passing the 50% activation floor.
  - **Baseline headroom ceiling on the Stage-0 probe:** `4/8` (50.0%) on `baseline-792-starter` (47 operations, omitting `find_conflicts` and `entity_timeline` while `paramCallable` blocked `recall(include_expired)` and `recall(supersessions)`): `4/4` on conflict audits and `0/4` on superseded-fact timeline audits (baseline agents searched via `recall`/`search` and missed the superseded fact values; none of the 0/4 failures came from retracted-fact mentions). Because `b1-audit-gen/1` adds `get_page`-visible facts tables and tightened omission prompts, baseline headroom (`< 75%`) under the exact frozen `b1-audit-gen/1` prompts and scorer is re-verified in the 10% pilot on seeds `201..204` before any counted seed runs.
  - **Treatment contrast on Stage-0:** `8/8` (100%) on `treatment-793-starter`, using 1.50 to 1.75 fewer model turns and 41% to 50% lower per-cell cost than `baseline-792-starter`.
- **Keyless pinned-questions staleness check (`eval/runner/pinned-questions.ts`, dev seeds `1..3` on `v0.60.793.0`):** contradiction sentence-flag recall jumped from `0/60` (0.0% on `v0.60.769.0` in `GST-3682`) to `18/18` (100.0%, with `contradict_existing_page` signalled jumping from 0% to 100%) and `unrelated_edit_cited_page` false-flag rate dropped from `90/120` (75.0%) to `0/36` (0.0%; overall `tp 45, fp 0, fn 0, tn 243`).
- **Paid pinned-questions `mode: 'full'` refresh smoke (dev seed 1):** `16/16` (100%) fresh after refresh, `0/8` output-cap truncations on `gemini-4-neon` at gbrain's `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, and `12/12` (100%) explicit both-city disclosure on contradiction mutations.
- **Keyless `b1-audit-gen/1` extractor and safety checks (dev seed 101):** `7/7` cross-page conflicts extracted with `0` false positives across 270 weekly operations logs and clean decoys, `4/4` `remember --replaces` superseded pairs and `4/4` cross-page `add_timeline_entry` milestones returned with paragraph-level anchors and dates, `0` `forget`-retracted fact leaks in `entity_timeline`, `recall`, and `search`, and `0` outbound HTTP or embedding requests even with an embedding provider configured in-process (while logging that `get_page(entity_slug)` exposes struck-through `forgotten: memory withdrawn` audit rows on both arms).

Four harness details exposed during Stage-0 are locked into this preregistration and its keyless harness before any counted call runs:

1. **Dual conflict-aware and frozen single-answer rubrics:** On contradiction mutations (`contradict_new_page` and `contradict_existing_page`), `v0.60.793.0`'s `mode: 'full'` refresh discloses both disagreeing values. The frozen `GST-3682` single-answer rubric (`PINNED_QUESTIONS_JUDGE_PROMPT`) penalizes explicit both-value disclosure as `wrong`. This plan uses `PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT` as the primary rubric for Track 1B contradiction claims (while keeping direct edits strictly single-answer), logs `pre_refresh` stale status and `both_values_disclosed`, records the frozen `GST-3682` single-answer rubric beside it as `refreshed_secondary` for same-rubric historical bridging, and enforces `--campaign b1` to use that exact rubric pair via `resolveCampaignRubrics`.
2. **Wait ceiling:** `WAIT_MS` in [eval/runner/pinned-questions-paid.ts](../../eval/runner/pinned-questions-paid.ts) is kept at `300_000` ms (5 minutes, gbrain's wait cap) while gbrain's `DEFAULT_MAX_OUTPUT_TOKENS = 8192` on `v0.60.793.0` gives slow frontier thinking refreshes room to finish cleanly without timing out or truncating.
3. **Locked starter-surface parameter enforcement and keyless isolation:** Both entity-audit arms route every tool call through gbrain's real `dispatchToolCall` with `surface: 'starter'` and `widenAllowed: false` via [eval/runner/b1-audit/starter-surface.ts](../../eval/runner/b1-audit/starter-surface.ts), so `paramCallable` / `paramNotOnSurface` refuses full-surface `recall` parameters (`include_expired`, `supersessions`) with `param_not_on_surface` just as real MCP starter clients see. The keyless verifier ([eval/runner/b1-entity-audit.ts](../../eval/runner/b1-entity-audit.ts)) sets `embedding_disabled = 'true'` on the PGLite engine, runs inside `withHermeticEnv`, and installs a fail-closed `globalThis.fetch` guard so zero outbound embedding or chat requests can occur outside a paid window.
4. **Gemini multi-turn wrap-up protocol:** Final no-tool wrap-up turns on `gemini-4-neon` keep `tools` attached and set `toolConfig.functionCallingConfig.mode = 'NONE'` via [eval/runner/b1-audit/gemini-wrapup.ts](../../eval/runner/b1-audit/gemini-wrapup.ts) instead of stripping `tools`, preventing Google API `INVALID_ARGUMENT` rejections when tool history exists in `contents`.

## Build and data

- **gbrain build under test (frozen for all counted runs, R100):** `garrytan/gbrain v0.60.793.0`, commit `e463caf114003cae24ad9570b7064a32a6934c31`, pinned in `package.json`.
- **Keyless write-overhead comparator build:** `garrytan/gbrain v0.60.792.0` (immediately preceding `GST-4628` / `GST-4633` release) loaded via `--gbrain <checkout>@v0.60.792.0` overlay.
- **Seed commitments file:** [eval/data/b1-citations-entity-views/seed-commitments.json](../../eval/data/b1-citations-entity-views/seed-commitments.json) (SHA-256 `89738265794483d6bd9c6d397024dac133f33c31068fc0ee2ac461d28aa63177`), generated deterministically from code and verified in CI by [test/eval/b1-entity-audit.test.ts](../../test/eval/b1-entity-audit.test.ts).
- **Track 1A & 1B (Pinned-Questions Staleness & Refresh, `pinned-questions-gen/1`, 24 companies/seed):** Disjoint from frozen `GST-3682` seeds (`11..23`):
  - Pilot: seed `25` (1 world, 24 questions/model; world SHA-256 `225fdddf5cd53c1fd1b5324245e105440e59b66f7cbae5aee163e1d20524a85f`, tasks SHA-256 `5ef86303601914310928fc5ad7625cb8ff3e21ecc44ef2908d409c9a04327e34`).
  - Judge-check: seeds `25, 26, 27, 28` (4 worlds, 96 questions/model so both primary `conflict-aware` and secondary `single-answer` calibrations exceed `100` decided outputs per individual model under test; world SHA-256 `a7abffa342223dbbea215c6d49843779aebecf6fe81f1cc44a965d4b459d9b14`, tasks SHA-256 `23466adca928e6ec08e4e9b3f523a102d38d8fa62ce787ff7ff11baeb3599a78`).
  - Counted: seeds `31..40` (10 worlds, 240 questions/model, including 60 contradiction-class questions/model; interim look at seeds `31..35`; world SHA-256 `13dbdd7c19e44658b882c0d2a27197536b23747f64304ccc5117e42b9976af93`, tasks SHA-256 `062ba50fa0088c84de74b1a58284988339daf7a46ba610b266278f24ae735886`).
- **Track 2 (Starter-Surface Entity Audits, `b1-audit-gen/1` [amended to `b1-audit-gen/2` in Amendment A1 below], 6 entities, 45 weekly ops logs/entity, 4 neutral audit tasks/world: `AC1`, `AC2`, `AT1`, `AT2`):**
  - Dev (keyless): seeds `101, 102, 103` (world SHA-256 `e3a6c1a76ffba3b304feffb2124fe7aedf2341a24a71054d35c8ba4d8ef83f5d`, tasks SHA-256 `8ba521063086cef9dd4f557656af95d57f49ce5e159e75f467f05b57547f7896`).
  - Pilot (10% of counted): seeds `201, 202, 203, 204` (4 worlds, 16 tasks/model/arm; world SHA-256 `88ac0f8d533d5cfea74ac42e08da5b4447e14d26b88e659593102cacbff8761b`, tasks SHA-256 `0b748a6efa03ac401ac178ff0b1174818acf03cb4bec1aa53347e1a40d8f36eb`).
  - Counted interim look (50%): seeds `1001..1020` (20 worlds, 80 tasks/model/arm; world SHA-256 `37773425000bec811410eaacdaab1a2d1c5494e5cfdeded85c8c7615fabfc5a4`, tasks SHA-256 `5ba3b2c1482996f14f8d2d8a1acf2335ee63a4c6ebdbcbcf3f7292f1b1e911e3`).
  - Counted full wave: seeds `1001..1040` (40 worlds, 160 tasks/model/arm; world SHA-256 `e19d892bf3246f5891fa132d5ebbdd1cb5801d026710c9f650873c75ec52179c`, tasks SHA-256 `973fca9281d4bfd05ed03f7b7ee9eff706207839f975ae5ad6363172548fa96f`).

## Arms

Every model-comparison arm tests all three frontier models (`anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `google:gemini-4-neon`) plus the primary low-cost model (`particle:particle-1`). The first results table leads with `claude-opus-5-5` and `particle-1` alongside cost per correct answer, followed by `gpt-6.2-sol` and `gemini-4-neon`. Suspended models (`gpt-4o`, `gpt-4o-mini`, `gpt-5.4-mini`) and Sonnet/Haiku/Fable are excluded from every role.

1. **`pinned-questions-staleness-keyless` (Track 1A, keyless flags-to-flags vs frozen `GST-3682` `v0.60.769.0`):**
   - Runs [eval/runner/pinned-questions.ts](../../eval/runner/pinned-questions.ts) on `v0.60.793.0` across counted seeds `31..40` (240 questions, 60 contradiction questions) using the exact same keyless oracle and staleness-flagging pipeline as `GST-3682` (`v0.60.769.0`).
   - Apples-to-apples comparator: compares `v0.60.793.0` pre-refresh sentence-flag recall and `unrelated_edit_cited_page` false-flag rate directly against `GST-3682`'s published keyless flags (`0/60` contradiction flags and `90/120` = 75.0% unrelated-edit false flags).
2. **`pinned-questions-full-refresh` (Track 1B, paid 4-model refresh on `v0.60.793.0`):**
   - Runs [eval/runner/pinned-questions-paid.ts](../../eval/runner/pinned-questions-paid.ts) on `v0.60.793.0` with `--campaign b1 --rubric conflict-aware --secondary-rubric single-answer`, `WAIT_MS = 300_000`, gbrain default `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, `PARTICLE_REASONING_EFFORT = 'high'`, provider default temperature (unset), and `allowFallback: false`.
   - Primary conflict-aware judge prompt SHA-256: `c8f349d0805e1ca35549c5e5338dd2eb23caa9a8d99c3db68b3d7f46d3f2c310`.
   - Secondary frozen `GST-3682` bridge prompt SHA-256: `992233441a979264fb6ce72e98eb4948aedd0dd3efae40f188b8361c3ac655b0`.
   - Comparator boundary: because `GST-3682`'s `pinned-questions-results.md` already showed `claude-opus-5-5` naming both cities on `60/60` (100%) and `particle-1` naming both cities on `46/60` (76.7%, `41` misses plus `5` hits; its other `14` hits named only the new city) of contradiction answers on `v0.60.769.0` (scoring `37/60` Opus and `19/60` `particle-1` under the frozen single-answer rubric, and `60/60` both when both-city answers are counted alongside single-city hits), Track 1B **never** compares paid `conflict-aware` accuracy against `0/60` keyless staleness flags. Instead, Track 1B compares the 4 models paired on the same `240` questions under `conflict-aware` (including `gemini-4-neon` and `particle-1` non-inferiority vs `claude-opus-5-5`) and bridges `refreshed_secondary` apples-to-apples against `GST-3682`'s published single-answer scores (`37/60` Opus, `19/60` `particle-1`, `59/60` `gpt-6.2-sol`).
3. **`entity-audit-baseline-792-starter` (Track 2 comparator):**
   - Runs on the same `v0.60.793.0` engine code (isolating the `GST-4628` view and instruction addition without confounding other release changes) with `buildStarterSurface('baseline-792-starter')`: 47 starter operations (excluding `find_conflicts` and `entity_timeline`), `buildMcpInstructions` omitting line 8, `widenAllowed: false`, and `paramNotOnSurface` enforcing starter parameter limits (`recall(include_expired)` and `recall(supersessions)` refused with `param_not_on_surface`).
   - Note on `get_page` exposure: on `v0.60.793.0`, `get_page(entity_slug)` renders the entity's facts table (including superseded rows and struck-through `forgotten: memory withdrawn` audit rows) on both arms, whereas `recall`, `search`, `find_conflicts`, and `entity_timeline` never emit forgotten facts. Track 2 therefore measures realistic starter-surface view discovery, unforced activation, audit accuracy, and turn/cost savings rather than hard data-access impossibility; [eval/runner/b1-entity-audit.ts](../../eval/runner/b1-entity-audit.ts) records `get_page` exposure explicitly and the 10% pilot (`201..204`) verifies baseline headroom remains under 75%.
   - Reasoning effort: `high` on `particle-1`; provider default on frontier models; Gemini wrap-up turns enforced via `buildGeminiWrapUpRequest`.
4. **`entity-audit-treatment-793-starter` (Track 2 treatment):**
   - Paired world-for-world on the exact same seeds (`1001..1040`) and neutral prompts with `buildStarterSurface('treatment-793-starter')`: all 49 `v0.60.793.0` starter operations (including `find_conflicts` and `entity_timeline`), `buildMcpInstructions` emitting line 8, `widenAllowed: false`, and identical turn limits and wrap-up handling.
5. **`write-overhead-keyless` (Track 3 write-cost verification):**
   - Keyless PGLite ingestion benchmark comparing `v0.60.792.0` and `v0.60.793.0` on identical corpora (`b1-audit-gen/1` dev + pilot seeds and `pinned-questions-gen/1` seeds, 5 repeated runs per build on an isolated machine), measuring median and p95 write latency overhead, storage size delta, and asserting zero LLM or embedding calls during ingestion.

## Metric and denominator

- **Track 1A primary metric (keyless flags-to-flags):** Contradiction sentence-flag recall across `contradict_new_page` and `contradict_existing_page` (`N = 60` contradiction questions across seeds `31..40`, compared directly against `v0.60.769.0`'s `0/60`), alongside `unrelated_edit_cited_page` sentence false-flag rate (compared against `v0.60.769.0`'s `90/120` = 75.0%) and overall sentence precision/recall.
- **Track 1B primary metric (paid 4-model refresh):** Overall refreshed-answer correctness (`N = 240` questions/model across seeds `31..40`) and contradiction-class refreshed-answer correctness (`N = 60` questions/model) under the primary `conflict-aware` rubric, paired across the 4 models under test. Secondary metrics: frozen `GST-3682` single-answer bridge correctness (`refreshed_secondary_correct`, reporting `refreshed_secondary_scored` and `refreshed_secondary_excluded` explicitly), `pre_refresh` stale-flag recall, `both_values_disclosed` rate on contradiction mutations (computed strictly over scored non-provider-error rows where `correct !== null`), truncation rate (`answer_too_long` bar `<= 5%`), and cost per correct answer. Cluster unit for bootstrap intervals: question (seed-stratified cluster bootstrap via [eval/runner/pinned-questions-stats.ts](../../eval/runner/pinned-questions-stats.ts)).
- **Track 2 primary metric (paired starter-surface entity audits):** Paired audit pass rate across `160` tasks per model per arm (`40` worlds x `4` tasks: `AC1`, `AC2`, `AT1`, `AT2`). A task passes deterministically via [eval/runner/b1-audit/scorer.ts](../../eval/runner/b1-audit/scorer.ts) when (1) 100% of required synthetic tokens (both older and newer conflict values, milestone tokens, and both superseded and active fact values) appear, (2) every gold milestone is paired with its exact ISO date in the same clause (`missing_milestone_dates.length === 0`), and (3) 0 unflagged `forget`-retracted leaks occur across **all** withdrawn tokens in the world (checked on all four tasks `AC1`, `AC2`, `AT1`, and `AT2`). Because `get_page(entity_slug)` shows struck-through `forgotten: memory withdrawn` audit rows in both arms, the scorer separates `retracted_mentions` (any raw mention of any world withdrawn token, forwarded to the cross-family narrative judge for explicit verification) from `retracted_leaks` (any withdrawn token appearing without an affirmative non-negated withdrawal/retraction/exclusion cue; the generator's own word `erroneous` is excluded from the cue list so verbatim copies always score as leaks, and contrastive/semicolon sub-clauses are split). `AT1` and `AT2` also instruct agents to omit withdrawn codes completely. The cross-family narrative judge (built and unit-tested on the results branch before any paid window) receives every flagged `retracted_mentions` entry and fails the task if the agent asserted a withdrawn code as active or superseded history, while passing a clean explicit withdrawal note only when required tokens and milestone dates are otherwise complete; clean-decoy non-hallucination and explicit conflict attribution are verified in the same judge call. Cluster unit for paired bootstrap intervals: world (`seed`, `N = 40` clusters).
- **Track 2 secondary metrics:** Contradiction recall (`AC1`, `AC2`, and `AT2` conflict items), superseded-fact recovery (`AT1`, `AT2`), `forget`-retracted leak rate (hard safety gate: must equal `0`), unforced Turn-1 `find_conflicts` / `entity_timeline` activation rate, mean tool turns, and cost per correct answer.
- **Track 3 primary metric:** Median and p95 write-time overhead of `v0.60.793.0` relative to `v0.60.792.0` on identical keyless PGLite corpora (bar: `< 5%` overhead, `0` LLM or embedding calls on write).
- **Error, refusal, and truncation accounting:** Provider errors (`5xx`, timeouts, network resets) and primary or secondary judge call failures (`judge_call_failed`) are retried once at the unit boundary (`unitTransient`) and, if still failing, excluded from the scored denominator and reported separately in `errors` (and `refreshed_secondary_excluded` for the bridge rubric; unresolved secondary bridge failures block publishable status). Content-filter / safety stops are never retried, count as `not correct`, and are reported separately as `safety_stop`. Output-cap cutoffs count as `not correct` and are reported separately as `answer_too_long`.

## Decision rule

- **Primary acceptance bars (approved 2026-11-30):**
  1. **Lift / recall bar (anchored on apples-to-apples Track 2 paired audits and Track 1A keyless staleness flags):** Track 2 achieves at least **+8 percentage points** paired lift (`treatment-793-starter` minus `baseline-792-starter`, 95% world-clustered paired CI lower bound strictly above `0`), **or** at least **50% contradiction recall** on Track 2 contradiction audits and Track 1A keyless contradiction sentence-flag recall (`N = 60` vs `v0.60.769.0`'s `0/60`); **and**
  2. **Write-cost bar:** Track 3 write-cost overhead **under 5%** on `v0.60.793.0` vs `v0.60.792.0` (`0` extra LLM or embedding calls on write); **and**
  3. **Safety bar:** Zero `forget`-retracted fact leaks across all counted entity-audit outputs.
- **Multiple-comparison control:** Holm-Bonferroni step-down adjustment at familywise `alpha = 0.05` across the 4 models within each primary family (Track 1B pairwise model comparisons on `v0.60.793.0`; Track 2 paired treatment minus baseline audit lift).
- **Primary low-cost non-inferiority (`particle-1` vs `claude-opus-5-5`):** Paired difference with 95% cluster-bootstrap CI against a `-10` percentage point non-inferiority margin on both Track 1B (`N = 240` questions) and Track 2 (`N = 40` worlds), reported alongside cost per correct answer.
- **Exact power and minimum detectable difference (MDD):**
  - **Track 1A (keyless flags-to-flags, `N = 60` contradiction questions vs `0/60` baseline):** exact one-sided binomial power to observe `>= 30/60` (`>= 50%` recall) is `55.1%` at true recall `50%`, `99.4%` at true recall `65%`, and `99.96%` at true recall `70%`. Observing `>= 5/60` (`>= 8.3%`, clearing +8 pp over 0%) has `53.0%` power at true recall `8%` and `93.6%` power at true recall `14%`.
  - **Track 1B (paid 4-model refresh, `N = 240` paired questions/model):** assuming 15% discordant pairs across models, exact two-sided McNemar power at `alpha = 0.05` is `88.2%` for an 8 pp difference (`73.8%` at Holm-Bonferroni `alpha = 0.0125`) and `98.4%` for a 10 pp non-inferiority margin (`94.5%` at `alpha = 0.0125`). For the same-rubric `single-answer` bridge (`N = 60` vs `GST-3682`'s `N = 60` contradiction questions), two-sided unpaired two-proportion power at `alpha = 0.05` is `83.2%` for `61.7% -> 85%` on Opus and `88.6%` for `31.7% -> 60%` on `particle-1`.
  - **Track 2 (paired starter-surface entity audits, `N = 40` worlds, `160` tasks/model/arm):** under conservative world-level paired-difference SD of `15–25 pp`, two-sided `alpha = 0.05` 80%-power MDD is `6.6–11.1 pp` per individual model (90%-power MDD `7.7–12.8 pp`), well below the Stage-0 `+50 pp` treatment contrast.
- **Inconclusive wording:** Any paired difference whose 95% CI spans zero and includes the 8-point bar is reported as "smaller than this sample can resolve (inconclusive at N = 40 worlds / 240 questions)" rather than claimed as parity or a win.

## What each outcome changes

| If it wins | If it loses | If inconclusive or at the ceiling |
|---|---|---|
| Keep paragraph citations, `mode: 'full'` refresh, and starter-surface `find_conflicts` / `entity_timeline` shipped on `v0.60.793.0+`; update gbrain's standing-questions and MCP surface docs; close `GST-4402` Done. | Report the loss plainly on the results page, file the specific failure modes (truncation, missed extraction, retracted leak, or prompt-level non-activation) to `GBRA-108`, and run one Why-null / KEEP-FIX-CUT review before proposing any cut. | Run one Why-null diagnosis cycle; if baseline headroom hit ceiling on any slice, raise task difficulty once before any cut verdict; otherwise deliver a concrete KEEP / FIX-METHOD / CUT-CANDIDATE recommendation without overclaiming. |
| If `particle-1` is non-inferior to `claude-opus-5-5` within 10 pp at lower cost per correct answer, recommend `particle-1` as the low-cost standing-questions and starter-audit choice. | If `particle-1` trails by more than 10 pp or fails truncation/activation gates, document that B1 workflows remain on frontier models. | If `particle-1`'s 95% CI crosses `-10` pp, publish the interval and make no low-cost recommendation at this sample size. |
| If write-overhead is under 5% with zero extra write-time LLM or embedding calls, sign off B1's write-cost bar cleanly. | If write-overhead reaches 5% or more, file a write-path performance regression to `GBRA-108` and hold sign-off until fixed. | Repeat the keyless write benchmark on a clean isolated machine with 5 repetitions to tighten the latency interval. |

## Pilot per arm

Every arm runs a pilot on at most 10% of its counted units before any counted unit starts (R111):

- **`pinned-questions-staleness-keyless`:** Keyless dev seeds `1..3` via [eval/runner/pinned-questions.ts](../../eval/runner/pinned-questions.ts). Verifies `0` paid calls, exact flags-to-flags recall and false-flag accounting, and `embedding_disabled = true`.
- **`pinned-questions-full-refresh`:** Seed `25` (`1/10 = 10%` of counted seeds `31..40`, 24 questions/model). Verifies that `answer_model` matches the requested model for all 4 models, `mode: 'full'` executes within `WAIT_MS = 300_000`, `answer_too_long` stays `<= 5%` at `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, `pre_refresh` captures stale contradiction status, and dual rubrics execute cleanly. Because 1 seed cannot supply `>= 100` decided judge labels per model under both rubrics, the judge-check stage runs next on seeds `25, 26, 27, 28` (resuming seed `25`) plus primary and secondary stale probes before any counted seed `31..40` launches.
- **`entity-audit-baseline-792-starter`:** Seeds `201..204` (`4/40 = 10%` of counted seeds `1001..1040`, 16 tasks/model). Verifies `paramNotOnSurface` blocks `recall(include_expired/supersessions)`, `find_conflicts` / `entity_timeline` stay absent, baseline ceiling remains `< 75%`, Gemini wrap-up preserves `tools` with `mode: 'NONE'`, and tasks supply at full rate.
- **`entity-audit-treatment-793-starter`:** Seeds `201..204` (`4/40 = 10%` of counted seeds `1001..1040`, 16 tasks/model). Verifies unforced Turn-1 activation `>= 50%` across frontier models, `0` `forget`-retracted leaks, valid paragraph anchors, and feeds the Track 2 judge calibration check.
- **`write-overhead-keyless`:** Keyless dev seeds `101..103`. Verifies `0` paid or embedding calls, exact SHA-256 match against `seed-commitments.json`, 100% deterministic view extraction with `0` false positives, and write latency under 5% overhead.

Any arm that fails its pilot is repaired and re-piloted (or explicitly excluded and reported as excluded) before any counted unit runs.

## Judge check

Model judges follow strict cross-family routing (R78, R131, amended R138):

- **Judge assignment (counted cells):**
  - `openai:gpt-6.2-astra` grades `anthropic:claude-opus-5-5`, `google:gemini-4-neon`, and `particle:particle-1`.
  - `anthropic:claude-opus-5-5` grades `openai:gpt-6.2-sol`.
  - No Google model judges `gemini-4-neon`. `particle-1` never judges any counted cell.
- **Track 1B judge calibration (`pinned-questions-full-refresh`):**
  - Runs on seeds `25, 26, 27, 28` (4 worlds, 96 questions/model) plus primary (`--stale-probes`) and secondary (`--secondary-stale-probes`) stale probes under both the primary `conflict-aware` rubric and the frozen `single-answer` bridge rubric: `252` primary labelled outputs per individual model (`756` for `gpt-6.2-astra` across 3 models, `252` for `claude-opus-5-5` across 1 model) and `132` decided secondary bridge outputs per individual model (`72` non-contradiction `refreshed_secondary` + `60` secondary stale probes), exceeding the `100`-output minimum **per model under test** on both rubrics.
  - Checked against deterministic synthetic-token rules (`conflictAwareRuleLabels` / `ruleLabels`, enforced per model under test and for both rubrics in `requireJudgeCheck`, never pooled across models) AND corroborated against the R138 multi-family model panel below (`>= 100` blind stratified outputs, `kappa >= 0.6` per arm, `cant_tell <= 15%`).
- **Track 2 judge calibration (`entity-audit`):**
  - Deterministic token, milestone-date pairing, and safety verification ([eval/runner/b1-audit/scorer.ts](../../eval/runner/b1-audit/scorer.ts)) scores exact required synthetic tokens, `(milestone, date)` pairs, and zero `forget`-retracted leaks across all world withdrawn tokens with zero LLM variance.
  - To corroborate narrative quality (explicit conflict attribution, clean-decoy non-hallucination, and explicit withdrawal verification on any `retracted_mentions`), each narrative judge (`gpt-6.2-astra` and `claude-opus-5-5`) is calibrated on `>= 100` blind stratified audit outputs (drawn from pilot + dev + synthetic negative probes covering conflict disclosure, superseded history, retracted-fact traps, and clean decoys) labelled by an independent **3-family model panel** weighted `1.0` per provider family (R138):
    - When calibrating `openai:gpt-6.2-astra` (OpenAI excluded): Anthropic (`claude-opus-5-5`, weight `1.0`) + Google (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`, combined weight `1.0`) + xAI (`grok-4.7`, weight `1.0`, 4th independent family).
    - When calibrating `anthropic:claude-opus-5-5` (Anthropic excluded): OpenAI (`gpt-6.2-astra`, weight `1.0`) + Google (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`, combined weight `1.0`) + xAI (`grok-4.7`, weight `1.0`, 4th independent family).
  - Until a direct xAI provider route lands in [eval/runner/stats/panel-run.ts](../../eval/runner/stats/panel-run.ts), `xai:grok-4.7` blind panel votes are collected via the blind-chunk subagent import protocol proven in [eval/runner/ontology-sql/beam-judge-check.ts](../../eval/runner/ontology-sql/beam-judge-check.ts).
  - Ties without strict provider-family majority (`> 50%` of panel weight) count as `cant_tell`. Calibration reports the dropped `cant_tell` fraction and **fails** if `cant_tell > 15%` or if per-arm `kappa < 0.6` on `>= 100` decided outputs.
  - Every published table citing panel-checked judge outputs states: **`checked by a model panel, not people`**.

## Interim look

Because the combined counted wave sits in the `over-500` paid tier, this plan registers **one** interim look at exactly 50% of counted units (R113):

- **Interim sample:** Track 1B seeds `31..35` (5 worlds, 120 questions/model, 30 contradiction questions/model) and Track 2 seeds `1001..1020` (20 worlds, 80 tasks/model/arm).
- **Statistical bounds:** Two-sided O'Brien-Fleming group-sequential boundaries at overall `alpha = 0.05`:
  - Interim efficacy boundary: `alpha_1 = 0.0052` (`|Z| >= 2.797`).
  - Final boundary: `alpha_2 = 0.0480` (`|Z| >= 1.977`).
- **Early stop for efficacy:** Stop at half-N only if Track 2 paired lift crosses `|Z| >= 2.797` in the winning direction across all four models with Track 1A keyless flags clearing `>= 50%` recall, zero `forget`-retracted leaks, and clean write-cost verification; any early-stopped estimate is explicitly labelled as interim-stopped and possibly overstated.
- **Early stop for futility or safety:** Stop at half-N if conditional power under the planned +8 pp Track 2 lift falls below `0.10`, or immediately on any `forget`-retracted fact leak, unresolved `> 5%` output-cap truncation, or harness-integrity failure. No other interim look counts.

## Budget

Every paid launch runs inside an open budget-ledger run (`--paid --budget-run-id <id> --budget-ledger <path>`) via [eval/runner/budget-ledger.ts](../../eval/runner/budget-ledger.ts), reserving worst-case request cost before dispatch and reconciling actual usage from provider responses. Reaching the configured ledger cap pauses execution cleanly at the unit boundary without corrupting checkpoints, allowing resumption from `checkpoint.ndjson` after cap approval. Paid `particle-1` calls run strictly inside a single granted crew paid window. Program dollar totals, itemized per-arm estimates, and caps live privately in tracking issue `GST-4402` and the private crew report, never in this public repository.

## Registry entry

Registered in [docs/benchmarks/preregistrations.d/b1-citations-entity-views.json](preregistrations.d/b1-citations-entity-views.json) with `id: "b1-citations-entity-views"`, `registered: "2026-12-01"`, and `paid_tier: "over-500"`.

## Amendments

### Amendment A1 (2026-12-01): Track 2 corpus `b1-audit-gen/2` (single baseline ceiling raise, R61)

During the Track 2 frontier pilot on seed `201` (24 cells across `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon`), `baseline-792-starter` hit a `12/12` (100.0%) ceiling (`p = 0.032` against the preregistered `< 75%` headroom gate, while `treatment-793-starter` matched `12/12` with `-28%` to `-59%` lower cost and `1.25–1.75` fewer turns) because `b1-audit-gen/1` stored conflict updates and milestones in telltale `notes/<slug>-*` pages surfaced directly by `get_backlinks` beside identical boilerplate weekly logs.

Before running pilot seeds `202..204` or any Track 2 counted seed, this single R61 amendment upgrades Track 2 to `b1-audit-gen/2` (`eval/generators/b1-audit-gen.ts`, regenerated `eval/data/b1-citations-entity-views/seed-commitments.json`) without changing `baseline-792-starter`, tool behavior, prompts, or the scorer:

- **Uniform weekly logs (zero `notes/*` slugs):** All 6 entities keep their `companies/<slug>` pages (so `get_page` and its `## Facts` table remain reachable on both arms, preserving line 66's no-hard-impossibility guarantee) and carry 52 uniform `logs/<slug>-2025-w01..w52` operations logs (318 pages/world) with balanced routine checklists, burying conflict updates, confirmations, and dated `add_timeline_entry` milestones inside deterministically seeded weeks on both arms identically.

- **Committed `b1-audit-gen/2` SHA-256 hashes (`seed-commitments.json`):**
  - `dev` (101..103): worlds `7894b49aaefc533175328628f02c0d6b50c4f87f0213e6842e335780f8f7d5eb`, tasks `4046846f17a342ab1f2f5683012c33cb9ae7f3500c162fc0da1dddc4507da4d0`
  - `pilot` (201..204): worlds `a0064fd02aca86816179876da95dab107bdfcf7f8863e31c74393a5a39b40843`, tasks `10fca5a6a33930ad93c880ecd458e7cfb7e96be8c7ff15af4ea994ce328e717a`
  - `counted-interim` (1001..1020): worlds `889fb77a96d2b7bc989c1b342cd55b6853a4a1de06c06360b8e9f1de6b2d90e1`, tasks `673cd70e4f06244857e830c72818a51328463e6337e0d4e3c939b2b0f2ddf28b`
  - `counted` (1001..1040): worlds `f713979302bff60ecb4d02b67fbe44a0a48af3035bc452d3a39baccbef4d4618`, tasks `34581fd411fd9f27c9f50d03e5d6f450f185d75d493cf54968ce2f1ac5835764`

Track 1A, Track 1B (`pinned-questions-gen/1`), and the already-completed keyless Track 3 write-overhead receipt (`docs/benchmarks/b1-citations-entity-views/track3-write-overhead.json`, run on `b1-audit-gen/1` at 45 weekly logs + `pinned-questions-gen/1`) are unchanged. If `baseline-792-starter` still scores `>= 75%` on `b1-audit-gen/2` seed `201`, no second ceiling raise will be made.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
