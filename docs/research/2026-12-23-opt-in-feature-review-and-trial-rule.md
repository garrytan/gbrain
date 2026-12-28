# Opt-in feature usefulness review (17 features kept off) and the live-trial rule

> **Status:** Measured belief + negative / null findings · **Date:** 2026-12-23

- **We learned:** Seventeen opt-in GBrain features were kept off after reviewing existing benchmarks, decision records, and code paths. Only four showed concrete harm in tests; the remaining thirteen either produced no clear gain over default retrieval or were never properly measured — so most were not proven bad, only unproven. Six of the search toggles (`search.entity_anchoring`, `search.supersession_promote`, `search.alias_token_hop`, `search.qualified_aliases`, `search.title_qualified`, `search.keyword_phrase`) never got a fair test and now wait for one isolated retest each on PostgreSQL, real embeddings, reranker on, current defaults, newest models, and unseen questions; all six — along with the other eleven kept off without a retest — stay on the `rust-next/` "do not port" list until a fair test passes and explicit owner approval is granted. The shared mistake was enabling opt-in features with no way to tell whether they helped; going forward, every live trial requires an owner, an end date, and server-recorded measurement before it starts.

## Question

Which opt-in retrieval, recall, indexing, and advisory toggles actually improve real user outcomes beyond GBrain's defaults, which ones caused harm or had no verified benefit, and what operational rule prevents accumulating unmeasured switches in both v1 and the native Rust rewrite (`rust-next/`)?

## Prior belief and confidence

Moderate confidence before the review that several opt-in retrieval and recall flags represented incremental wins waiting to be turned on by default. Low confidence on which individual flags had held-out proof versus only dev experiments or motivating examples.

## What would disprove it

For any individual toggle kept off below: a preregistered paired held-out evaluation against current GBrain defaults (including default-on `search.query_facts_block` and `search.evidence_date_header`) whose lower 95% confidence bound clears a meaningful quality, latency, or accuracy threshold without safety, visibility, or correctness regressions, paired with server telemetry that confirms live firing and benefit.

## Tested revision, method, and strongest baseline

- **Tested revision:** Code and defaults audited at [`v0.60.875.0`](https://github.com/garrytan/gbrain/releases/tag/v0.60.875.0) (`6cb1d724e891`) and `master` (`2f137b9d`), reconciling every public benchmark in [`garrytan/gbrain-evals`](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks), decision records under [`internal/docs/eval/decisions/`](../../internal/docs/eval/decisions/README.md), and merged pull requests in `garrytan/gbrain`.
- **Strongest baseline:** Default GBrain retrieval, recall, and persistence behavior — specifically default-on `search.evidence_date_header` ([#12897](https://github.com/garrytan/gbrain/pull/12897)), default-on `search.query_facts_block` ([8k conversion benchmark](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-26-gbrain-8k-conversion.md): `+16.0 pp`, `183/200` vs `151/200` on sealed confirmation v2), on-demand `context_pack`, and resource-gated `halfvec` expression HNSW indexing ([#12957](https://github.com/garrytan/gbrain/pull/12957)).
- **Method and controls:** Read-only evidence audit separating every feature into three explicit categories — **(1) caused harm in tests**, **(2) tested without a clear benefit**, and **(3) never properly measured** — so unproven features are never mislabeled as proven bad. Code paths and request-logging schemas were inspected directly to verify whether each toggle can fire under current defaults and whether server logs can observe its effect.

## Observed result

### Group 1 — Caused harm in tests (4 features)

These four features exhibited concrete regressions, safety-bar failures, or cache-eviction harm in benchmarks or regression tests.

#### 1. `search.evidence_tail_trim`
- **What it was meant to do:** Trim lower-ranked conversation excerpts with low lexical overlap out of search results to shorten packed context and save tokens ([`src/core/config.ts`](../../src/core/config.ts), [`src/core/search/evidence-tail-trim.ts`](../../src/core/search/evidence-tail-trim.ts)).
- **What we measured:** In the LongMemEval-S development benchmark ([2026-10-21 external ideas wave A2](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-21-external-ideas-wave-a2.md)), tail trimming reduced delivered tokens by `36.6%` on `217/500` questions with `0` net Sonnet accuracy gain (`463/500` vs `463/500`) while reliably breaking a knowledge-update question. Regression testing also reproduced dropping follow-up corrections and retractions ranked past the top three when they paraphrased or lacked query-word overlap with rank one (remediated with a retention guard in [#12964](https://github.com/garrytan/gbrain/pull/12964), while keeping the flag off by default).
- **Why it is off:** Dropping contradicting evidence carries direct wrong-answer risk with zero net accuracy gain in evaluation.
- **Evidence that would justify another try:** A paired held-out evaluation on `v0.60.875.0+` (including [#12964](https://github.com/garrytan/gbrain/pull/12964)) proving zero contradiction or knowledge-update regressions across frontier readers alongside material latency or cost savings.

#### 2. `serve.vector_prewarm`
- **What it was meant to do:** Preload PostgreSQL HNSW vector indexes into `shared_buffers` at `gbrain serve` startup to avoid cold first-query latency ([#7519](https://github.com/garrytan/gbrain/pull/7519), [`src/core/vector-prewarm.ts`](../../src/core/vector-prewarm.ts)).
- **What we measured:** As documented in [`src/core/vector-prewarm.ts`](../../src/core/vector-prewarm.ts), prewarming HNSW pages past `PREWARM_SHARED_BUFFERS_SHARE = 0.5` (`50%` of `shared_buffers`) evicts heap, keyword-index, and catalog pages that other reads rely on, trading vector first-touch latency for degraded steady-state reads; startup therefore skips prewarm whenever total HNSW index size exceeds half of `shared_buffers`. The oversized-index problem was instead addressed structurally with ~3x smaller `halfvec` expression HNSW indexes at recall parity (`<= 0.001` vs matched `fp32` HNSW) in [#12957](https://github.com/garrytan/gbrain/pull/12957) and [#13150](https://github.com/garrytan/gbrain/pull/13150), which intentionally kept `serve.vector_prewarm` off.
- **Why it is off:** Buffer-cache eviction hazard when vector indexes outgrow `shared_buffers`, and structurally superseded by `halfvec` expression HNSW indexing.
- **Evidence that would justify another try:** A reproducible PostgreSQL benchmark on a brain whose `halfvec` HNSW index fits well inside `50%` of `shared_buffers` demonstrating measurable cold-start p50/p95 savings with zero non-vector buffer hit-rate regression.

#### 3. `put_page.similar_pages`
- **What it was meant to do:** Emit an advisory after `put_page` when similar pages already exist so agents avoid creating duplicate notes ([`src/core/similar-pages.ts`](../../src/core/similar-pages.ts), [`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** Held-out evaluation H5b ([`internal/docs/eval/decisions/p5-dev-2026-10-04/verdicts.md`](../../internal/docs/eval/decisions/p5-dev-2026-10-04/verdicts.md), 60 tasks x 2 models) **failed**: duplicate rate moved from `3.06%` to `2.22%` (95% CI `-2.8` to `+1.1 pp`, spanning zero) while **wrong merges rose from `2.50%` to `3.75%` (`+1.25 pp`, breaching the `+1.0 pp` harm ceiling)**. Separately, [#12967](https://github.com/garrytan/gbrain/pull/12967) suppressed noisy tier-4 fuzzy title matches on recurring chronological/template page types and tightened remote candidate visibility checks fail-closed.
- **Why it is off:** Wrong merges exceeded the harm limit in held-out testing without statistically reliable duplicate reduction.
- **Evidence that would justify another try:** A fresh held-out rerun including [#12967](https://github.com/garrytan/gbrain/pull/12967) showing statistically significant duplicate reduction while keeping wrong merges strictly below the `+1.0 pp` ceiling and passing remote visibility isolation tests.

#### 4. `skills.resolver.enabled` (`--skill-loading`)
- **What it was meant to do:** Dynamically pick and load only prompt-relevant skills instead of injecting the entire installed skill catalog into every turn ([`src/core/setup/skills-block.ts`](../../src/core/setup/skills-block.ts)).
- **What we measured:** In the offline skill-ranker benchmark ([2026-11-07 skill-ranker offline benchmark](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-07-skill-ranker-offline.md)), the word-based ranker beat static lists on hit@5 at 250 / 750 / 1,500 skills (`48% / 52% / 58%` vs `33% / 28% / 18%`) but **failed** the no-skill gate. Follow-up gate calibration ([`internal/docs/research/2026-11-14-skill-resolver-no-skill-gate.md`](../../internal/docs/research/2026-11-14-skill-resolver-no-skill-gate.md)) cut false suggestions to `7/61` on a 351-skill set (`top_gate=0.6`), **but still injected false skill blocks on `93/112` (`83%`) no-skill requests on a 750-skill catalog**.
- **Why it is off:** High false-positive skill injections on large catalogs pollute ordinary turns that need no skill.
- **Evidence that would justify another try:** A redesigned no-skill gate or bounded model-assisted picker that passes both hit@5 recall and the no-skill false-positive ceiling on a 750+ skill catalog, with latency and per-turn spend bounds verified end to end.

---

### Group 2 — Tested without a clear benefit (7 features)

These seven features were tested in dev or sealed evaluations and did **not** show a clear, generalizable win over default GBrain behavior (inconclusive confidence intervals, inert tool output, preempted in code by a stronger default, or dev/synthetic-only tests without production-stack validation). **They were not proven harmful or permanently bad — they failed to clear the evidence bar to stay on.**

#### 5. `search.evidence_titles`
- **What it was meant to do:** Prepend the page title onto packed search excerpts so the reader sees which page each snippet came from ([`src/core/config.ts`](../../src/core/config.ts), [#12897](https://github.com/garrytan/gbrain/pull/12897)).
- **What we measured:** Sealed 8k confirmation v2 benchmark ([2026-10-26 8k conversion benchmark](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-26-gbrain-8k-conversion.md), F2/D2, 200 questions) ruled **inconclusive** (`+1.0 pt`, 95% CI `-1.0` to `+3.0`, 3 wins / 1 loss) and added `0` points on top of default-on `search.query_facts_block` on Sonnet 5.5 (`183/200` vs `183/200`).
- **Why it is off:** No reliable incremental accuracy gain over default retrieval.
- **Evidence that would justify another try:** A paired held-out evaluation layered on current defaults whose 95% CI lower bound is above zero without increasing budget-dropped evidence.

#### 6. `search.query_budget_unit` (`=auto`)
- **What it was meant to do:** Allow `query` to switch automatically from whole pages to packed chunks when a token budget is set ([`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** Sealed 8k confirmation v2 benchmark ([2026-10-26 8k conversion benchmark](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-26-gbrain-8k-conversion.md), F1/D1, 200 questions) ruled **inconclusive** (`+1.5 pts`, 95% CI `-2.0` to `+5.0`, 7 wins / 4 losses) and added `0` points on top of default-on `search.query_facts_block` on Sonnet 5.5 (`183/200` vs `183/200`).
- **Why it is off:** Inconclusive against default `query`, and adds an extra implicit budget path that alters how downstream stages behave when callers omit `token_budget`.
- **Evidence that would justify another try:** Paired held-out accuracy or token-efficiency improvement over default `query` with explicit budget-drop and truncation telemetry.

#### 7. `search.temporal_fact_reserve`
- **What it was meant to do:** Reserve up to 15% of a `query` token budget for question-ranked dated facts when the query contains a temporal cue ([`src/core/search/query-arms.ts`](../../src/core/search/query-arms.ts)).
- **What we measured:** BEAM development gate 1 ([facts-lanes fix 3 temporal reserve](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-05-memory-proof-wave-dev/facts-lanes-fix3-temporal-reserve.md)) lifted temporal reasoning `0.486 -> 0.660` (8 wins / 0 losses) and pooled `0.658 -> 0.685` (event ordering `+0.003`, 9 wins / 13 losses), but gate 2 was **vacuous** (`0` triggers across 5 test sets; [`internal/docs/eval/decisions/temporal-fact-reserve/README.md`](../../internal/docs/eval/decisions/temporal-fact-reserve/README.md)). Code inspection at `v0.60.875.0` ([`src/core/search/query-arms.ts`](../../src/core/search/query-arms.ts)) also confirmed that default-on `search.query_facts_block` runs first and **returns early, completely preempting `applyTemporalFactReserve` on every `query` where the caller passes `token_budget > 0`**.
- **Why it is off:** Vacuous gate 2, and superseded/preempted in code by default-on `search.query_facts_block` (`+16.0 pp` on sealed confirmation v2).
- **Evidence that would justify another try:** A paired held-out temporal benchmark proving incremental gain *above* default-on `search.query_facts_block`, with non-overlapping execution semantics.

#### 8. `search.fact_source_pages`
- **What it was meant to do:** Attach the underlying source conversation pages alongside matched facts in `query` results ([`src/core/config.ts`](../../src/core/config.ts), [`docs/architecture/RETRIEVAL.md`](../architecture/RETRIEVAL.md)).
- **What we measured:** Dropped before held-out evaluation in the [2026-10-26 8k conversion benchmark](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-26-gbrain-8k-conversion.md) (F4) because on development data it changed only **1 tool result out of 100 and 0 verdicts**.
- **Why it is off:** Effectively inert on development evaluation data.
- **Evidence that would justify another try:** A benchmark where fact hits demonstrably miss decisive source-page context, showing measurable verdict gains without crowding out primary ranked pages.

#### 9. `context.proactive_brief`
- **What it was meant to do:** Automatically inject a short proactive note brief before the assistant invokes search ([`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** Closed default-off across two benchmark suites: D6 ([2026-10-14 proactive brief dev](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-14-proactive-brief-dev.md), 72 pairs x 3 readers) scored `70/72` vs `70/72` (`0` pts, 95% CI `-5.5` to `+5.5`, missing `14/72 = 19.4%` of relevant notes); D7 ([2026-10-15 Cat 41 brief](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-15-cat41-brief.md), 48 native coding-agent sessions) cut time-to-first-correct by only `-6%` (ratio `0.938`, 95% CI `0.853–1.032`, missing the `-20%` bar) and missed the `-5` pt success margin (`15/15` vs `14/15`, CI lower bound `-7.6` pts) because agents already called `context_pack` on their own in `19/20` brief-off sessions.
- **Why it is off:** No statistically significant accuracy or speed gain over agents fetching context on demand.
- **Evidence that would justify another try:** Paired end-to-end agent sessions beating on-demand `context_pack` on a preregistered latency or accuracy bar with logged follow-through rate.

#### 10. `search.entity_anchoring`
- **What it was meant to do:** Pull the canonical page for a named entity (and recent linked pages) into `query` and `search` when a question asks for current state ([`src/core/search/entity-anchor.ts`](../../src/core/search/entity-anchor.ts)).
- **What we measured:** Synthetic development gates 1 and 2 passed ([`internal/docs/eval/decisions/entity-anchoring-query/README.md`](../../internal/docs/eval/decisions/entity-anchoring-query/README.md), 3 seeds of appended corrections: accuracy `88.4% -> 100%`, stale-wrong `11.6% -> 0%`, freshness lag `0.139 -> 0`, `72/72` triggered per seed), **but gate 3 (held-out / harness validation) never ran** ([dev-cells.json](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-05-memory-proof-wave-dev/dev-cells.json) records `gate3-*-off` baselines only, with no on-arm).
- **Why it is off:** Held-out validation was never completed, and server request logs do not record when anchoring fires or changes returned evidence.
- **Evidence that would justify another try:** Completed gate 3 held-out evaluation against current default retrieval (including default-on `search.query_facts_block`), plus server telemetry recording anchor triggers before any live trial.

#### 11. `search.supersession_promote`
- **What it was meant to do:** Follow explicit `supersedes` link chains (up to 8 hops), promote the active replacement page, collapse repeated template log echoes, and down-weight relaxed title matches ([#11870](https://github.com/garrytan/gbrain/pull/11870)).
- **What we measured:** Functional correctness, ACL/privacy, and SQL/Rust parity tests passed in [#11870](https://github.com/garrytan/gbrain/pull/11870). No public [`garrytan/gbrain-evals`](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks) benchmark has validated an end-to-end accuracy gain on a production PostgreSQL + production embedding + reranker-enabled stack; internal development probes were limited to a constrained synthetic stack (PGLite + deterministic hash embeddings + reranker disabled + tight token cap).
- **Why it is off:** Unvalidated on production retrieval stacks (PostgreSQL + embeddings + reranker ON), and request logs do not record promotion events or outcomes.
- **Evidence that would justify another try:** A public held-out retrieval benchmark on PostgreSQL + production embeddings + reranker ON showing a statistically significant improvement over default ranking with zero stale-or-access regressions, plus server promotion telemetry.

---

### Group 3 — Never properly measured (6 features)

These six opt-in features have **no public evaluation benchmark or decision record** measuring whether they improve retrieval or recall quality. **They were not proven bad** — they were turned off because enabling unmeasured ranking changes creates unobservable complexity.

#### 12. `search.alias_token_hop`
- **What it was meant to do:** Expand searches using single-token aliases or nicknames so querying one name finds pages filed under another (proposed in [#5428](https://github.com/garrytan/gbrain/issues/5428), shipped opt-in in [#5694](https://github.com/garrytan/gbrain/pull/5694), [`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** No public benchmark or decision record exists; server telemetry does not record alias-hop triggers or ranking deltas.
- **Why it is off:** Never measured against default search.
- **Evidence that would justify another try:** A paired alias-retrieval benchmark measuring both recall gains and false-positive dilution on common short tokens, plus server trigger telemetry.

#### 13. `search.keyword_phrase`
- **What it was meant to do:** Boost exact multi-word phrase matches in `--match keyword` search so rare phrases inside long documents rank near the top (motivated by three long-document probe cases in [#7175](https://github.com/garrytan/gbrain/issues/7175), shipped opt-in in [#8148](https://github.com/garrytan/gbrain/pull/8148)).
- **What we measured:** No public `gbrain-evals` benchmark or decision record exists beyond the three motivating probe cases in [#7175](https://github.com/garrytan/gbrain/issues/7175).
- **Why it is off:** Never evaluated across a general keyword-search corpus for precision/recall tradeoffs.
- **Evidence that would justify another try:** A paired keyword-mode benchmark covering both long-document phrase lookup and short-document regression checks.

#### 14. `search.qualified_aliases`
- **What it was meant to do:** Match entities using qualified aliases (such as name combined with organization or role) to disambiguate common names ([#8943](https://github.com/garrytan/gbrain/pull/8943)).
- **What we measured:** No public `gbrain-evals` benchmark or decision record exists; [#8943](https://github.com/garrytan/gbrain/pull/8943) noted only a small local 19-query check where 2/19 regressed without it and kept the flag opt-in.
- **Why it is off:** Only a corpus-specific anecdotal check exists; no broad evaluation or live firing telemetry.
- **Evidence that would justify another try:** A public multi-corpus disambiguation benchmark showing net precision/recall gain without regressing ordinary alias lookups.

#### 15. `search.title_qualified`
- **What it was meant to do:** Match query terms against qualified/disambiguated page titles so similarly named pages separate more cleanly ([#8943](https://github.com/garrytan/gbrain/pull/8943)).
- **What we measured:** No public `gbrain-evals` benchmark or decision record exists (same local 19-query note in [#8943](https://github.com/garrytan/gbrain/pull/8943) as `search.qualified_aliases`).
- **Why it is off:** Never benchmarked across a general corpus and unobservable in passive logs.
- **Evidence that would justify another try:** A paired held-out retrieval benchmark demonstrating disambiguation gains without harming ordinary title recall.

#### 16. `recall.confidence_weighting`
- **What it was meant to do:** Weight stored facts by confidence score during `recall` so higher-confidence facts rank ahead of uncertain ones ([`src/core/facts/recall-config.ts`](../../src/core/facts/recall-config.ts), [`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** No public benchmark, decision record, or live measurement exists.
- **Why it is off:** Never measured.
- **Evidence that would justify another try:** A paired `recall` accuracy evaluation on mixed-confidence fact sets confirming higher reader accuracy without hiding valid low-confidence facts.

#### 17. `recall.group_by_entity`
- **What it was meant to do:** Group `recall` results by entity instead of returning a flat list when a query does not specify a single entity ([`src/core/facts/recall-config.ts`](../../src/core/facts/recall-config.ts), [`src/core/config.ts`](../../src/core/config.ts)).
- **What we measured:** No public benchmark or decision record exists.
- **Why it is off:** Never measured.
- **Evidence that would justify another try:** A paired evaluation of entity-unspecified `recall` queries showing higher answer accuracy or lower reader error than flat ranked facts.

## The shared mistake and the live-trial rule

**The shared mistake:** We turned opt-in features on with no way to tell whether they helped. Across most of these 17 flags, server telemetry recorded total calls or broad latency buckets without recording whether the feature actually fired, altered the returned results, or improved answers. Without instrumentation or a stop date, opt-in flags accumulate silently as untested production drift.

**The new live-trial rule:** Before any opt-in feature trial starts on a live server, three things must be written down up front:
1. **An owner** responsible for reviewing the evidence and deciding whether to promote to default-on or turn off.
2. **An end date** — no measured result by the end date means the feature turns off automatically.
3. **A concrete measure** of whether it helped. **If the server cannot record whether the feature fired and helped, add that instrumentation first or do not start the trial.**

## Limitations

- Turning off the 13 features in groups 2 and 3 does **not** prove they are bad ideas; it proves only that they lacked verified benefit over current defaults. Some have clear motivating signals (such as `search.entity_anchoring` in group 2, or `skills.resolver.enabled` in group 1 if its no-skill gate is repaired) and remain eligible for another try if they later pass the evidence bar listed above.
- This note documents the review and trial rule only; it makes no code changes and does not alter defaults for existing GBrain installations.

## Resulting product decision

- Keep all 17 features off by default in GBrain v1; do not alter existing user defaults in this documentation change.
- **Six search toggles wait for a fair isolated retest (one at a time):** `search.entity_anchoring`, `search.supersession_promote`, `search.alias_token_hop`, `search.qualified_aliases`, `search.title_qualified`, and `search.keyword_phrase` never received a fair production-stack test. Each waits for one isolated retest on PostgreSQL, real embeddings, reranker on, current defaults, newest frontier models only, and unseen questions not used to build the feature, scored against pre-set pass marks counting wins, wrong matches (false matches on names weighed heaviest), and added latency, with firing recorded explicitly. A clear win is proposed as default-on for everyone; no clear win means it stays off and can be removed.
- **Eleven toggles stay off without a retest:** `search.evidence_tail_trim`, `serve.vector_prewarm`, `put_page.similar_pages`, `skills.resolver.enabled`, `search.evidence_titles`, `search.query_budget_unit` (`=auto`), `search.temporal_fact_reserve`, `search.fact_source_pages`, `context.proactive_brief`, `recall.confidence_weighting`, and `recall.group_by_entity`.
- **Keep all 17 toggles on the native Rust (`rust-next/`) "do not port" list:** the six toggles waiting for a fair retest stay on the "do not port" list until one passes its fair test **and the project owner agrees** (tracked in [`docs/architecture/rust-roadmap.md`](../architecture/rust-roadmap.md)). The remaining eleven stay excluded absent new evidence clearing their reversal bar and explicit owner approval.
- Apply the live-trial rule (owner + end date + server-recorded measure before activation; auto-off on missing result at the end date) to every future opt-in trial.

## Evidence that would reverse that decision

For the six search toggles waiting for a fair test, clearing their pre-set production-stack retest bar (wins, low wrong-match rate with false name matches weighed heaviest, bounded latency, and recorded firing on unseen questions) justifies proposing default-on promotion; coming off the `rust-next/` "do not port" list requires both passing that fair test **and explicit owner approval**. For the remaining eleven toggles, each entry above states the paired held-out evaluation and server instrumentation that would be required to reconsider it.

## Reproducer

- Public benchmarks: [`garrytan/gbrain-evals/docs/benchmarks`](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks) (`2026-10-26-gbrain-8k-conversion.md`, `2026-10-21-external-ideas-wave-a2.md`, `2026-10-05-memory-proof-wave-dev/facts-lanes-fix3-temporal-reserve.md`, `2026-10-05-memory-proof-wave-dev/dev-cells.json`, `2026-11-07-skill-ranker-offline.md`, `2026-10-14-proactive-brief-dev.md`, `2026-10-15-cat41-brief.md`).
- Repository decision records and research notes: [`internal/docs/eval/decisions/README.md`](../../internal/docs/eval/decisions/README.md), [`internal/docs/eval/decisions/p5-dev-2026-10-04/verdicts.md`](../../internal/docs/eval/decisions/p5-dev-2026-10-04/verdicts.md), [`internal/docs/eval/decisions/entity-anchoring-query/README.md`](../../internal/docs/eval/decisions/entity-anchoring-query/README.md), [`internal/docs/eval/decisions/temporal-fact-reserve/README.md`](../../internal/docs/eval/decisions/temporal-fact-reserve/README.md), [`internal/docs/research/2026-11-14-skill-resolver-no-skill-gate.md`](../../internal/docs/research/2026-11-14-skill-resolver-no-skill-gate.md).
- Key code and PR references: [`src/core/search/query-arms.ts`](../../src/core/search/query-arms.ts), [`src/core/vector-prewarm.ts`](../../src/core/vector-prewarm.ts), [`src/core/config.ts`](../../src/core/config.ts), [#7519](https://github.com/garrytan/gbrain/pull/7519), [#8148](https://github.com/garrytan/gbrain/pull/8148), [#8943](https://github.com/garrytan/gbrain/pull/8943), [#11870](https://github.com/garrytan/gbrain/pull/11870), [#12897](https://github.com/garrytan/gbrain/pull/12897), [#12957](https://github.com/garrytan/gbrain/pull/12957), [#12964](https://github.com/garrytan/gbrain/pull/12964), [#12967](https://github.com/garrytan/gbrain/pull/12967), [#13150](https://github.com/garrytan/gbrain/pull/13150).

## Supersedes and next test

Supersedes no prior `docs/research/` entry; consolidates the disposition of 17 opt-in flags across earlier decision records and links the resulting exclusion list to [`docs/architecture/rust-roadmap.md`](../architecture/rust-roadmap.md). Next test: run one isolated production-stack fair retest each for the six queued search toggles (`search.entity_anchoring`, `search.supersession_promote`, `search.alias_token_hop`, `search.qualified_aliases`, `search.title_qualified`, `search.keyword_phrase`) against pre-set pass marks while keeping all six on the `rust-next/` "do not port" list until one passes and the project owner agrees, and enforce the live-trial rule on any future opt-in trial.
