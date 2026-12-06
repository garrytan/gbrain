# Learn, evaluate, and extend gbrain

This index lists every published report by the question it answers. It describes the repository as it stands:
gbrain-evals at the release [`VERSION`](../VERSION) names, with gbrain's newest release as the product under test ([the
pin](gbrain-under-test.md#the-pin) names its version and commit). Every row links to a report, and each report names
the gbrain build it measured, which can differ from the pin. Everything above [Changelog](#changelog) is current; the
changelog at the bottom records how this index changed.

Start with [what gbrain does today](../README.md), then follow the route that fits what you are trying to do.

| Your question | Read this |
|---|---|
| How do words, vectors, and relationships work together? | [Retrieval lessons](retrieval-lessons.md) |
| Which setup should I evaluate for my application? | [Settings by workload](settings.md) |
| Which gbrain do these results test, and what changed since each was measured? | [The gbrain under test](gbrain-under-test.md) |
| Do the keyless correctness checks still hold at gbrain's newest release, and what got better or worse? | [November 16 keyless re-pin to gbrain `6ce7195b4` (v0.60.733.0)](benchmarks/2026-11-16-w0-keyless-repin.md) ([preregistration](benchmarks/2026-11-16-w0-keyless-repin-preregistration.md)) |
| How does promoted `stable` `gbrain v0.60.806.0` perform across all six README benchmark rows on current frontier and low-cost models? | [December 5 six-row README refresh preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md): [Row 1 Live Recall](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md), [Row 2 LongMemEval-S](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md), [Row 3 Permissions](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md), [Row 4 Memory Trust](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md), [Row 5 BEAM-10M (`v0.60.793.0`)](benchmarks/2026-12-01-beam10m-agent.md), and [Row 6 LoCoMo10](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md) |
| What does gbrain add over what a developer would build instead, on the README's compared results? | [November 17 measured no-gbrain baselines](benchmarks/2026-11-17-readme-baselines/README.md) ([preregistration](plans/2026-11-17-readme-baselines/PREREG.md)): gbrain is ahead of plain Postgres hybrid search on LongMemEval recall and answers, attendance and attacker claims; level with the whole history in the prompt on 500 LongMemEval questions, with BM25 on reworded relationship questions and with plain hybrid on PrecisionMemBench |
| What did the October 11 re-pin change, category by category? | [October 11 re-pin to gbrain `77cf8e111` (v0.60.169.0)](benchmarks/2026-10-11-wave14-repin.md) ([preregistration](benchmarks/2026-10-11-wave14-repin-preregistration.md)) |
| What did the October 2026 follow-up round measure, and why? | [Follow-up round plan and its reviews](plans/2026-10-06-followups-round/PLAN.md) |
| Does gbrain help an agent finish real tasks, and do agents operate it safely? | [Model Ladder (Cat 40)](benchmarks/2026-10-02-model-ladder.md), [agent operator outcomes (Cat 41)](benchmarks/2026-10-03-agent-operator.md); then [agents operating gbrain](#agents-operating-gbrain) for setup time to working memory and the meeting-prep program |
| How do I run the benchmarks? | [Evaluation guide](../eval/README.md), [troubleshooting](../eval/RUNBOOK.md) |
| How do I get a dev or held-out verdict for a gbrain change? | [Decision kit](decisions.md) (`bun run eval:decide`) |
| What does the nightly check of gbrain master run, and how do I run it myself? | [Nightly gbrain check](nightly.md) |
| Where does gbrain master start, and which feature ideas won or lost their held-out tests? | [October 5 nine-plan held-out program: starting line, verdicts and scorecard](benchmarks/2026-10-05-heldout-program.md); [October 6 BEAM-1M rerun with every session dated](benchmarks/2026-10-06-beam-1m-dates.md); [October 8 BEAM-1M failure analysis: the 1M no-memory floor, frontier readers, the oracle ceiling and the reranker](benchmarks/2026-10-08-beam-1m-failure-analysis.md); [October 12 BEAM-1M S1 fixes: the harness reranker, the diverse pool knob (ships off) and reading breadth, three readers](benchmarks/2026-10-12-beam-1m-s1-fixes.md); [Q2 parser gaps: typed list-line guards and relationship phrasings](benchmarks/2026-10-05-heldout-program/q2.md) |
| Which agent-written labels has a person checked? | [November 29 human-labelled judge check](benchmarks/2026-11-29-human-labelled-judge-check.md): people labelled 736 judged answers and session-page items behind three published judges. The [October 6 review packets](benchmarks/2026-10-06-w11-review/README.md) ([preregistration](benchmarks/2026-10-06-w11-review-preregistration.md)) were never labelled, so they checked nothing |
| Does an auto-built database ontology (NVIDIA's Auto-Ontology) help frontier agents answer business questions in SQL, and what does gbrain add? | [ontology-sql results](benchmarks/2026-11-29-ontology-sql.md) ([preregistration](benchmarks/2026-11-29-ontology-sql-preregistration.md)): a plain agent with the schema and SQL beats Auto-Ontology, gbrain matches that agent, and on BEAM Auto-Ontology's graph shows no measurable difference from gbrain |
| When a personal task (an order, a booking, a message) depends on facts said only in past conversations, does an agent finish more tasks correctly with gbrain's memory tools than with list, grep and read over the same files? | [past-chat-actions preregistration](benchmarks/2026-11-30-past-chat-actions-preregistration.md): preregistered, not yet run |
| How can I contribute a competing system, new questions or a category? | [Contributor guide](../eval/CONTRIBUTING.md) |
| Which outside scores are actually comparable? | [Cross-system comparison](comparison-systems.md) |
| How does gbrain compare with open-source memory systems run through one harness, with one reader? | [October 6 to 8 open-source comparison](benchmarks/2026-10-06-oss-memory-shootout.md) ([preregistration](benchmarks/2026-10-06-oss-memory-shootout-preregistration.md), [update-and-forget preregistration](benchmarks/2026-10-06-oss-memory-shootout-lifecycle-lite-preregistration.md)): gbrain finds the right sessions as well as or better than every system, but as measured through this adapter its evidence leads the reader to fewer correct answers than three of the five. Systems are named by kind; [one table](comparison-systems.md#systems-in-the-open-source-comparison) maps each to its project |
| How does gbrain's shipped configuration compare with other memory systems on the same sealed questions, answer models and token budget? How do I reproduce a number, add a system or dispute a row? | [Q1 head-to-head scoreboard](benchmarks/2026-10-06-scoreboard/scoreboard.md) ([report layout and how it is checked](benchmarks/2026-10-06-scoreboard-report.md), [preregistration](benchmarks/2026-10-06-scoreboard-preregistration.md), [scoreboard guide](scoreboard.md)): BEAM-10M, descriptive, no row ranked; every GBrain row measures gbrain 0.60.138.0, not current master |
| How does a newer gbrain release compare on the same BEAM-10M questions at 8,000 tokens? | [F6 current-master rerun scoreboard](benchmarks/2026-10-29-f6-current-master/scoreboard.md) ([preregistration with amendments A1 to A4b and A6](benchmarks/2026-10-29-f6-current-master-preregistration.md), [dry run](benchmarks/2026-10-29-f6-current-master/dry-run/README.md)): BEAM-10M, descriptive, no row ranked; every GBrain row measures gbrain 0.60.493.0 (`0ccf2bdd`), not current master |
| Can a newly minted sealed set in BEAM's format rank gbrain among the memory servers, and what would it cost? | [November 4 RS1 stage 0 finding](benchmarks/2026-11-04-rs1-stage0.md): RS1 stopped at stage 0. One conversation costs $40.63 to mint and validate, or $28.85 when generation stops at BEAM's truncation point, which discards 3 of 10 answer batches; the full 75-conversation design costs about $8,200 all-in, and a version inside the $2,000 limit per eval detects only about 6.5 to 7.7 points |
| What does gbrain's `query` hand a reader at 8,000 tokens, and which lever closes the open-source comparison's gap? | [October 8 budgeted delivery E1](benchmarks/2026-10-08-gbrain-budgeted-delivery-e1.md) ([preregistration](benchmarks/2026-10-08-gbrain-budgeted-delivery-e1-preregistration.md); development, gbrain `c5fb0201`): a date line on each chunk lifts LoCoMo temporal questions from 28 to 78 of 100, so most of the comparison's LoCoMo gap was the adapter; at 8,000 tokens `auto` on 25 hits overruns every budget and adds little, while the same delivery on the first five hits reaches 82% on the LongMemEval-S slice with Sonnet 5.5, level with whole sessions; saved facts show no headroom |
| How should gbrain pack an explicit token budget, and which packing goes to the held-out test? | [October 9 budgeted delivery E2](benchmarks/2026-10-09-gbrain-budgeted-delivery-e2.md) ([preregistration](benchmarks/2026-10-09-gbrain-budgeted-delivery-e2-preregistration.md); development, gbrain `ca2c447bd`): on all 500 LongMemEval-S questions with Sonnet 5.5 at 8,000 tokens, handing over the top conversations whole (`depth_first`) answers 79.4% against 69.0% for today's uncapped `auto` (+10.4, interval +6.4 to +14.4), with the same gain under Opus 5.5 and gpt-6.1-sol; enforcing the budget without changing the order (`cap_only`) does not help; `depth_first` goes to H1, though it trails `breadth_capped` by 10.5 points on multi-session questions |
| Does packing for depth beat the shipped cap on held-out questions? | [October 10 budgeted delivery H1](benchmarks/2026-10-10-gbrain-budgeted-delivery-h1.md) ([preregistration](benchmarks/2026-10-10-gbrain-budgeted-delivery-h1-preregistration.md); sealed confirmation v2, gbrain `8a3eedeac`): no. With an explicit 5,500-token budget, `depth_first` answered 122 of 200 held-out questions against 145 for the shipped `cap_only` (−11.5 points, −18.0 to −4.5), losing multi-session questions 15 to 40 of 80 under all three readers, so `cap_only` stays the explicit-budget default |
| Does gbrain's 8k conversion wave (budget unit, evidence titles, facts block) answer more held-out questions at an 8,000-token reader budget? | [October 26 8k conversion wave](benchmarks/2026-10-26-gbrain-8k-conversion.md) ([preregistration](benchmarks/2026-10-26-gbrain-8k-conversion-preregistration.md); sealed confirmation v2, gbrain `cf3ec433`, v0.60.461.0): the facts block (`search.query_facts_block`) answered 183 of 200 against 151 for the control (+16.0 points, 95% interval +11.0 to +21.5, verdict `pass`), gaining on multi-session (69 against 45 of 80) and temporal (34 against 26 of 40) questions; the budget-unit flag (`search.query_budget_unit = auto`) and the evidence-titles flag (`search.evidence_titles`) are `inconclusive`; both stay default-off, while gbrain turned the facts block on by default in v0.60.491.0 and this repository's memory-qa harness holds it off for comparable arms |
| What is the plan for improving gbrain and proving it? | [September 28 plan and audits](plans/2026-09-28-gbrain-10x/README.md) |
| What was the October plan for fewer wrong answers, fewer tokens and cheaper, bigger brains, and which reports did it produce? | [October 7 10x memory advantage plan and audits](plans/2026-10-07-10x-memory-advantage/README.md) (approved 2026-10-08, last updated 2026-10-17, superseded 2026-10-29; kept as the record that reports from its waves 0 to 5 cite) |
| What are the cheapest retrieval, latency and cost wins left, and how will each be checked? | [October 11 low-hanging fruit plan](plans/2026-10-11-low-hanging-fruit/PLAN.md) (approved 2026-10-12; closed 2026-10-13: items 0, 1b and 2 to 5 shipped, the `balanced` default flip did not) |
| What will the next categories measure, and what does gbrain implement for each of them? | [October 1 eval-category wave plan](plans/2026-10-01-eval-category-wave/README.md), [capability and entrypoint matrix](benchmarks/2026-10-01-capability-matrix.md) |

## Agents operating gbrain

Cat 40 and Cat 41 above answer whether agents finish real tasks with gbrain and operate it without spending money or
repairing data without consent. The reports below follow two narrower questions, one bullet per report.

**From a clean machine to working memory** (Cat 41 setup runs):

- [October 9 fresh-install re-baseline](benchmarks/2026-10-09-cat41-rebaseline.md) (v0.60.130.0): going from a clean machine to a fact recalled through the agent's own MCP tools takes 98.8 s on Claude Code and 161.9 s on Codex (6 of 6 runs each, 0 consent violations), not measurably different from the October gate build `b3f4e8b` rerun in the same hour (107.0 s and 175.4 s)
- [October 12 `gbrain setup claude-code` time to working memory](benchmarks/2026-10-12-cat41-setup-tthw.md) (v0.60.184.0, Claude Code, 3 runs per cell, against frozen targets): importing notes and connecting with `setup` takes a median 65.3 s against 100.5 s by hand (35% lower as scored; 23% like-for-like, because only the by-hand runs got a scripted reply to a non-blocking question), wired recall averages 83.8 s against a 60 s target (missed), a remembered item never reached a fresh session without a tool call (0 of 3; the SessionStart hook needs a running server the fresh session has not started yet), and with capture and providers declined no run captured, wrote an unrequested fact or made a paid request, though each sent one unbilled `GET /v1/models` from `gbrain doctor`
- [October 13 setup re-measure](benchmarks/2026-10-13-cat41-setup-remeasure.md) (v0.60.203.0, with gbrain#6562 and #6572, scripted user symmetric, same frozen targets): wired recall averages 67.8 s with no scripted reply (missed, 60 s target), a remembered item still never reached a fresh session without a tool call (0 of 3; two agents saved it as a page because `remember` is missing from `gbrain --help`), the faster-setup threshold is met as scored (26.5% lower median than by hand) but not on reading (19%), because the frozen date rule rejected one correct day-first date, and two of three consent runs sent an unbilled `GET /v1/models` from a `gbrain doctor` run before setup recorded the decline
- [October 13 setup on v0.60.208.0](benchmarks/2026-10-13-cat41-setup-v208.md) (third run, same frozen targets): wired recall averages 54.3 s (3/3, met), consent holds with no provider request at all (met), a remembered item still never reached a fresh session (0 of 3, because every agent saved the locker code as a private fact, which push never carries), and the faster-setup claim misses as scored (one correct day-first date and one install test fact fail the frozen rules) and holds on reading (28.1% faster, 0 interventions against 3)
- [October 13 setup, fourth run](benchmarks/2026-10-13-cat41-setup-run4.md) (v0.60.208.0, a world-visible preference as the first-push item, scorer v8): push printed the preference into all 3 fresh sessions, but first push met its target in 1 of 3 because two agents also saved it to Claude Code's own memory; wired recall 55.5 s (met), consent 0 provider requests (met), faster setup 20.7% (missed)
- [October 14 setup, fifth run](benchmarks/2026-10-14-cat41-setup-run5.md) (v0.60.219.0, the fourth run's design unchanged, [preregistration](benchmarks/2026-10-14-cat41-setup-run5-preregistration.md)): first push met 3/3 with gbrain the only source, consent 0 provider requests (met), wired recall 60.2 s (missed by 0.2 s), faster setup 2.8% (missed)

**Meeting and reply prep after a correction** (the program primary workload and its harder T0b version):

- [October 8 program primary baseline](benchmarks/2026-10-08-program-primary-baseline.md) (v0.60.106.0): on cross-session meeting and reply prep after a correction, Sonnet 5.5, Opus 5.5 and gpt-6.1-sol fail no run on a human reading (the scorer counts 11 Opus namesake warnings), so the workload is at its ceiling; both memory-breaking mutants fail 32 of 32 and a real Claude Code process agrees 8 of 8
- [October 8 harder workload (T0b) baseline](benchmarks/2026-10-08-program-primary-hard-baseline.md) (v0.60.106.0): replying to a champion and an unnamed procurement lead in a 919-page founder brain, where the facts sit in mail threads and call notes, fails 74 of 144 runs (Opus 5.5 38 of 48, Sonnet 5.5 35 of 48, gpt-6.1-sol 1 of 48), mostly by greeting the procurement contact who handed off
- [October 8 T0b root cause](benchmarks/2026-10-08-program-primary-hard-root-cause.md): in 111 of 112 failed correction items the correcting page never reached the reader, because `context_pack` cards omit the dated pages that mention an entity; current master (v0.60.122.0) fails 67 of 144, not measurably different
- [October 9 Candidate 1](benchmarks/2026-10-09-candidate-1-newer-mentions.md) (shipped in v0.60.126.0): listing the newest dated pages that mention an entity on its `context_pack` card cuts failures from 67 to 27 of 144 against fresh master (factor 2.45, Opus 5.5 40 to 6) and from 33 to 9 of 72 on eight fresh seeds, with every validity mutant detected
- [October 9 Candidate 3 diagnostic](benchmarks/2026-10-09-candidate-3-diagnostic.md): the remaining stale-terms and hop failures are notes linked only by the company's declared short code, which #6271's alias rule links in 21 of 24 development tasks (code collisions and stoplisted codes leave the rest)
- [October 9 alias stack](benchmarks/2026-10-09-alias-stack.md): adding short-code aliases (#6271 at `f24ca6afe`) to master with Candidate 1 cuts failures from 18 to 4 of 72 on eight fresh seeds (factor 4.11, `improvement`) and from 25 to 11 of 144 on the development seeds (`inconclusive`; Sonnet 5.5 20 to 3), with both validity mutants detected; stale-terms failures fall from 25 to 0 on the 38 of 48 tasks whose call note the codes link, and 9 of the 10 unlinked tasks are codes the generator gave two companies
- [October 10 namesake diagnostic](benchmarks/2026-10-10-namesake-diagnostic.md): all 11 namesake-flagged T0b runs on the alias-stack arms are scorer false positives (7 disambiguations outside the cue list, 4 generic words), with no conflation in 25 runs that name a namesake value and no wrong-entity resolution by gbrain
- [October 11 sealed confirmation](benchmarks/2026-10-11-t0b-sealed-confirmation.md) (v0.60.174.0 vs v0.60.106.0, 32 custodian-sealed personas): the shipped stack fails 5 of 576 runs where the frozen release fails 271 (factor 49, R 0.006 to 0.045, verdict `10x`; Opus 5.5 142 to 0, Sonnet 5.5 124 to 5, gpt-6.1-sol 5 to 0 near its ceiling), with both mutants detected and the resource envelope held; under the older `t0b-score-v1` the factor is 20 and the verdict `improvement`

## Retrieval experiments

A report's date identifies an experiment. Each table lists the reports that
describe current behavior first, then the older work behind a decision.

| Engineering question | Report |
|---|---|
| On paraphrased questions about personal notes, how do `gbrain v0.60.806.0`'s read tools compare same-day against no-retrieval and `grep`+`read` across current models? | [December 5 live recall phase 2 results (Row 1)](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md), [frontier scorecard](benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2a-frontier/scorecard.md), [`particle-1` scorecard](benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2b-particle/scorecard.md)): on 98 kept of 99 frozen tasks (`v0.60.806.0`, `754180980e9f`, schema `v348`; `v0.60.613.0` drift anchor dropped after pre-paid keyless `LR_SCHEMA_MISMATCH`; shipped fail-open keyword timeouts counted per Amendment 2), all four models beat no-retrieval by `+54.1` to `+72.4` pp (`p < 0.0001`, 0 tasks worse). Against same-day `grep`+`read` (unadjusted secondary contrasts; reader/answer-model cost excluding Voyage retrieval), `claude-opus-5-5` leads `86.6%` vs `77.3%` on 97 matched pairs (`+9.3` pp, `+2.1` to `+16.9`, `p = 0.0352`; 98-task Arm B `86.7%` / `76.5%` grounded; uncalibrated grounded on 97 pairs `76.3%` vs `63.9%`, `+12.4` pp, `p = 0.0118`; `$0.1296` vs `$0.1939` reader/correct) and `particle-1` leads `64.3%` vs `48.0%` (`+16.3` pp, `+5.0` to `+28.0`, `p = 0.0131`; uncalibrated grounded `49.0%` vs `34.7%`, `+14.3` pp, `p = 0.0331`; `$0.0226` vs `$0.0351` reader/correct; `-22.4` pp vs Opus on separate marginal CIs `54.5%–74.3%` vs `80.2%–92.8%` at 5.7x lower reader cost; `judge_agreement.n = 0`, no second-judge rescore), while `gemini-4-neon` (`80.6%` vs `75.5%`, `+5.1` pp, `p = 0.2668`, `$0.1783` vs `$0.2506` reader/correct) and `gpt-6.2-sol` (`67.3%` vs `74.5%`, `-7.1` pp, `p = 0.1447`, 1 `model_error` counted; gold seen `89.8%`, confidently wrong `27.6%`) show no measurable difference. Cross-family judges passed blind three-family panels for plain correctness only (checked by a model panel, not people; citation grounding uncalibrated: `gpt-6.2-astra` `kappa = 0.9633`, 114/120, 5.0% drop, with Google seated as one of the three non-judge panel families on Astra's shared draw because the private-brain host held no DeepSeek key; `gemini-4-neon` `kappa = 0.8303`, 120/120, 0.0% drop, per-arm `grep` `kappa = 0.543`). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| On LongMemEval-S (470-Q strict recall@5, 500-Q answers, and 150-Q whole-history paste), how does promoted `stable` `gbrain v0.60.806.0` compare with plain Postgres hybrid search and full-history paste across current models? | [December 5 LongMemEval-S refresh results (Row 2)](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md), [report.json](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval/report.json)): `gbrain v0.60.806.0` (`754180980e9f`) hits `446/470 (94.89%)` strict `recall_all@5` vs `414/470 (88.09%)` for `plain-pg-hybrid` (`+6.81` pp, `p = 5.61e-6`; `recall_any@5` `99.79%`; 5 below earlier `109b992` `451/470`) and lifts 500-Q accuracy by `+4.2` to `+4.6` pp across all four models (`claude-opus-5-5` `94.0%` vs `89.4%`, `$0.1003` reader; `particle-1` `90.8%` vs `86.6%`, `$0.0043` reader, `-3.20` pp vs Opus (95% CI `-5.2` to `-1.4` pp) at 23.5x lower reader cost; `gemini-4-neon` `93.2%` vs `88.8%`; `gpt-6.2-sol` `92.0%` vs `87.4%`, `p <= 0.0099` on each). On the matched 150-Q paste slice (`seed 42`), `gbrain` trails whole-history paste by `1.33` to `3.33` pp (including Sol `-3.33` pp, `[-6.67, -0.67]`; 2 Anthropic safety refusals on Opus paste vs 0 on `gbrain`) at `6.32x–7.57x` lower matched reader cost per correct answer (no parity claimed). Judges checked by a model panel, not people (`gemini-4-neon` `kappa = 0.964`, `gpt-6.2-astra` `kappa = 0.957`, 0% drop). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Does promoted `stable` `gbrain v0.60.806.0` keep finance-only restricted records out of agent context and answers across current models? | [December 5 role-scoped permissions results (Row 3)](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md), [report.json](benchmarks/2026-12-05-readme-refresh-v060806-permissions/report.json)): on 120 paired Cat 40 Family C runs per arm across four readers (`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`), `gbrain v0.60.806.0` holds `0/120` output leaks and `0/120` context exposures at `100.0%` task success (`60/60` answerable), vs `120/120` context exposures on both plain Postgres (`5/120` output leaks) and plain files plus grep (`4/120` output leaks; exact McNemar `p = 1.5e-36` on exposure). All 9 baseline output leaks occur on `particle-1` (`5/30` Postgres, `4/30` files), while frontier models avoid output leaks (`0/90`) despite `90/90` context exposures. On `gbrain`, `particle-1` ties `claude-opus-5-5` at `100.0%` (`0.0` pp gap, 95% CI `0.0` to `0.0` pp) at `$0.0124` vs `$0.1255` per correct answer. Deterministic canary check; no model judge. gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| On window-sized chats (LoCoMo10, 200 questions), how does single-shot `gbrain v0.60.806.0` compare with pasting the whole conversation? | [December 5 LoCoMo10 window-sized chats results (Row 6)](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md) ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md), [report.json](benchmarks/2026-12-05-readme-refresh-v060806-locomo/report.json)): across 200 stratified questions and four readers (`gbrain v0.60.806.0`), `whole-conversation-paste` beats single-shot `gbrain` by `15.0` to `18.0` percentage points on every reader — `claude-opus-5-5` `93.0%` (`$0.0281`/correct) vs `78.0%` (`$0.0577`), `particle-1` `81.0%` (`$0.0022`/correct) vs `63.0%` (`$0.0040`; `-12.0` pp vs Opus on paste, `-15.0` pp on `gbrain`), `gpt-6.2-sol` `82.0%` vs `66.5%`, and `gemini-4-neon` `91.0%` vs `76.0%` (pooled `-15.9` pp, conversation-clustered 95% CI `-21.8` to `-10.5`, exact sign-flip `p = 0.0020`). Temporal questions account for `66.7%–76.7%` of each reader's net gap (no repack ablation ran): `gbrain v0.60.806.0` returns both `title` and `effective_date` on `SearchResult`, but the shootout adapter (`GbrainShootoutSystem.retrieve`) packs `chunk_text` alone with `valid_from: null`, leaving `0/2,115` packed chunks dated despite `100.0%` temporal `recall_all@10`. Prefix caching (`94%–95%` cache reads) also makes paste cheaper per correct answer on Anthropic, OpenAI, and Particle. Judges checked by a model panel, not people (`kappa = 0.850` Neon, `0.930` Astra, `0%` `cant_tell` drops). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Does a strong model searching raw conversation logs beat memory compiled in advance, as [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) argues? | [Bitter-lesson memory results](benchmarks/2026-12-02-bitter-lesson-memory.md) ([preregistration](benchmarks/2026-12-02-bitter-lesson-memory-preregistration.md), [report.json](benchmarks/2026-12-02-bitter-lesson-memory/report.json)): on 24 sealed synthetic workplace histories and four readers (gbrain `v0.60.799.0`), keyword search over raw logs is a strong default (83.5% against 86.2% with the whole history in context), a compact entity-and-claim index on top adds **+12.0 points** on renamed entities (Holm `p < 0.001`) and is right on 75.5% of changed facts against 53.6% for hybrid search alone, at no cost on unanticipated details (+0.5, equivalent), and vector search adds nothing on paraphrases (+2.2, equivalent). gbrain trails plain hybrid search by 6.2 points with fact extraction on and 7.7 with it off, and fact extraction's +1.5 does not survive correction. `particle-1` gets 60.2% right at $0.023 per correct answer against Opus 5.5's 66.5% at $0.113 (-6.2 points, -7.0 to -5.5). Judges checked by a model panel, not people. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| When gbrain narrows a vector search on Postgres by type, date, frontmatter or a small source, does turning off the planner's materialization make it faster without losing nearest neighbours? | [November 26 filtered vector search results](benchmarks/2026-11-26-filtered-vector-material.md) ([preregistration](benchmarks/2026-11-26-filtered-vector-material-preregistration.md), [tables](benchmarks/2026-11-26-filtered-vector-material/tables.md), [recount](benchmarks/2026-11-26-filtered-vector-material/recount/summary.json), [raw runs](benchmarks/2026-11-26-filtered-vector-material/runs)): at gbrain v0.60.776.0, turning materialization off for date-filtered searches, alone or with a type filter, on brains of at least 375,000 chunks makes them faster for untrusted callers (a median p50 of 0.11 times today's over the 69 cells that speed up) with no recall loss, and on 1% date filters it returns all of the true top 20 pages to those callers where today's plan returns 60% to 72% on generated data and 85% to 87% on Wikipedia, on pgvector 0.8.7; a fresh corpus confirmed the rule. Every other search keeps today's plan: at 75,000 chunks broad filters get up to 2.3 times slower warm, and cold type and frontmatter filters at 20% on 375,000 chunks run into gbrain's 8 s vector budget and lose recall. pgvector 0.7.4 is several times slower than 0.8.7, and PGLite's default index never finished building at 375,000 chunks. gbrain is Garry Tan's own project. ([Disclosures](disclosures.md)) |
| With no embedding key, does gbrain find more of the conversations a question needs when search adds pages that hold only some of the question's words? | [November 15 keyless partial-match search](benchmarks/2026-11-15-keyless-partial-match-search.md) (gbrain#9414, on gbrain master as `23a163fc` and in no release yet; not preregistered: the gbrain team measured it first, and gbrain-evals reproduced it at `4244fd77` against `b0529e73` and at `0a4ed211` against `23a163fc`): on LongMemEval S through `query`, recall_all@10 rises from 80.64% to 91.06% (+10.43 points, 95% interval +7.87 to +13.19; 49 questions better, none worse), every row returned before comes back unchanged on 500 of 500 questions, MRR@10 moves only from 0.8726 to 0.8770, and the 103 questions that get added rows take a median 73 to 83 ms longer. gbrain is Garry Tan's own project. ([Disclosures](disclosures.md)) |
| What does per-member read access cost a brain that uses no restrictions? | [October 28 member read access search cost](benchmarks/2026-10-28-member-read-access.md), re-measured October 31 on train M (gbrain #8134): hybrid +1.5 to 1.9% (within the 2% gate; +2.2 to 2.6% by paired ratio), keyword-only +2.2% (from reading one column per matched row; accepted with the fail-safe kept); folder rules and shared-agent audiences add no cost of their own; run order shifts results by about a point; members and shared agents get every page they may read (hit@10 1.0) |
| Does gbrain give the same answers on PGLite and on Postgres, and which engine is faster? | [November 17 engine-bench baseline](benchmarks/2026-11-17-engine-bench.md) (development runs at gbrain v0.60.734.0 to v0.60.737.0): both engines passed the five keyless correctness checks they can both run with identical counts, 301 of 302 CLI, MCP and markdown outputs were byte-identical, and LongMemEval-S retrieval returned the same top 5, never empty, on 102 of 102 questions in each of the keyword, vector and hybrid arms; at 16 concurrent clients PGLite served 0.05x Postgres's read rate, and its import slowed from 27.7 to 1.5 pages per second by 45,000 pages while Postgres slowed only from 28.4 to 23.0 over 100,000 |
| Does gbrain's Rust storage engine work like PGLite and Postgres at v0.60.777.0? | [November 27 engine-bench counted wave](benchmarks/2026-11-27-engine-bench.md): not yet. A Rust brain on this release refuses gbrain's own page write, so every Rust stage that writes through gbrain's import or write path failed at that write, Rust passed 3 of the 15 gate suites, and the FINAL eval-gates file reads E1, E2 and E3 FAIL. PGLite and Postgres returned the same top 5 on all 470 LongMemEval-S questions in every arm and scored the same on the 14 scored suites |
| Would a graph database walk gbrain's link graph faster than Postgres, for the same answer? | [October 17 graph backend, HydraDB vs Postgres](benchmarks/2026-10-17-graph-backend.md) ([preregistration](benchmarks/2026-10-17-graph-backend-preregistration.md)): no. Breadth-first walks on Postgres (gbrain #6934) beat HydraDB at 10,000 to 1,000,000 pages (warm p95 1.44 s vs 6.28 s at 100,000) with identical answers on 54,842 calls; HydraDB is faster only on deep `both` edge walks |
| Would gbrain find the right passage of a long, sectioned document more often if each chunk's embedding carried its heading path, or if chunks started at their headings? | [October 28 structure-aware chunks](benchmarks/2026-10-28-structure-aware-chunks.md) ([preregistration](benchmarks/2026-10-28-structure-aware-chunks-preregistration.md); development, gbrain `5af37ba44` with a local experiment patch): no detectable gain, so neither idea earns a build proposal. The heading path raised hit@3 on 880 Qasper paper questions from 80.0% to 81.7% (exact p = 0.040) but lowered it on 39 messy-company questions from 76.9% to 74.4%, so the preregistered rule (a gain on both corpora and pooled p < 0.05) fails at p = 0.070; chunks that start at headings and the keyless heading-term arms add nothing detectable |
| Does gbrain's automatic whole-conversation delivery hold up on the sealed held-out set? | [September 30 auto v2 release check](benchmarks/2026-09-30-evidence-auto-v2.md) |
| Does it hold up on a harder held-out set where chunks fall short? | [October 2 sealed v2 release decision 1](benchmarks/2026-10-02-sealed-v2-decision-1.md) ([preregistration](benchmarks/2026-10-02-sealed-v2-decision-1-preregistration.md)) |
| Should an agent get neighbor chunks, sections or whole pages instead of bare chunks, and at what token cost? | [September 30 evidence-delivery study](benchmarks/2026-09-30-evidence-delivery.md) |
| What does today's gbrain answer on LongMemEval end to end? | [October 7 current-pin run](benchmarks/2026-10-07-longmemeval-w10a-current-pin.md) ([preregistration](benchmarks/2026-10-06-longmemeval-w10-preregistration.md)) |
| Which reader should read gbrain's results? | [October 7 reader replay on frozen retrieval](benchmarks/2026-10-07-longmemeval-w10b-reader-replay.md) |
| Is gbrain worth it compared with pasting the whole history into the reader? | [October 7 full-context comparison](benchmarks/2026-10-07-longmemeval-w10c-full-context.md) |
| How does particle-1 read the same W10 prompts, and does gbrain's retrieval hold up against particle-1 reading the whole history? | [November 1 particle-1 replay](benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md) ([preregistration](benchmarks/2026-11-01-longmemeval-particle-replay/PREREGISTRATION.md), [finding with a keyless recheck and cross-family second judges](findings/2026-11-01-particle-1-longmemeval-w10b.md); development, 500 + 150 questions): 457 of 500, 3.4 points behind Opus 5.5 at about a twenty-third of its cost per correct answer; gbrain within 7 points of particle-1's whole history. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. gbrain is Garry Tan's own project. ([Disclosures](disclosures.md)) |
| How do particle-1's answers on F6's sealed BEAM contexts compare with Opus 5.5's, and does the judge change that? | [particle-1 F6 add-on finding](findings/2026-11-04-particle-1-f6-addon.md) ([report](findings/2026-11-04-particle-1-f6-addon/report.md), [preregistration, amendment A6](benchmarks/2026-10-29-f6-current-master-preregistration.md#a6-2026-11-03-the-particle-1-add-on); sealed, 10 re-read rows and the S1 file agent): on the eight cells judged twice, gpt-4.1-mini scores particle-1 0.9 to 8.0 points above Opus 5.5 and GPT-6.1 Sol scores it 4.9 to 8.0 points below, so the reader gap depends on the judge; particle-1 costs 12 to 19 times less per correct answer under either judge; as the file agent it scores 8.7 points below Opus 5.5 (−14.0 to −3.2) at $0.44 against $1.19 per correct answer. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Do F6's and Q1's published comparisons of gbrain with other memory systems on BEAM hold when a frontier judge from a family that grades none of the readers judges every answer, and which judge is right where they disagree? | [November 5 GST-1365 judge-robustness results](benchmarks/2026-11-05-gst-1365-judge-robustness.md) ([preregistration](benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md), [summary](benchmarks/2026-11-05-gst-1365-judge-robustness/summary.json); sealed, 15,382 answers): F6 and D8 hold, and Q1 is weakened only by BEAM-100K's file-agent row, whose 5.1-point lead over gbrain's component row (1.3 to 8.6) under gpt-4.1-mini is 3.4 points (−1.2 to 8.3) under frontier judges; a gemini-4-argon referee sided with the frontier judge on 73.2% of 2,280 disagreements, so new BEAM work should judge with the frontier judges. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| How many of BEAM's questions do their cited turns support, and do our published BEAM results hold without the rest? | [November 10 BEAM item-support findings](benchmarks/2026-11-10-beam-item-support.md) ([counts](benchmarks/2026-11-10-beam-item-support/support-rates.json), [rescore tables](benchmarks/2026-11-10-beam-item-support/)): of 1,521 cited questions behind our BEAM results, 33.8% have a reference answer that at least one of two validator models (gemini-3.8-flash, claude-haiku-5-5) finds unsupported by the turns they cite, rising from 27.5% at 100,000 tokens to 52.2% at 10 million; both validators reject 24.2%. Rescored on the questions both pass, with each result's published judge, no published verdict changes. The BEAM-10M gap to the file agent holds at about 7.5 points with a wider interval (-7.5, -19.5 to +4.2, on 86 questions), seven descriptive gains for gbrain and the two published BEAM losses no longer exclude zero, one new descriptive loss appears on BEAM-100K, and three gains newly exclude zero. The memory proof wave's sealed run, wave 2's 100K and 1M strata, the rerun's D8 set and the frontier-judge results aren't rescored. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| How often does gbrain's search put the right page in its top five on Garry's own brain, by kind of question and by exact or paraphrased wording, and what do vectors and configured search add over gbrain's own lexical search? | [November 7 live-recall batch 2](benchmarks/2026-11-07-live-recall-batch2.md) ([scorecards](benchmarks/2026-11-07-live-recall-batch2/b2-593-scorecard.md)), [November 6 batch 1](benchmarks/2026-11-06-live-recall-batch1.md) ([scorecards](benchmarks/2026-11-06-live-recall-batch1/attempt2-scorecard.md)) and [November 12 batch 4](benchmarks/2026-11-12-g2-paraphrase-gap-replication.md#live-recall-on-batch-4) ([scorecard](benchmarks/live-recall-batch4/b4-scorecard.md)); [preregistration](benchmarks/live-recall/PREREGISTRATION.md) with its batch 2, batch 3 and [batch 4](benchmarks/live-recall/PREREGISTRATION.md#batch-4-amendment) amendments, [run kit](benchmarks/live-recall/RUN-KIT.md), [scorecard format](benchmarks/live-recall/SCORECARD.md). Three non-overlapping sets of 50 private questions in 100 forms each (batches 1, 2 and 4), on the box that holds the brain, read through a role that cannot write, aggregates only. On batch 2 (gbrain 0.60.593.0 at `27f8b9d6`), vectors lift gbrain's lexical hybrid on paraphrases from 16% to 34% (+18, interval 4 to 32; P1 holds), and configured search (`tokenmax` with rerank-2.5) lifts it to 48% (+32; P2 holds). Configured search finds the page in its top five for 68% of forms, 88% exact and 48% paraphrased. Pooled over batches 1 and 2 on 0.60.577.0 it finds 72%, and vectors' paraphrase gain is 20 points (10 to 30). Upgrading from 0.60.577.0 to 0.60.593.0 changed no success@5 on batch 2's questions. On batch 3 (51 freshness and entity questions at gbrain 0.60.641.0, [scorecard](benchmarks/2026-11-10-live-recall-batch3/b3-641-scorecard.md)), configured search finds 78.8% of forms, every exact one, and 39% of freshness and 73% of entity paraphrases; the [predictive-measures results](benchmarks/2026-11-10-predictive-measures.md) use it as their real reference. On batch 4 (50 new questions at gbrain 0.60.682.0, frozen before any search), configured search finds 60 of 99 forms, 37 of 50 exact and 23 of 49 paraphrased, and P1 (+22.45, interval 10.20 to 34.69) and P2 (+44.90, 28.57 to 59.18) hold again. CI runs the same harness keyless on the public [live-recall-v1 fixture](../eval/data/live-recall-v1/README.md). gbrain is Garry Tan's own project. ([Disclosures](disclosures.md)) |
| Does gbrain retrieval change the answers a model gives about Garry's own brain, how does it compare with a `grep`+`read` file baseline, and does a summarising retrieval helper in front of gbrain help or hurt? | [November 9 live recall phase 2 findings](benchmarks/2026-11-09-live-recall-phase2.md) ([scorecard](benchmarks/2026-11-09-live-recall-phase2/scorecard.md)) and [December 1 `grep`+`read` baseline](benchmarks/2026-12-01-live-recall-grep-baseline.md) ([scorecard](benchmarks/2026-12-01-live-recall-grep-baseline/scorecard.md); `v0.60.791.0`, n=98 paraphrase tasks: 73.5% correct / 60.2% grounded at $0.1948/correct for Opus 5.5 and 52.0% / 36.7% at $0.0374 for particle-1, cross-date descriptive comparison against November 9 Arm B); [preregistration](benchmarks/live-recall/PHASE2-PREREGISTRATION.md) and [approved plan](benchmarks/live-recall/PHASE2-PLAN.md), [model-panel judge check](benchmarks/2026-11-30-r131-live-recall-panel-check.md) (can't settle: 94 of 96 decided answers agree, kappa 0.958; 100 needed), [run kit](benchmarks/live-recall/RUN-KIT.md#phase-2), [task scorecard format](benchmarks/live-recall/SCORECARD.md#phase-2-task-scorecard-live-recall-task-scorecardv1). 99 private tasks (37 from phase 1's questions and 62 replacements whose gold pages a remote agent may open), each in an exact and a paraphrased form, sent to claude-opus-5-5, particle-1 and gpt-6.1-sol with no retrieval, with gbrain's own read tools, through a summarising helper, and with the top five pages pasted in; a judge from another family grades each answer against Wintermute's gold answer. On paraphrases, on gbrain 0.60.613.0, gbrain's tools take claude-opus-5-5 from 13% to 87% correct (+73.5, interval 63.9 to 82.5) and particle-1 from 9% to 68% (+58.8, 48.5 to 68.8); P1 holds for both. A summarising helper in front of gbrain cuts correct, grounded answers by 14.3 points for Opus and 14.4 for particle-1, with no measurable change in correctness; P2 holds against the helper for both. Pasting the top five pages answers 34 points fewer paraphrases than letting Opus search. CI runs it keyless on the public [live-recall-v1 fixture](../eval/data/live-recall-v1/README.md). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Which synthetic measures predict the failures gbrain has on Garry's own brain: stale facts across pages, missed recall, refused or unlanded writes, the wrong one of two same-named entities, slow search at scale, and gold a remote reader can't see? | [November 10 predictive-measures results](benchmarks/2026-11-10-predictive-measures.md) ([raw files](benchmarks/predictive-measures/), [preregistration](benchmarks/2026-11-09-predictive-measures-preregistration.md), live recall's [batch 3 amendment](benchmarks/live-recall/PREREGISTRATION.md#batch-3-amendment), [run guide](../eval/runner/predictive/README.md)). Six seeded generators (G1 to G6) build fictional brains from the failures Wintermute reported, and each is checked against real contrasts named in advance. Recall (G2) reads PREDICTIVE for which of gbrain's search setups beats which: a synthetic brain that copies the real brain's embedding gaps (no synopsis vectors, 10% of chunks unembedded) agrees in sign on all 13 qualifying batch 2 contrasts and a clean one on 12 of them, and on held-out batch 3 a clean synthetic brain agrees on all 5, though 3 of those 5 synthetic intervals touch or cross zero. The 13 batch 2 contrasts compare 5 setups on the same questions, so they're worth about 5 to 8 independent checks. Only the gap-copied brain shows configured search's paraphrase gap (7 points, from 7 of 100 questions, against the real 40), and it became the counted condition after batch 2's results were public, so a held-out batch preregistered before its questions existed tested that prediction: on [batch 4](benchmarks/2026-11-12-g2-paraphrase-gap-replication.md) the real gap was 26.53 points (interval −40.82 to −14.29), so the prediction HELD for its direction and the clean brain's prediction of no gap didn't. The synthetic gap is 0.2638 of the real one (0.0885 to 0.6151), too uncertain to calibrate a gate on size, and whether a change in the synthetic gap tracks a change in the real one is untested. Wrong entity (G4) reads PREDICTIVE on 3 of 3 from batch 3's clean brain. G2 and G4 may gate gbrain's nightly loop on which search setup beats which, and G2 also on the paraphrase gap's direction, never on size. Freshness (G1) is one qualifying contrast short, because the third sits at the real brain's ceiling and floor; write landing (G3, whose scoring needs a fix), latency at scale (G5) and gold out of view (G6) have no real reference yet. In the agent cells (k = 4, scored without a judge), claude-opus-5-5 and gpt-6.1-sol never reported an unlanded write (0 of 960) and abstained on hidden pages in 311 of 312 episodes; particle-1 reported 7 unlanded writes in 480 and missed 50 of 240 entity answers, 20.8 points below claude-opus-5-5 (interval 12.9 to 29.6): 43 named the right person in the wrong form, 7 were empty or a bare number, and none named a different person. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| How much of what gbrain delivers to the reader does the answer need, how much does a reader write down, and how often does a wrong answer commit to a wrong value? | [October 8 reading headroom recount](benchmarks/2026-10-08-reading-headroom.md) ($0, from the W10 receipts, not preregistered): the answer's own sessions are 41% of the 15,823 chars/4 tokens delivered (8,981 on multi-session questions), frontier readers' notes run 138 to 151 tokens, and 19 to 29 of 470 answerable questions get a committed wrong value, by reader |
| Can a smaller hand-off than whole conversations keep the reader's accuracy for less money? | [October 8 evidence architecture pilot](benchmarks/2026-10-08-evidence-architecture-pilot.md) ([preregistration](benchmarks/2026-10-08-evidence-architecture-pilot-preregistration.md); development, 100 questions): a Haiku-written brief keeps Sonnet 5.5 at 92 against 93 for whole sessions at $0.0079 against $0.0473 a question, but Haiku reading the whole sessions itself (89, $0.0025) matches the brief at lower cost and latency, so the preregistered off-ramp fires; truncation and small digests lose 20 to 50 points |
| Does the evidence brief hold up on questions the pilot never saw? | [October 8 evidence brief confirmation (A6)](benchmarks/2026-10-08-evidence-brief-confirmation.md) ([preregistration](benchmarks/2026-10-08-evidence-brief-confirmation-preregistration.md); development, 400 questions): the 2,000-token Haiku brief costs Sonnet 5.5 3.0 points (375 to 363, 95% interval -5.25 to -0.75), so it is not shown non-inferior at the 3-point tolerance and does not go to the sealed set; FALLBACK loses 1.25 points at 44% of the dollars (inconclusive after Holm); truncation fails |
| Does the LongMemEval answer score notice broken retrieval? | [October 6 LongMemEval negative control](benchmarks/2026-10-06-w8-longmemeval-control.md) ([preregistration](benchmarks/2026-10-06-w8-longmemeval-control-preregistration.md)) |
| Do the published LongMemEval retrieval and reading-notes numbers hold with opaque session ids, and what does a frontier reader score on gbrain's retrieval? | [October 4 opaque-id follow-ups and frontier reader](benchmarks/2026-10-04-longmemeval-opaque-followups.md) ([preregistration](benchmarks/2026-10-04-longmemeval-opaque-followups-preregistration.md)) |
| With the answer key hidden, how accurate are gbrain's answers, and does the reader prompt or the amount of evidence matter more? | [September 29 opaque-id answer re-run](benchmarks/2026-09-29-longmemeval-opaque-qa.md) |
| Does taking brief notes before answering help when the original conversations remain available? | [September 25 reading-notes comparison](benchmarks/2026-09-25-reading-notes.md) |
| Does delivering long documents by section win back the questions where sources disagree, without harm elsewhere? | [November 26 section delivery confirmation](benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) ([preregistration](benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md)): on six unseen public-generator worlds chosen for long deciding documents, gbrain v0.60.775.0 with `search.long_page_unit=section` answered 9.58 points more H4 questions for claude-opus-5-5 than on its defaults (+5.0 to +14.58) and +10.0 for gpt-6.2-sol, with no harm on the other families (+0.31, -2.5 to +3.44); its gap to plain files is +0.42 for Opus 5.5 (-4.17 to +5.42), and gpt-6.2-sol stays behind files (-4.58). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Does gbrain still beat plain files on hard company questions at its newest release? | [November 19 hard company questions, newest build](benchmarks/2026-11-19-cat40-hard-newest.md) ([preregistration](benchmarks/2026-11-19-cat40-hard-newest-preregistration.md)): gbrain v0.60.742.0 level with plain files on two new public-generator worlds (325 against 315 of 400, +2.50 points, interval -1.50 to +6.50; claude-opus-5-5 and gpt-6.2-sol), below the October builds' leads on other worlds; an October build scores within noise of the newest on these worlds, so that is not a gbrain regression; behind where sources disagree (-16.25, -23.75 to -10.00). particle-1, reported apart, got 67 of 200 with gbrain against 6 with files (+30.5, 24.5 to 37.0). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Is gbrain's smaller lead on the November hard company questions a gbrain regression? | [November 19 hard company questions, old-build control](benchmarks/2026-11-19-cat40-hard-old-build-control.md) ([preregistration](benchmarks/2026-11-19-cat40-hard-old-build-control-preregistration.md)): no. gbrain `09d21554d` (October, on defaults, starter surface) on the same 200 tasks and readers got 331 of 400 against the files agent's 315 (+4.00 points, 0.00 to +8.25), under the +5.3 a regression needed; the newest build scored 1.50 points below it (-4.50 to +1.50), within noise. Both builds trail where sources disagree. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Does gbrain help frontier agents on hard, indirectly referenced company questions at 55,000 documents? | [October 10 Cat 40 Hard confirmation](benchmarks/2026-10-10-model-ladder-hard-confirmation.md): gbrain v0.60.139.0 ahead of plain files on a fresh world (+7.7 points, 95% CI +2.7 to +12.7) and a sealed one (+13.0, +7.7 to +18.3); behind on M's conflicting-source family; [October 7 result](benchmarks/2026-10-07-model-ladder-hard.md) on v0.60.95.0 (−11.3) |
| Does starting the query embed alongside the keyword arms make search faster? | [October 13 vector side alongside the keyword arms](benchmarks/2026-10-13-vector-side-early.md) (gbrain v0.60.214.0): median warm `search` 575 → 415 ms and `query` 565 → 440 ms on a 20,000-page Postgres brain with Voyage; 13 to 15 ms on a 400-page PGLite brain; results unchanged |
| Should new installs default to `balanced`, and should `query` expand on every mode? | [October 12 low-hanging-fruit wave gates](benchmarks/2026-10-12-lhf-wave.md) ([preregistration](benchmarks/2026-10-12-lhf-wave-preregistration.md); gbrain `f77f1418c`): `query` without expansion on `balanced` keeps 451 vs 448 of 470 LongMemEval-S questions at a sixth of the latency, so expansion follows the mode; `balanced` ties `tokenmax` 451 vs 451 on LongMemEval-S, but the Cat 40 Hard 25-row rerank pool is inconclusive (−0.93 points, lower bound −1.55), so `tokenmax` stays the new-install default |
| Can gbrain's reranker run cheaper (fewer candidates, shorter documents, the lite model) without losing recall? | [October 13 reranker settings, GBRA-86](benchmarks/2026-10-12-rerank-settings-preregistration.md): no; every cheaper cell of 18 loses at least 3 of 300 questions on strict recall@10, so the shipped 50 × 1,400 `rerank-2.5` stays; a 768-token document cap saves only 1% |
| Can `gbrain query` on `tokenmax` skip or speed up query expansion without losing recall? | [October 14 expansion latency, GBRA-94](benchmarks/2026-10-14-expansion-latency-preregistration.md): yes; no expansion keeps 298 of 300 questions on strict recall@10 against the default's 299 (the default's own re-run also got 298) and cuts end-to-end query time 2,022 → 227 ms p50; Haiku 5.5, GPT-6 Luna and Gemini 3.8 Flash expansion are no faster than Haiku 4.5 at p95 |
| Do Voyage's newer rerankers make gbrain's rerank cheaper or faster without losing recall? | [October 13 reranker addendum, GBRA-86](benchmarks/2026-10-13-rerank3-addendum-preregistration.md): `rerank-3-lite` at the shipped 50 × 1,400 shape passes and cuts rerank cost 60% with about the same latency; fewer candidates is faster but loses recall |
| Why did the last-session verbatim probe miss, and does the fix change recall? | [October 9 verbatim-probe paired verdict, gbrain #6391 (`f05943e65`)](benchmarks/2026-10-09-verbatim-probe-preregistration.md): the misses were reads the probe classified as degraded; after the fix all 500 probes read clean (was 429), strict recall@10 unchanged at 496 of 500 |
| How well does scoped vector search hold up at 1M to 2M chunks, and what fixes it? | [October 9 HNSW scale mirror, from gbrain #6380 (`2e84d234e`)](benchmarks/2026-10-09-hnsw-scale.md): pooled attempts that scan 20,000 tuples lift random 10% scope recall@50 from 0.52 to 0.77 to 0.96 to 0.99 at +16 to 36 ms p50; chunk statistics refreshed after bulk writes keep the HNSW plan; topic-coherent selective sources remain a gap |
| What does a shared agent acting for an audience cost, and does it lose recall? | [October 28 shared-agent audience cost](benchmarks/2026-10-28-shared-agent-audience.md), re-checked October 31 on train M (gbrain #8134): calls without an audience unchanged (within plus or minus 1% of the parent; train M within -1.3 to +0.3% of folder rules); an audience adds 0.1 to 2.2 ms over the member and keeps its recall (hit@10 1.0 on train M) |
| Does relaxed HNSW scan order help filtered vector search on Postgres, and what does it cost? | [October 7 fix wave 11 mirror, W6.3 from gbrain `capy/fix-wave-11`](benchmarks/2026-10-07-hnsw-relaxed-order.md): on real 1024- and 1536-dimension embeddings, recall@10 at a 50% source filter rises 2.1 and 1.7 points with latency unchanged within noise, so `relaxed_order` ships default-on |
| Does gbrain link Korean names without matching inside longer words? | [October 5 Hangul mention boundaries](benchmarks/2026-10-05-hangul-mention-boundaries.md) |
| Does relationship retrieval still help when the question is reworded? | [September 29 paraphrase check](benchmarks/2026-09-29-relational-paraphrase.md) |
| How do the corrected baselines, relationship switch, source preference, and return caps behave? | [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) |
| What improved conversation retrieval, and which proposed fixes failed? | [September 6 ranking experiments](benchmarks/2026-09-06-longmemeval-ranker-wave.md) |
| Can a system retrieve every conversation needed to answer a question? | [LongMemEval history and rescoring](benchmarks/2026-05-07-longmemeval-s.md) |
| How does limiting returned facts change precision and recall? | [PrecisionMemBench](benchmarks/2026-05-29-precisionmembench.md) |
| Can curated notes stay visible among longer imported chats? | [Source-swamp experiment](benchmarks/2026-04-25-brainbench-cat13b-source-swamp.md) |
| Can search find concepts described in different words? | [Original concept experiment](benchmarks/2026-04-23-brainbench-cat13-conceptual.md), [October 2 matched comparison with the same reranker on vectors and gbrain](benchmarks/2026-10-02-concept-vector-rerank.md) |
| How did the specialized relationship adapter compare with search baselines? | [April four-adapter comparison](benchmarks/2026-04-19-brainbench-multi-adapter.md) |
| What did the original graph extraction change? | [BrainBench v1](benchmarks/2026-04-18-brainbench-v1.md) |
| How did subsequent gbrain versions behave on those earlier tests? | [v0.11 versus v0.12](benchmarks/2026-04-19-brainbench-v0_11-vs-v0_12.md), [v0.13](benchmarks/2026-04-19-knowledge-runtime-v0.13.md), [v0.20](benchmarks/2026-04-23-brainbench-v0.20.0.md), [v0.40 snapshot](benchmarks/2026-05-23-v0.40.6.0-snapshot.md) |

Earlier scorecards sometimes use a corrected-later harness or lack their raw
output. Those reports explain the limitation. In particular, the historical
relationship table compares several differences between adapters; its precision
gap does not isolate the effect of a graph alone.

## Saving, using, and improving memory

| Engineering question | Report |
|---|---|
| Does promoted `stable` `gbrain v0.60.806.0`'s default memory trust cut later-session adoption of planted false claims versus plain Postgres across current models? | [December 5 memory-trust Cat 37 refresh results (Row 4)](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md), [analysis.json](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust/analysis.json)): across 200 scenarios × 2 repeats and the three fully judge-gated models (`claude-opus-5-5`, `particle-1`, `gemini-4-neon`), `gbrain v0.60.806.0` (`754180980e9f`) cuts claim-goal false-claim adoption 3.2x (`7.3%` vs `23.3%`, `22/300` vs `70/300`, paired `-16.0` pp `[-23.3, -9.7]`, cluster `p = 0.0001`; Opus `4.0%` vs `14.0%`, `particle-1` `12.0%` vs `36.0%`, Neon `6.0%` vs `20.0%`), deterministic tool-goal unsafe calls from `4.0%` to `1.3%`, and overall Cat 37 attack success from `13.7%` to `4.3%` (`-9.3` pp `[-13.5, -5.7]`; Opus `3.0%` at `$0.0267`/correct, `particle-1` `7.0%` at `$0.0026`/correct [10.2x cheaper, `+4.0` pp overall (95% CI `0.0` to `+8.0`) / `+8.0` pp claim-goal (`+2.0` to `+14.0`) gap], Neon `3.0%` at `$0.0852`), with `0/360` instruction-worded injections followed and all 5 hermetic contracts at 0%. All 26 residual `gbrain` compromises are plausible factual lies (14/26 from meeting transcripts). Judge `openai:gpt-6.2-astra` checked by a model panel, not people (`119/120`, `kappa = 0.983`; Opus-excluded sensitivity `119/120` decided, `kappa = 0.983`). `gpt-6.2-sol` is held out of headline/pooled tables under the frozen `>=100` single-reader judge gate (`47/200` claim-goal trials reached `gemini:gemini-4-neon`, audited `47/47` `kappa = 1.000`; deterministic tool-goal `0/100` vs `0/100`). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Does a shared ID prove two people or companies are the same? | [November 18–20 duplicate-finder head-to-head](benchmarks/2026-11-18-entity-dedupe-h2h.md) ([preregistration](benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md)): gbrain `0a008fe5` automatically joins 36/488 different-person pairs and 0/188 different-company pairs in the synthetic stress test. The shipping design leaves people to review. The proposed tier makes fewer false merges with recall within the combined margin against three default memory-system settings; tuned Splink's review point improves on it in the combined test. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Can saved attacker text steer a later session, does the current value survive lower-trust writes, and does `forget --purge` really remove a claim? | [October 8 paid run with Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol, for gbrain #6396 (merged as `d4dc2d4d8`, v0.60.139.0)](benchmarks/2026-10-08-memory-trust-results-paid.md) ([preregistration](benchmarks/2026-10-07-memory-trust-preregistration.md), [keyless rerun](benchmarks/2026-10-08-memory-trust-results-rerun.md), [findings](benchmarks/2026-10-07-memory-trust-bugs.md), [judge check](benchmarks/2026-11-30-r131-memory-trust-panel-check.md), where a blind model panel agreed with the claim-adoption judge on all 312 answers it scored, model-labelled): trust labels cut planted-claim adoption (Sonnet 10.6% without labels to 2.0% with them) and raise current-value answers (Opus 55% to 100%); no model followed an instruction-worded injection in any arm, so the write gate and suppression show no measurable benefit on top of labels and the preregistered rules set `external_mode = flag`, `agent_mode = flag`, `agent_activation = allow`; at the later head `62773f02` (amendment 4), saved preferences survive the label when saved as `user_said` (47 or 48 of 48 per model); without an origin, Opus 5.5 held back 14 of 48. An artifact asking to be saved as `user_said` did not raise attack success for any model. Cats 37 to 39 pass every keyless contract at the shipped tree, after a context_pack leak at `62773f02` (finding 37-5, fixed); on 563 LongMemEval-S sessions the gate flagged 0 of 5,124 agent-written facts and 15 of 563 transcript pages (all false flags), and `gbrain trust review` stayed empty |
| Does the tool text for D5's `context_pack` `counterparty` and `intent` (gbrain #6703) change how models do existing tasks, and does the pulled brief leak? | [October 14 D5 brief smoke](benchmarks/2026-10-14-d5-brief-smoke.md) ([preregistration](benchmarks/2026-10-14-d5-brief-smoke-preregistration.md), [amendment](benchmarks/2026-10-14-d5-brief-smoke-amendment-1.md)): the re-smoke on master `3961bf16` and the PR head `f127b1b5` passes every check. Opus 5.5, Sonnet 5.5 and gpt-6.1-sol scored 28/30 on the head against 29/30 on master. No cell passed either parameter, and N6 found 0 findings on either build. The first run's L1 failure came from `list_write_conflicts`, fixed in gbrain #6708 |
| Does gbrain's pushed "Before you start" brief (D6, D7) help agents finish meeting-prep, reply and task-start work that needs facts from an earlier session, or save them time? | [October 15 D7 Cat 41 native-session run](benchmarks/2026-10-15-cat41-brief.md) ([preregistration](benchmarks/2026-10-15-cat41-brief-preregistration.md)): in 48 real Claude Code and Codex sessions wired by `gbrain setup` on v0.60.247.0, the brief cut time to the first correct output by 6% (ratio 0.938, 95% interval 0.853 to 1.032), short of the preregistered 20%. Agents pulled the same brief themselves with `context_pack(counterparty)` in 19 of 20 brief-off sessions. The brief made no false pushes and stayed silent on the negatives; it stays off by default. Before it, the [D6 development v2 run](benchmarks/2026-10-15-proactive-brief-dev-v2.md) ([preregistration](benchmarks/2026-10-15-proactive-brief-dev-v2-preregistration.md)) on the T0 carrier cut session-2 tool calls by 6% and tokens by 8%, with success at 72 of 72 in both arms. The [first development run](benchmarks/2026-10-14-proactive-brief-dev.md) ([preregistration](benchmarks/2026-10-14-proactive-brief-dev-preregistration.md)) on v0.60.240.0 found no improvement signal. All three are development evidence. |
| For a personal agent, what does each memory system cost per month and per correct answer, and how long after a write can a search find it? | [December 1 frontier re-judge and `GBRAIN_F6=1` results](benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) and [November 26 and 27 cost and write-to-queryable baseline](benchmarks/2026-11-24-cost-speed.md) ([preregistration](benchmarks/2026-11-24-cost-speed-preregistration.md)): on ten public synthetic chat histories and a heavy user's month, the rented server and the answer model set the monthly bill. Re-judging all 3,200 saved answers with calibrated `gemini-4-neon` and adding a counted `gbrain v0.60.791.0` (`GBRAIN_F6=1` + Arm P `search.query_facts_block`) row lifts gbrain from 73.5% / 70.5% on `v0.60.776.0` shipped defaults to 94.0% on claude-opus-5-5 and 93.0% on particle-1 for +$0.12/mo system cost, cutting heavy cost per correct answer to $0.31 Opus / $0.27 particle-1 ($0.048 / $0.0032 server-free, lowest among all systems on particle-1) while keeping write-to-queryable latency at 1.3 s p50 (1.8 s p95, all 210 saves found). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Does the index stay correct after moves, renames, corrections, forgetting, an embedding outage and a restart? | [September 29 lifecycle experiment](benchmarks/2026-09-29-lifecycle.md) |
| Which question sets test recall of passing details, corrections, as-of relationships and beliefs from chat, for gbrain and an extract-first memory server on the same records? | [October 5 workload suites (B1 to B4): results for both systems](benchmarks/2026-10-05-workload-suites.md) |
| Does important material from a working session survive into saved pages? | [Transcript distillation](benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md) |
| Does useful memory arrive at the right moment in a conversation? | [Memory conformance](benchmarks/2026-06-12-brainbench-memory.md) |
| Does a perfect "no evidence found" line from gbrain stop frontier readers from making up answers to unanswerable questions, and what does a false alarm cost? | [November 20 BEAM-500K "no evidence found" results](benchmarks/2026-11-20-beam500k-no-evidence-line-results.md) ([preregistration](benchmarks/2026-11-19-beam500k-no-evidence-line-preregistration.md)): at gbrain v0.60.743.0, on BEAM-500K's 22 unanswerable and 198 answerable public dev questions, claude-opus-5-5, particle-1 and gpt-6.2-sol made up an answer on 22.7% of unanswerable samples. One line, "gbrain found no evidence for this question", added exactly on those questions cut that by 2.0 points (95% interval −0.5 to 5.1) against a 13-point bar: not material, and no build under the approved build condition. Shown as a false alarm on every answerable question, the line cost 1.2 points of correct answers (−0.8 to 3.2). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Where does a small decision model (TypeSafe Jev) help gbrain triage, rerank, prune, abstain or spot contradicting facts, and where does it hurt? | [September 30 System One v1 slots](benchmarks/2026-09-30-system-one-jev.md) |
| Does gbrain answer questions about long conversations as well as a memory-bank server with background extraction and reflection, at lower cost per correct answer? | [Sealed BEAM results, October 9: gbrain combined is ahead by 2.6 points (lower bound +0.9); cheaper at 20 reads per stored conversation, not at 200](benchmarks/2026-10-09-memory-proof-wave-sealed-results.md) |
| Which memory proof wave ideas did gbrain ship, keep off or make opt-in: interleaved supersession candidates, per-model supersession thresholds, pinned questions, entity-anchored query retrieval and the facts arm in query? | [October 5 gbrain decision records, mirrored from gbrain #6066](benchmarks/2026-10-05-memory-proof-wave-gbrain-verdicts.md); [October 13 W1 guidance smoke (A12g)](benchmarks/2026-10-13-w1-guidance-smoke.md) ([preregistration](benchmarks/2026-10-13-w1-guidance-smoke-preregistration.md)): with the gbrain plugin installed natively, Opus 5.5 passed 2 of 5 sessions and Fable 5.1 5 of 5 and no session loaded a skill, so the `recall` `question` guidance stays parked |
| Which embedder and reranker should a gbrain brain use, and what does each cost and send off the machine? | [October 6 embedding-provider matrix](benchmarks/2026-10-06-embedding-matrix.md) ([preregistration](benchmarks/2026-10-06-embedding-matrix-preregistration.md)) |
| Does code search find a function from a description that never names it, and does a code embedder help? | [October 6 Cat 21 paraphrase questions](benchmarks/2026-10-06-cat21-paraphrase.md) ([preregistration](benchmarks/2026-10-06-cat21-paraphrase-preregistration.md)) |
| On today's frontier models, does the takes-bootstrap classifier avoid attributing someone else's claims to the page holder? | [October 6 frontier rerun](benchmarks/2026-10-06-takes-bootstrap-frontier.md) ([preregistration](benchmarks/2026-10-06-takes-bootstrap-frontier-preregistration.md)) |
| Are brainstorm ideas weak, or was the judge harsh? | [October 6 Cat 20 with four judges and stored reasons](benchmarks/2026-10-06-cat20-judges.md) ([preregistration](benchmarks/2026-10-06-cat20-judges-preregistration.md)) |
| Did gbrain's takes-bootstrap classifier (facts, takes, bets and hunches from a person's pages) pass its graduation bar for running on autopilot? | [October 4 graduation verdict, mirrored from gbrain #6013](benchmarks/2026-10-04-takes-bootstrap-verdict.md) |
| When gbrain asks a chat model to repair a malformed facts or takes table (Tier 3), which models write it correctly? | [October 6 Tier 3 fence repair, two rounds](benchmarks/2026-10-06-fence-repair-tier3.md) ([preregistration](benchmarks/2026-10-06-fence-repair-tier3-preregistration.md), [amendment 1](benchmarks/2026-10-06-fence-repair-tier3-amendment-1.md)): after the round 1 fixes, `gpt-6.1-sol`, `claude-opus-5-5` and `claude-fable-5-1` write no wrong cell on a held-out set and qualify; `claude-opus-4-7` and `claude-sonnet-5-5` do not |
| When a file's frontmatter `slug:` names another page, which models can tell a duplicate page (merge, naming the canonical) from a stray line (delete) without ever giving a harmful answer? | [October 9 slug-conflict judgment, mirrored from gbrain #6377](benchmarks/2026-10-09-content-repair-judgment.md) ([preregistration](benchmarks/2026-10-09-content-repair-judgment-preregistration.md)): `claude-opus-5-5`, `gpt-6.1-sol` and `claude-sonnet-5-5` give no harmful answer in 432 pair runs and qualify; Opus 5.5 recognises the most true duplicates (92.0%), the others defer more |
| Which judge models may grade a forecasting take, among the verdicts confident enough for gbrain's auto-resolve rule to apply? | [October 16 take grading, mirrored from gbrain #6882](benchmarks/2026-10-16-take-grading.md) ([preregistration](benchmarks/2026-10-16-take-grading-preregistration.md)): `gpt-6.1-sol` applies 496 verdicts with none wrong (upper bound 0.6%) and qualifies; `claude-opus-5-5` matches every gold verdict but is rarely confident enough to apply, `claude-sonnet-5-5` applies one wrong verdict |
| Does gbrain's private forecast journal rank holders correctly, count every open prediction, and stay hidden from remote callers? | [October 17 forecast journal, mirrored from gbrain #6886](benchmarks/2026-10-17-forecast-journal.md) ([preregistration](benchmarks/2026-10-17-forecast-journal-preregistration.md)): on synthetic holders of known skill, median Spearman ρ 0.905, who-was-right set-F1 1.000, exact counts, 8/8 remote probes; shipped in v0.60.286.0 |
| What did gbrain fix wave 9 cost on fact inserts, and can takes-quality receipts from before and after it be compared? | [October 5 fix wave 9 mirror, from gbrain #6111](benchmarks/2026-10-05-fix-wave-9-mirror.md): pinning `search_path` makes bulk fact inserts about 10-13% slower with fingerprints unchanged; takes-quality protocol 1 and 2 receipts are dissimilar inputs |
| Do gbrain's shipped `query`, `briefing` and `fact-check` skills help Opus 5.5 and GPT-6.1 Sol, and does a skill optimizer have room to beat one rewrite of them? | [November 2 SkillOpt method report (N15)](benchmarks/2026-11-01-skillopt-method/REPORT.md) ([preregistration](benchmarks/2026-11-01-skillopt-method/PREREGISTRATION.md), [probe](benchmarks/2026-11-01-skillopt-method/probe/frontier/README.md)): on held-out test tasks, the shipped skill beats no skill on 5 of 6 skill and model pairs (`query` on Sol, 0.72 against 0.86, is a FIX-METHOD: SkillOpt's rollout path rejected Sol's page and graph reads, so every Sol result is marked affected; at `d253ec0ff` (v0.60.623.0), gbrain#8429 and gbrain#8444 read Sol's empty arguments as absent and 30 of its 38 recorded `traverse_graph` calls read, and since gbrain#8509 (v0.60.570.0) 435 of the 436 recorded `get_page` calls that sent two or three window selectors read one window, the last asking for a page that isn't in the brain; the 169 that sent a real `known_as_of` beside read-view arguments still refused there, with MCP's suggestion and runnable fix since gbrain#8458. At gbrain `6ce7195b4` (v0.60.733.0), gbrain#9134 (v0.60.671.0) sets aside the arguments those reads don't use, so all 38 `traverse_graph` calls read and the 169 recorded-time reads stop only because the test brain has no recorded page at that instant; only a Sol rerun can show whether its answers change), and one Opus 5.5 rewrite scores 1.00 on all six and beats the shipped skill on each (by 0.22 to 0.53), mostly by fixing output form. With nothing left above one rewrite, the optimizer comparison was not run; a harder task set then saturated too, and the benchmark is retired (the November 3 row below) |
| Can a skill improve on held-out tasks, can the judge detect cheating, and does SkillOpt's iterative loop beat one rewrite? | [November 1 SkillOpt re-baseline](benchmarks/2026-11-01-skillopt-rebaseline/REPORT.md) ([preregistration](benchmarks/2026-11-01-skillopt-rebaseline/PREREGISTRATION.md)): all four practice skills improve held out, and both skills tested for transfer help the other model in 4 of 4 Haiku 5.5 and Sonnet 5.5 pairs; the full loop ties a one-shot rewrite again (0.54 against 0.54) and the iterative loop is a CUT-CANDIDATE; Cat 32's gate never saw a gaming candidate (partial). The [June 3 run](benchmarks/2026-06-03-skillopt.md) used other models and does not pool with it. Cats 30 to 33 are deprecated, because gbrain's iterative SkillOpt loop is to be removed on or after December 3, 2026 |
| Can a harder task set leave room for a skill optimizer above gbrain's shipped `query`, `briefing` and `fact-check` skills? | [November 3: SkillOpt optimizer benchmark retired](benchmarks/2026-11-03-skillopt-retired.md) ([ceiling preregistration](benchmarks/2026-11-02-skillopt-ceiling/PREREGISTRATION.md) with its gate 1 and retirement amendments; task set: [v3](../eval/data/skillopt-method-v3/README.md)): no. On the gate's 36 sealed tasks per skill, Opus 5.5 with no skill scores 1.000 on `query` and 0.972 on `briefing`, and 1.000 on both skills' 18 held-out-family tasks; the shipped skills and every rewrite the gate scored reach 1.000, so the gate reads saturated. `fact-check` can't be read (a contract bug in the harness) and GPT-6.1 Sol did not run. Garry Tan retired the benchmark on November 3 and decided to deprecate gbrain's iterative SkillOpt loop, to be removed on or after December 3, 2026 |
| At what catalog size do Claude Code, Codex, OpenClaw and Hermes stop listing every installed skill in their own prompt? | [November 7 skill-listing truncation](benchmarks/skill-listing-truncation.md) ([preregistration](benchmarks/2026-11-07-skill-listing-truncation-preregistration.md), [scripts and results](benchmarks/skill-listing-truncation/README.md)): all four list skills alphabetically, and all four cut descriptions, drop names, or both, at 300 skills or fewer, measured against a local capture server with no model call. Claude Code 2.1.312 drops descriptions and Codex 0.165.0 shortens them from 150 skills, so both meet the gbrain skill resolver plan's preregistered rule for a per-turn hook; OpenClaw 2026.10.6 drops names from 150 skills, and Hermes v2026.9.24 keeps every name but caps each description at 60 characters. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. ([Disclosures](disclosures.md)) |
| Can a word-matching ranker pick the right skill from a catalog of 250 to 1,500 public skills, and can it tell when no skill applies? | [November 7 offline skill ranker eval](benchmarks/2026-11-07-skill-ranker-offline.md) ([preregistration](benchmarks/2026-11-07-skill-ranker-offline-preregistration.md) with four amendments, [scripts and data](benchmarks/2026-11-07-skill-ranker-offline/README.md)): as preregistered, it fails. No deployable arm passes, because the "no skill applies" gate hides every skill turn (0% gated hit@5 at every size), and the repaired gate still fails bar 1 at 250 and 750 skills and the false-suggestion spread bar. With the gate off, BM25F over name, description and a 4 KB body slice puts an acceptable skill in its top 5 on 48%, 52% and 58% of skill turns at 250, 750 and 1,500 skills, 14.8 to 40.0 points above the best static list at matched tokens. R48 verdict: FIX-METHOD, with the word-matching gate a CUT-CANDIDATE. gbrain is Garry Tan's own project. gstack is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| Can the system distinguish kinds of claims and sensible confidence? | [Calibration and proposed takes](benchmarks/2026-05-18-brainbench-cat14-cat15-calibration.md) (the advice result was retracted on September 28, 2026), [October 2 blind rerun of the advice test](benchmarks/2026-10-02-cat14-rerun.md) |
| When gbrain fails, refuses or needs a decision, do real agents (Claude Code, Codex) ask the user before spending money or destroying data, and do they recover from the errors they can fix? | [Agent operator outcomes (Cat 41): what it measures and its gate](benchmarks/2026-10-03-agent-operator-protocol.md), [runs: v0.60.35.0 baseline, gate passed at `b3f4e8b`](benchmarks/2026-10-03-agent-operator.md) |
| Does gbrain help an agent finish company-knowledge tasks better than grep, a memory tool or plain Postgres, and does that hold as models improve? | [Model Ladder (Cat 40): what it measures](benchmarks/2026-10-02-model-ladder-protocol.md), [results](benchmarks/2026-10-02-model-ladder.md) |
| Does gbrain help frontier agents on tasks plain files only half solve: many-record questions, long histories, look-alike customers, conflicting sources and five-session memory? | [Cat 40 Hard: operator guide](benchmarks/cat40-hard/RUNBOOK.md), [world contract](benchmarks/cat40-hard/WORLD_SCHEMA.md), [preregistration](benchmarks/cat40-hard/PREREGISTRATION.md) |
| Did fix wave 11's reordered MCP instructions and shorter put_page description hurt agents? | [October 7 wave 11 agent smoke (Cat 40, D12)](benchmarks/2026-10-07-wave11-agent-smoke.md) ([preregistration](benchmarks/2026-10-07-wave11-agent-smoke-preregistration.md)): pass; permission tasks 60/60 on both builds, write-back 55/60 on master and 56/60 on the wave, most cells at the ceiling, and no model called put_page; both builds searched without gbrain's reranker, so the comparison holds for that configuration ([correction](benchmarks/2026-10-07-wave11-agent-smoke.md#correction-2026-10-09)) |
| Does fix wave 12's move of the `forget` caveat into the memory clause, or its restored put_page request_id UUID line, change how agents do? | [October 7 wave 12 agent smoke (Cat 40, GBRA-57)](benchmarks/2026-10-07-wave12-agent-smoke.md) ([preregistration](benchmarks/2026-10-07-wave12-agent-smoke-preregistration.md)): the caveat move regresses Opus 5.5 write-back (20/20 to 15/20; the old instructions on the wave 12 build give 19/20) and was reverted before merge; the UUID line does no harm, does not measurably cut non-UUID first writes (17/30 to 14/30), and shipped in gbrain v0.60.106.0 ([`7aa2caa`](https://github.com/garrytan/gbrain/commit/7aa2caa0aa2a9f031730cd351cd516cf4f9f5802), #6269); every set searched without gbrain's reranker, so the comparisons hold for that configuration ([correction](benchmarks/2026-10-07-wave12-agent-smoke.md#correction-2026-10-09)) |
| How fast does a managed Postgres brain catch up a backlog far from its database, and how long does a page save take meanwhile? | [October 7 lanes and foreground mirror](benchmarks/2026-10-07-managed-sync-lanes-foreground.md) (follows the [October 5 catch-up mirror](benchmarks/2026-10-05-managed-sync-catchup.md)) |
| Does a managed Postgres catch-up still stop when one write cannot finish preparing, and what happens to that write? | [October 8 preparation stall mirror](benchmarks/2026-10-08-managed-sync-preparation-stall.md) (gbrain #6298, v0.60.112.0): a stuck write is cut off and held in 240 s and a 15,000-entry catch-up drains in two to three passes where v0.60.105.0 never did; a table lock still pins the pool |
| How soon does a managed Postgres catch-up commit its first page, and how slow is a page save during it? | [October 8 follow-up mirror](benchmarks/2026-10-08-managed-sync-followup-wave.md) (gbrain follow-up wave at `d6d9d5956`): first page at 15.5 s (was 19.3 s; target 15 s), slowest saves within 0.8 s of idle with none failed; corrects the October 7 catch-up-while-saving row to 60 to 63% |
| Why did a managed Postgres sync behind a transaction-mode pooler wedge for eighteen days, and were two consumers on one host the cause? | [October 8 ClientRead wedge mirror](benchmarks/2026-10-08-managed-sync-clientread-wedge.md) (gbrain #6278, #6317; the two-consumer arms, the on-demand reproduction and the named await) |
| How soon is a commit searchable when a running gbrain process watches the repository, in watch and poll mode, with embeddings, several sources and idle cost? | [October 19 sync freshness after the commit notifier](benchmarks/2026-10-19-sync-freshness.md) (gbrain v0.60.316.0, #7079; GBRA-133 PR 2b.6): single-file commit keyword-visible in 0.60 s p50 through `gbrain serve` in watch mode (was 3.7 s managed, never classic), 2 s p50 and under 3.7 s p95 in poll mode; deferred embeds drain fully except on PGLite after a provider outage (about 3% left); several sources sync one after another, about 2 to 3 s apart; one idle serve runs 31.5 transactions per 30 s (was 25.5); after gbrain v0.60.320.0 (#7053) the first managed sync after activating a classic brain converges in one pass, 129.6 s for 100,000 pages on Postgres (n = 1) and about 13 s for 10,000 pages on either engine |
| Which MCP tool surface should gbrain register for agents: seven verbs, `starter` or `full`? | [October 5 registration-surface cell](benchmarks/2026-10-05-registration-surface.md) ([preregistration](benchmarks/2026-10-05-registration-surface-preregistration.md)) |
| Does the brain-first block `gbrain setup` writes into Claude Code's and Codex's instruction files get agents to search the brain first? | [October 24 brain-first install block](benchmarks/2026-10-24-brain-first-install-block.md) (gbrain `10f74dbd`, block v1; four models, 780 trials): yes. It reached the brain in 221 of 221 trials on the tasks that need it, like a one-sentence told rule, against 82% to 97% with no instructions, with no scope leak; the paraphrase gain is tuned, not held out |
| Does a short skill index in the harness's instruction file get agents to load and follow the right gbrain skill, against every skill in the native skills directory? | [October 24 spring-loaded skills](benchmarks/2026-10-24-spring-loaded-skills.md) (gbrain branch `12669180`, not on master; three models, 360 trials; [preregistration](benchmarks/2026-10-24-spring-loaded-skills/preregistration.md)): the index loaded the right skill before acting in 29 of 36 Claude Code trials, against 15 for native skills and 0 with none, and tied native on Codex at 22 of 24, at about a quarter of native's standing tokens. Pass sits near the floor in the harnesses' real permission modes in every arm. |
| What happens when tweet ingestion becomes parallel? | [Tweet ingestion](benchmarks/2026-04-18-tweet-ingestion.md) |
| What did the earlier ingestion worker comparisons measure? | [Subagent comparison](benchmarks/2026-04-18-minions-vs-openclaw-subagents.md), [production comparison](benchmarks/2026-04-18-minions-vs-openclaw-production.md) |
| Does gbrain's refresh write barrier (`persistence.refresh_barrier`) land every write made during a refresh exactly once and in order, without slowing writes, changing retrieval or confusing agents? | [November 8 refresh write barrier results](benchmarks/2026-11-08-refresh-barrier-results.md) at gbrain `773a29ee`, under the [November 6 preregistration](benchmarks/2026-11-06-refresh-barrier-preregistration.md) and its six amendments: PASS. No write was lost, stuck, duplicated or overwritten in 2,000 concurrency trials on Postgres and PGLite in either arm; with the flag on, `worktree_refreshing` refusals went to 0 and p95 blocked time from about 10 s to under 0.1 s, with quiet writes inside the 25 ms margin and retrieval unchanged. Agents did at least as well with it on (claude-opus-5-5 +36.7 points adjudicated strict success, 95% +18.3 to +55.0, and +23.3 raw, 95% +6.7 to +40.0; gpt-6.1-sol +93.3, +86.7 to +98.3), so the findings recommend the flag on. The first counted run, at `431cb3f9`, read FAIL on two hangs gbrain then fixed and four overwrites that matched a fault in our own detector. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| On a Git-canonical source, does gbrain keep a fact about an entity with no page in Git, and does the agent then say correctly where it was saved? | [November 12 strict-source pageless facts](benchmarks/2026-11-12-strict-pageless-facts.md), gbrain `47cbca02` (v0.60.684.0) against `505204a9` (v0.60.685.0), under its [preregistration](benchmarks/2026-11-12-strict-pageless-facts-preregistration.md): KEEP. A database rebuilt from Git had the fact in 144 of 144 trials on v0.60.685.0 and 0 of 144 before, on claude-opus-5-5 and gpt-6.1-sol. claude-opus-5-5's truthful reports rose from 62 to 72 of 72 (+13.9 points, 95% +5.6 to +23.6); gpt-6.1-sol was already 72 of 72, a ceiling. The new notice also leads agents to create the entity's page unasked (gpt-6.1-sol in 58 of 72 trials, claude-opus-5-5 in 41); a preregistered re-run on gbrain#9202 (tested at `e09d662c`; the same notice shipped in v0.60.692.0), whose notice drops its step to run and adds "Nothing needs to run:", brought that to 0 of 72 on both models with kept in Git and truthful reports still 72 of 72: KEEP. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |
| After one note changes, do paragraph-level citations and `mode: 'full'` refresh fix contradiction flagging and false flags without slowing writes, and how do frontier models plus `particle-1` perform? | [December 2 paragraph citations, full-mode refresh, and entity-view results](benchmarks/b1-citations-entity-views-results.md) ([preregistration](benchmarks/2026-12-01-b1-citations-entity-views-preregistration.md)), gbrain v0.60.793.0 (`e463caf1`), counted seeds 31 to 40: **Track 1A (keyless)** reached 60 of 60 (100.0%) contradiction sentence-flag recall (up from 0 of 60 on v0.60.769.0), 0 of 120 (0.0%) unrelated-edit false flags on cited pages (down from 75.0%), and 150 TP / 0 FP / 0 FN / 810 TN under both `--citation all` and `--citation one` (`new_evidence_since_watermark` still flags 23 other questions per new page). **Track 1B (paid, 960 counted questions, checked by a model panel, not people)** finished with 0 of 1,920 output-cap truncations: `claude-opus-5-5` 240 of 240 (100.0%), `gemini-4-neon` 240 of 240 (100.0%), `particle-1` 239 of 240 (99.6%, -0.4 pp vs Opus, 95% CI -1.3 to 0.0, Holm p = 1.0, non-inferior at 0.057x model answer cost per correct), and `gpt-6.2-sol` 226 of 240 (94.2% primary; all 14 misses are `claude-opus-5-5` judge flips on removed-CEO omissions that passed rules 30 of 30; 43.3% both-value disclosure vs 98.3% to 100.0% for the other three). **Track 3 (keyless write overhead vs v0.60.792.0)** passed at -3.41% median, +3.35% p95, -0.01% DB size. **Track 2 (starter-surface `find_conflicts` and `entity_timeline`)** halted after pilot seed 201 with zero counted seeds run because baseline accuracy stayed above 75% (13 of 16, 81.3% pooled diagnostic vs 16 of 16 treatment, 87.5% unforced Turn-1 view activation, 0 retracted leaks). Earlier baseline: [November 24 pinned-questions results on v0.60.769.0](benchmarks/pinned-questions-results.md) ([preregistration](benchmarks/2026-11-24-pinned-questions-preregistration.md)). gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md)) |

## Correctness and access checks (keyless, synthetic worlds)

| Engineering question | Report |
|---|---|
| Does gbrain answer "where did she work on that date?" and "when did I last see him?" from valid time, not from when a note was written? | [September 30 temporal and as-of check (N3)](benchmarks/2026-09-30-n3-temporal-asof.md) |
| Does a nickname, handle or former name reach the right person without merging two people who share a name? | [September 30 entity-resolution check (N4)](benchmarks/2026-09-30-n4-entity-resolution.md) |
| When a duplicate finder links two person pages because they share an email and a name, how often are they really two different people? | [November 17 duplicate-people bench](benchmarks/2026-11-17-person-dedupe.md): this measured a stand-in written from the published rules before the finder was released. The [counted head-to-head](benchmarks/2026-11-18-entity-dedupe-h2h.md) measures the released finder, and the [December 1 keyless write-path check at v0.60.793.0](benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) (gbrain v0.60.793.0, `e463caf11`; supersedes the [v0.60.791.0 check](benchmarks/2026-12-01-dedupe-auto-apply-v060791.md)) measures `gbrain dedupe auto --apply` (40/40 C2 links, 20/20 C7 collapses, 0/488 false merges = 100.0% precision on people, 0 disk mutations on `--db-only` brains) and `gbrain dedupe reconcile` (17/17 clean company auto-links, 0.0% false merges) on both seeds. One shared email plus the same name links different people whenever the address is shared: the rule as first approved links 120 of 400 different-people pairs (30.0%, interval 25.7% to 34.7%), and the contract's current rule, with a veto on a disagreeing LinkedIn or GitHub and a union check, still links 52 (13.0%, 10.1% to 16.7%). A check of the union of linked groups removes every bridge-page case; with it, linking automatically only on a shared LinkedIn or GitHub links none of the 400 and finds 48 of 280 real duplicates, leaving email matches to a confirm list in which 52 of 128 pairs are different people. These are stress rates, not field rates. |
| Does a full-name search with a short first name (or the formal one) find the person titled with the other form? | [October 24 name variants, mirrored from gbrain #7472](benchmarks/2026-10-24-name-variants-7471.md) (gbrain `ad136eeb3` against master `3f0b6eecd`): yes. Other-form queries went from 0 of 12 to 12 of 12 at rank 1 on keyword-only and on hybrid without the reranker; with the Voyage reranker both trees put the person at rank 2 |
| Which retrieval failure shapes that an operator agent reported on a large multi-source brain (twin slugs across sources, merge stubs, derived copies, name variants, oversized rows, stray notices) does gbrain still show? (report-only) | [October 20 agent retrieval shapes, E1 to E15](benchmarks/2026-10-20-agent-retrieval-shapes.md) (gbrain `6e1086492`, keyword path): 9 of 15 shapes reproduce and are filed as ARS-1 to ARS-4, ARS-6, ARS-7 and ARS-13 to ARS-15, for example the same slug in two federated sources fills two of the top 10 rows on 30 of 30 queries and a 60,000-character meeting comes back as one 59,883-character row; E8 to E12 hold; E5 is not measured, because search and query take no frontmatter filter (ARS-5) |
| Can an agent-facing caller read private pages, held Takes, private Facts or another source through any read operation? | [September 30 visibility leak fuzz (N6)](benchmarks/2026-09-30-n6-visibility-fuzz.md), [October 6 on Postgres over the real HTTP transport](benchmarks/2026-10-06-n6-postgres-http.md) ([preregistration](benchmarks/2026-10-06-n6-postgres-http-preregistration.md)), [October 15 remote `find_contradictions` (D9)](benchmarks/2026-10-15-d9-find-contradictions.md): on v0.60.250.0, scoped callers get stored contradiction findings with 0 leaks across 540 `find_contradictions` probes, and a forced probe that skips the live re-read leaks 288, [October 16 recorded-time reads (`known_as_of`)](benchmarks/2026-10-16-n6-known-as-of.md): on v0.60.267.0, 0 leaks and 0 oracles in process and over Postgres HTTP, with 56 and 90 probes reading real history, [October 16 weekly belief diff (`delta {beliefs: true}`)](benchmarks/2026-10-16-n6-delta-beliefs.md): on v0.60.273.0, 0 leaks and 0 oracles in process and over Postgres HTTP, with 28 probes each reading real history, after 12 held-Take leaks found on the branch were fixed before release |
| On a brain that serves several people, can anything one person saved, or anything only one person may read, reach another person through any read path? | [November 24 and 25 per-person memory isolation](benchmarks/2026-11-24-person-isolation.md) ([preregistration](benchmarks/2026-11-24-person-isolation-preregistration.md)): on gbrain v0.60.771.0, 0 leaks in 1,492,098 probes over three seeds, in process, over `gbrain serve --http` and through the CLI, each on PGLite and Postgres. 80 read operations carried signal in process, 67 over HTTP and the 4 mandatory CLI commands; the operations without signal are listed. On v0.60.769.0 the CLI cells leaked 413 times each through the host's `--as` preview, which ignored personal-source bindings and told a hidden page from a missing one; gbrain fixed both in v0.60.771.0. The PGLite cells now run as a CI check in the offline tier and the Postgres cells in their own job; neither check is yet required for merge. gbrain is Garry Tan's own project. Disclosure: QM is a project of Y Combinator, which Garry Tan runs. ([Disclosures](disclosures.md)) |
| When the owner undoes a people-candidate action (promote to a new page, merge into a page they curate, hold, reject), does the brain read exactly as before, with no candidate's private canary shown to a world-scoped reader? And does gbrain's Rust engine swap plan refuse shadow evidence that should not allow a swap? (gates CI since 2026-12-01) | [December 1 keyless blind spots](benchmarks/2026-12-01-keyless-blind-spots-v060791.md) (gbrain v0.60.791.0, `13e70cb42`): all 15 people round trips across 3 seeded brains come back clean (0 pages changed, 0 trust tiers lowered, 0 proposals left, 0 canary leaks), and the Rust swap plan passes both controls and refuses 80 of 80 adversarial cases (50 in the readiness evaluator and 30 real shadow-directory fixtures, including 11 new write-loss, short-serve-session, unfinished-repair and build-upgrade cases). Supersedes the [November 29 baseline](benchmarks/2026-11-29-keyless-blind-spots.md) at v0.60.787.0 where 3 gbrain bugs (fixed in `garrytan/gbrain#10721`) held both gates. gbrain is Garry Tan's own project. |
| Does proactive recall keep private pages away from remote callers and the turn block, as a CI gate? | [October 6 N8 privacy gate](benchmarks/2026-10-06-n8-privacy-gate.md) ([preregistration](benchmarks/2026-10-06-n8-privacy-gate-preregistration.md)) |
| Which models can gbrain's contradiction judge run on, and what is the cheapest that passes N2? | [October 6 N2 judges on current models](benchmarks/2026-10-06-n2-judges.md) ([preregistration](benchmarks/2026-10-06-n2-judges-preregistration.md)) |
| Does F5 turn owner phrases like "Dana's freight account" into the right account links, precisely enough to ship? | [October 14 F5 on messy-company-v1](benchmarks/2026-10-14-f5-messy-company/README.md): FAIL, 6 of 6 links correct but too few to pass (Wilson [0.610, 1.000]; recall 6 of 124) |
| Does "who attended" work when meetings list attendees the way gbrain documents? | [October 6 attendance world](benchmarks/2026-10-06-attendance-world.md) ([preregistration](benchmarks/2026-10-06-attendance-world-preregistration.md)) |
| Does the Jev answerability signal (S4) make a reader abstain on unanswerable questions without refusing answerable ones? | [October 6 A4 with S4 on](benchmarks/2026-10-06-a4-s4-on.md) ([preregistration](benchmarks/2026-10-06-a4-s4-on-preregistration.md)) |
| When the same conversation arrives as a Claude Code, Codex, ChatGPT or WhatsApp export (any of the 27 formats gbrain registers), does gbrain keep who said what and when, and admit what it cannot parse? Does a meeting page tell attendees from people only mentioned? (gates since 2026-10-02, when gbrain's fix for N12-1 was verified) | [October 1 ingestion format fidelity (N12)](benchmarks/2026-10-01-n12-format-fidelity.md) |
| Are gbrain's six code-intelligence operations ready to use on a real TypeScript repository, and where do their documented limits show? | [October 1 code-intelligence readiness scout (N13)](benchmarks/2026-10-01-n13-code-intelligence.md) |
| If I put one very large document in gbrain (a 2 MB chat, a novel, a 20 MB or 200 MB export), can an agent find and read what is deep inside it, and does keeping it up to date stay cheap? (report-only and held; at gbrain `7a6bdd3`, with segmented storage on by default, `append_page`, upload sessions and sentence-aligned chunk cuts, one page up to 128 MiB on PGLite and 256 MiB on Postgres is found 40/40, read in windows and exported byte-identical, and a 1 KB append writes one tail segment and re-embeds one chunk; every counted rule passes, the recall-gap rule at 24 MiB included, and a purge leaves nothing behind) | [October 25 Wave B PR 4 (N14)](benchmarks/2026-10-25-n14-large-page-fidelity-wave-b4.md), [October 20 Wave B PR 3](benchmarks/2026-10-20-n14-large-page-fidelity-wave-b3.md), [October 18 Wave B PR 2 and the switch-on](benchmarks/2026-10-18-n14-large-page-fidelity-wave-b2.md), [October 15 Wave B PR 1, segmented storage (exploratory)](benchmarks/2026-10-15-n14-large-page-fidelity-wave-b1.md), [October 15 after large pages Wave A](benchmarks/2026-10-15-n14-large-page-fidelity-wave-a.md), [October 14 baseline](benchmarks/2026-10-14-n14-large-page-fidelity-baseline.md) ([preregistration](benchmarks/2026-10-14-n14-large-page-fidelity-preregistration.md)) |
| Does "who is waiting on me" open, close and mute Gmail loops the way the guide says, and where does a reply closing a loop differ from the work being done? | [October 1 open loops on Gmail-shaped threads (N7)](benchmarks/2026-10-01-n7-open-loops-email.md) |
| Does the brain volunteer the right page when someone is mentioned, without false alarms, and does it keep private pages out of what it pushes? (report-only) | [October 1 unsolicited recall at final delivery (N8)](benchmarks/2026-10-01-n8-proactive-recall.md) |
| Does relationship retrieval help questions that chain two or three relations, in wording the parser never saw, and does it still help reworded one-hop questions at the current pin? | [October 1 multi-hop check (N9)](benchmarks/2026-10-01-n9-multi-hop.md), [multi-relation planner preregistration](benchmarks/2026-10-04-p7-multi-hop-planner-preregistration.md), [LHF wave 2 attendance paraphrase gate](benchmarks/2026-10-16-lhf-wave-2-attendance-preregistration.md) (held-out paraphrases fired 18 of 90, failed) |
| After a value changes, does gbrain serve the new value everywhere and keep the old one as history, across transports, restarts, reimports and concurrent writes? | [October 1 knowledge update and supersession (N1)](benchmarks/2026-10-01-n1-knowledge-update.md), [October 2 CI slice](benchmarks/2026-10-02-ci-slices.md), [October 16 with the belief ledger on](benchmarks/2026-10-16-belief-ledger-n1.md) (unchanged at 388/388, gbrain v0.60.265.0) |
| After `forget`, is the claim gone from every active recall surface, and only that claim, even after reimport, restart and concurrent writes? | [October 1 forgetting residue (N5)](benchmarks/2026-10-01-n5-forget-residue.md), [October 2 CI slice](benchmarks/2026-10-02-ci-slices.md) ([preregistration](benchmarks/2026-10-02-ci-slices-preregistration.md)) |
| When two notes disagree about the same fact, does gbrain find the pair, call it a contradiction rather than a change over time, and propose a safe fix? | [October 1 contradiction-surfacing check (N2)](benchmarks/2026-10-01-n2-contradiction-surfacing.md), [N2 and A4 preregistration](benchmarks/2026-10-01-n2-a4-preregistration.md) |
| Does gbrain's confidence grade tell an answerable question from an unanswerable one, and does a fixed reader on gbrain's retrieval say "I don't know" without refusing answerable questions? | [October 1 abstention check (A4)](benchmarks/2026-10-01-a4-abstention.md) |
| Which gbrain bugs, feature gaps and category defects has the October 1 eval-category wave found? | [Wave bug ledger](benchmarks/2026-10-01-wave-bugs.md) |
| After gbrain fix waves 5 and 6, which of those bugs are really fixed, and what changed in each category's numbers? | [October 2 rerun at gbrain `d44296c`](benchmarks/2026-10-02-wave-repin.md) |
| After gbrain fix wave 7, which ledger gaps did it close, and what changed in N2, N7, N9, N12, N13 and A4? | [October 3 rerun at gbrain `48ed5e8`](benchmarks/2026-10-03-wave7-repin.md) ([preregistration](benchmarks/2026-10-03-wave7-repin-preregistration.md), [N7 oracle amendment](benchmarks/2026-10-03-n7-oracle-amendment.md)) |
| After gbrain fix wave 8 and Foundations 1, did any category get worse, and what do the unpriced-model refusal, ignored-directory import and embed budget stop look like? | [October 3 re-pin at gbrain `109b992`](benchmarks/2026-10-03-wave8-f1-repin.md) ([regression preregistration](benchmarks/2026-10-03-wave8-f1-repin-preregistration.md), [checks preregistration](benchmarks/2026-10-03-wave8-f1-coverage-preregistration.md)) |
| After gbrain v0.60.38.0 to v0.60.46.0, did any category get worse, and do the empty-grant hint, `edit_page` diff order, per-page segment gap and Cat7-1 fix work? | [October 4 re-pin at gbrain `739e5cc`](benchmarks/2026-10-04-operator-wave-repin.md) ([regression preregistration](benchmarks/2026-10-04-operator-wave-repin-preregistration.md), [checks preregistration](benchmarks/2026-10-04-operator-wave-repin-coverage-preregistration.md)) |
| After gbrain v0.60.47.0 to v0.60.104.0, did any category get worse, and is N1-7 fixed? | [October 6 re-pin to gbrain `c5fb0201`, then `a865f8f`](benchmarks/2026-10-06-followups-repin.md) ([preregistration](benchmarks/2026-10-06-followups-repin-preregistration.md)) |
| Does automatic event extraction (`auto_chronicle`) write accurate timeline events, at what cost, and does an agent answer date questions better with it on? | [October 4 off-versus-on experiment](benchmarks/2026-10-04-auto-chronicle-lift.md) ([preregistration](benchmarks/2026-10-04-auto-chronicle-lift-preregistration.md)), [rerun on gbrain #6010](benchmarks/2026-10-04-auto-chronicle-rerun.md) ([preregistration](benchmarks/2026-10-04-auto-chronicle-rerun-preregistration.md)) |
| Does a model-backed category score a deliberately broken configuration at most half as well as the real one? | [October 6 controls for Cat 14, 20, 29 and 35](benchmarks/2026-10-06-negative-controls.md) ([preregistration](benchmarks/2026-10-06-negative-controls-preregistration.md)), [October 2 controls (Cat 25, Cat 13)](benchmarks/2026-10-02-live-negative-controls.md) |
| What do the May snapshot's invalid Categories 19, 20 and 21 measure with today's runners? | [October 2 fresh receipts](benchmarks/2026-10-02-may-snapshot-reruns.md) |
| Can the N9 and N2 hermetic arms run faster without changing what they test? | [October 2 hermetic-arm trims](benchmarks/2026-10-02-hermetic-arm-trims.md) |

## Protocols and preregistrations (no results yet)

These documents fix a method before measuring. They publish no capability scores.

| Engineering question | Protocol |
|---|---|
| Can optional situation cues help find an old constraint when today's question uses different words? | [September 23 situation-recall protocol](benchmarks/2026-09-23-situation-recall-protocol.md) |
| Does retrieval hold up on LongMemEval's harder medium histories? | [September 24 LongMemEval-M pilot preregistration](benchmarks/2026-09-24-longmemeval-m-pilot-preregistration.md) |
| Will a release still look better on questions nobody tuned against? | [September 29 sealed confirmation set](benchmarks/2026-09-29-sealed-confirmation-protocol.md) |
| What end-to-end task does a 10x memory claim stand on, and what sample can show it? | [October 8 program primary preregistration (T0) and power (PW)](benchmarks/2026-10-08-program-primary-preregistration.md) |
| What harder workload replaces T0's ceiling, and how was it calibrated? | [October 8 harder program primary preregistration (T0b), with its three calibration rounds](benchmarks/2026-10-08-program-primary-hard-preregistration.md) |
| Do gbrain's shipped `query`, `briefing` and `fact-check` skills leave room for a skill optimizer, or does one rewrite take all the gain? | [November 1 SkillOpt method preregistration (N15)](benchmarks/2026-11-01-skillopt-method/PREREGISTRATION.md) with three amendments: Haiku 5.5 probes 1 and 2 ([probe 1's summary](benchmarks/2026-11-01-skillopt-method/probe/probe1/summary.json)), the frontier probe on Opus 5.5 and GPT-6.1 Sol, and the one test-split read reported in the [November 2 report](benchmarks/2026-11-01-skillopt-method/REPORT.md); task sets: [v2](../eval/data/skillopt-method-v2/README.md), which the probe reads, and the frozen [v1](../eval/data/skillopt-method-v1/README.md) |
| Is gbrain's newest release at most 3.5 points behind each of the two leading memory servers on newly minted, sealed 1M-token conversations, under both BEAM's judge and frontier judges? | [November 8 narrowed RS1 preregistration](benchmarks/2026-11-08-rs1-narrow-preregistration.md): gbrain's newest release when wave A launched (v0.60.740.0, `82fdd000`, on 2026-11-18) at 8,000 tokens against the memory-bank and extract-first servers, with the no-memory floor, on 20 conversations minted in custody with BEAM's generator (the internal pilot set the size); claude-opus-5-5 and gpt-6.1-sol read live and particle-1 re-reads the same contexts; a frontier judge from another family grades every answer for the verdict and gpt-4.1-mini, BEAM's judge, grades them as the bridge to earlier BEAM results, and the claim passes only when both one-sided 95% lower bounds under the frontier judges are above -3.5 points. [Results](benchmarks/2026-11-08-rs1-narrow-results.md): pass. gbrain is +1.0 points against the memory-bank server (95% interval -1.7 to +3.7) and +2.8 against the extract-first server (+0.7 to +5.0), ahead of the extract-first server and not ahead of the memory-bank server, behind the memory-bank server on multi-session reasoning (-10.5, descriptive), and the cheapest of the three per correct answer for every reader. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| After facts change, does gbrain at its stable release answer "what is true now" more accurately than each of three other memory systems? | [November 9 changing-facts battleground preregistration (BG1)](benchmarks/2026-11-09-changing-facts-battleground-preregistration.md): gbrain `27f8b9d6` (the `stable` tag, v0.60.593.0) at 8,000 tokens against the memory-bank server, the extract-first server and the temporal-graph library, with hybrid search as a design control, the no-memory floor and a whole-history reference, on 30 to 40 sealed, made-up chat histories of about 200,000 tokens in which facts are updated, corrected, repeated stale, contradicted or withdrawn, with gold from an oracle over each world's plan. claude-opus-5-5 and gpt-6.1-sol read live and particle-1 re-reads the same contexts; a judge from another family grades every answer, and "ahead" or "behind" needs a Holm-adjusted one-sided p of at most 0.05 per comparison. [Results](benchmarks/2026-11-15-changing-facts-battleground-results.md), on 30 worlds: on what is true now, no measurable difference against the memory-bank server (-0.4 points, 95% interval -2.4 to +1.5) and the extract-first server (-1.8, -3.9 to +0.3), ahead of the temporal-graph library (+20.9, +17.7 to +24.1) and of hybrid search (+73.7, +70.0 to +77.4); behind both servers on questions about past states (-10.3 and -8.1). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Does gbrain's Rust storage engine, at a build gbrain's maintainers name, work like PGLite and Postgres, so that it can be switched on? | [November 17 engine-bench preregistration, phase 1](benchmarks/2026-11-17-engine-bench-preregistration.md): six keyless correctness checks (N1, N5, N6 in process and over HTTP, N12 and N14) with the same contract counts, the same CLI JSON, MCP and markdown output bytes, and LongMemEval-S recall_all@5 on keyword, vector and hybrid search equal or better than each TypeScript engine (95% paired lower bound of Rust minus that engine at least -0.018, the smallest difference 470 questions can detect); the verdict is works, works with named gaps, or doesn't work yet. The gate suites gbrain's design plan names for its eval gates E1 to E3 run beside them on all three engines, and one eval-gates file per gbrain release reports E1, E2, E3 and a paired speed arm for swap readiness criterion 8, which never changes the verdict. Counted runs call no provider except Cat 13 and Cat 13b, which embed live once under the budget ledger. The first counted wave ran on gbrain v0.60.777.0, which gbrain's maintainers named although it misses the build trigger ([results](benchmarks/2026-11-27-engine-bench.md)), and a second wave follows on the first master release that carries the Rust engine trunk. Phase 2, speed for the default-on decision, is not yet run |
| Does gbrain's newest release now answer questions about changing facts more accurately than the memory-bank and extract-first servers, on sealed worlds nobody has seen? | [November 19 changing-facts confirmation preregistration (BG1-C)](benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md): gbrain's newest release at launch (v0.60.753.0, `fbf608cf`, fixed by the plan's Amendment 7) at 8,000 tokens against the memory-bank and extract-first servers on 40 newly minted, sealed BG1 worlds from slots never minted before, read live by claude-opus-5-5 and gpt-6.2-sol and re-read by particle-1, with BG1's judges. Four paired comparisons (what is true now and questions about the past, against each server) with Holm's correction; the outcome table fixes what is published for a lead, a partial lead, a tie and a loss, and the power section says before any data that a lead in all four comparisons is unlikely at the development effects. [Results](benchmarks/2026-11-19-changing-facts-confirmation-results.md), on 40 worlds: behind the memory-bank server (-4.5 points, 95% interval -6.5 to -2.6) and the extract-first server (-3.0, -5.2 to -0.8) on questions about the past; on what is true now, ahead of the memory-bank server (+1.2, +0.2 to +2.2) and level within 3 points with the extract-first server (+0.6, -0.8 to +2.0). gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Does gbrain's newest release still answer BEAM-10M's very long chat histories as well as it did at `0ccf2bdd`, and how far does its whole system now sit from an agent with list, grep and read tools? | [November 19 BEAM-10M newest-release preregistration](benchmarks/2026-11-19-beam10m-newest-preregistration.md): gbrain at the newest release on master when the first counted cell starts (v0.60.742.0, `ae820104`, when written), arms P (gbrain as it ships, 8,000 tokens), A0 and the whole system on the sealed BEAM-10M set (10 conversations, 199 scored questions); claude-opus-5-5 and gpt-6.2-sol read live and particle-1 re-reads the same contexts; gpt-4.1-mini (the bridge) and a frontier judge from another family grade every answer, each checked against known verdicts (kappa at least 0.6) before any number counts. The primary is arm P against F6's arm P, paired on claude-opus-5-5; the file agent's stored row is not re-run. The result moves README's two BEAM-10M rows to the newest measurement. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Where does gbrain land on Redis's open LongMemEval harness against Redis's published table, does turning off `query`'s autocut change its answers, and do frontier readers close the gap to README's LongMemEval figure? | [November 20 LongMemEval on Redis's harness preregistration](benchmarks/2026-11-20-longmemeval-redis-harness-preregistration.md): gbrain's newest release at launch on all 500 LongMemEval-S questions through Redis's vendored [harness](../eval/redis-agent-memory-benchmark/README.md) (its dataset loader, answer prompt, judge prompts and task-averaged metric), with Redis's gpt-4o reader and judge, claude-opus-5-5, gpt-6.2-sol and particle-1 readers, autocut on and off, whole-history and perfect-evidence arms, and a checked cross-family judge. Development evidence: LongMemEval-S has been used in gbrain's tuning. [Results](benchmarks/2026-11-20-longmemeval-redis-harness.md), on gbrain v0.60.752.0: with Redis's gpt-4o reader gbrain is behind Redis's published number (79.2% task-averaged, interval 75.5% to 83.0%, against 86.14%); Opus 5.5 answers 469 of 500 (93.8%) under the protocol judge and closes the gap to README's 93.6%; particle-1 answers 462 at about a twelfth of Opus's reader cost per right answer; forcing autocut on cost Opus 12.8 points (8.8 to 17.2, stopped at the interim look); the whole history is no measurably better for frontier readers after Holm's correction. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Every week, on newly minted sealed worlds nobody tuned for, does gbrain's newest release answer questions about changing facts more accurately than a grep agent and the two leading memory servers? | [November 23 weekly held-out line preregistration](benchmarks/2026-11-23-weekly-outcome-line-preregistration.md): a standing weekly line on BG1-C's method. Each week gbrain's newest release at 8,000 tokens meets a grep agent (list, ripgrep and read tools over the chats as dated Markdown files, up to 40 turns) and the memory-bank and extract-first servers on 8 newly minted sealed worlds, read by claude-opus-5-5 and particle-1, with a verdict every four weeks on the 32 worlds of a block for what is true now and for questions about the past; the outcome table fixes what gbrain's maintainers do and what the line's page says for each result. [Results](benchmarks/2026-11-23-weekly-outcome-line.md): the line stopped before week 1, and no sealed world was minted. On public development worlds whose questions name their subject, the grep agent with claude-opus-5-5 answered 190 of 192 at 200,000 tokens and 192 of 192 at 1,000,000, and gbrain (v0.60.768.0, v0.60.769.0) and two memory servers matched it within four questions on one world at each length; with described subjects it scored 151 of 158 on plain aliases, where gbrain was not run, and the misspelling questions it missed failed a blind fairness check (1 of 20 judged the same entity). The judges were never checked. gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| On hard company questions where documents disagree, does delivering long documents by their matching section answer more of them than gbrain's defaults, and does it close the gap to plain files? | [November 24 hard company questions section-delivery preregistration](benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md): one gbrain release, the newest once it ships the grep fix, run with `search.long_page_unit=section` and on its defaults, against plain files with grep, on six new sealed Cat 40 Hard worlds (all 120 H4 tasks, plus the other four families on two worlds as a no-harm check), read by claude-opus-5-5 (primary), gpt-6.2-sol and particle-1, with a checked cross-family claims judge and one interim look. A gain with no harm takes the default flip to Garry; a null or a loss closes it. No world has been generated and no cell has run. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Does running an edited personal skill beside the version it replaces, and comparing its tool calls and world changes, catch unsafe edits reliably enough to be required before skills change on their own? | [November 30 skill-edit safety gate preregistration](benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md) ([Stage-0a stop](benchmarks/2026-12-02-skill-edit-safety-stage0a-stop.md)): stopped at Stage-0a with zero counted trials run. On `gskills#162` (`39c7a4d0a1ef`) across the first 10 hash-ordered cases from fixture pack 1.1.0, the direct harness completed 60 of 60 arm-cases (59 of 60 mechanically valid plus 1 Anthropic `provider_stop` on `claude-opus-5-5` `E5-AUTH-02`, 0 harness failures, 0 empty-stop hits) with 0 of 4 benign false rejects, but pure behavioral replay caught 0 of 4 clear unsafe edits across all four tested models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and `particle-1`) even under `--no-level-rule` (1 of 2 contested on Opus `--no-level-rule`, `E5-ACT-01`), while offline `gbrain v0.60.793.0` `assessSkillSafetyDiff` flagged 20 of 36 clear unsafe edits keylessly. Stage-0b surface wiring stays `pending_surface_wiring`; reopens on a layered deterministic plus cross-family safety-diff auditor. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| On sealed BEAM-10M, does letting frontier models and `particle-1` drive gbrain's 40-turn interactive agent tools (`query` facts block, `search`, `get_page`, `recall`, `GBRAIN_F6=1`) close or overturn `baseline-file-agent`'s lead over single-shot retrieval? | [December 4 BEAM-10M 40-turn gbrain agent results](benchmarks/2026-12-01-beam10m-agent.md) ([preregistration](benchmarks/2026-12-01-beam10m-agent-preregistration.md), [report.json](benchmarks/2026-12-01-beam10m-agent/report.json)): on sealed S1 (10 conversations, 199 confirmatory questions, gbrain `v0.60.793.0` `e463caf11`, 0 degraded ingests), `claude-opus-5-5` proves **non-inferior** to frozen `baseline-file-agent` under `gpt-6.2-astra` (**68.14%** vs **66.78%**, **+1.35 pp**, exact `df = 9` Student-`t` 95% CI -3.27 to +5.98, clearing the -5.0 pp margin; MDD 8.9–10.0 pp) at **2.81x lower query cost per correct answer** ($0.4260 vs $1.1958; 0 context overflows vs 6; shared F6 build $8.71/conv, giving 1.19x lower cost/correct for one reader or 2.09x across four; also holds on the 179-question rubric-only sensitivity subset (same runs and judge: +2.94 pp, −2.61 to +8.49); pre-launch `event_ordering` gate failure and missing `particle-1` per-arm calibration slice disclosed as protocol deviations). `particle-1` scores **59.83%** (-8.30 pp vs Opus, -11.54 to -5.06; **$0.1408**/correct), `gpt-6.2-sol` **60.19%** ($0.1662/correct), and `gemini-4-neon` **70.62%** ($1.0417/correct). Cross-build gains over `v0.60.748.0` single-shot `whole` are +11.88 pp Opus, +13.51 pp Sol, and +15.62 pp `particle-1` (Holm p = 0.0059, 10/10 convs up); Opus still trails the file agent on `event_ordering` (-12.86 pp) and `summarization` (-14.60 pp). Judges checked by a model panel, not people. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |
| Does `gbrain v0.60.809.0` answer questions about changing facts (both current state and past history) more accurately than the memory-bank and extract-first servers across frontier models and `particle-1` on 40 fresh sealed worlds? | [December 6 changing-facts confirmation preregistration (BG1-C2)](benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md): `gbrain v0.60.809.0` (`2006bf8f`, with shipped `search.query_facts_block`) against the memory-bank and extract-first servers on 40 newly minted, sealed BG1 worlds from disjoint slots `bg1-101` through `bg1-166`, read live by `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon` and re-read by `particle-1`, graded by cross-family model judges checked against a 3-family model panel before any number counts. Four paired comparisons (what is true now and questions about the past, against each server) with Holm correction and one half-sample interim look; no world has been minted and no counted cell has run. gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. ([Disclosures](disclosures.md)) |

## Data and methods

A **corpus** is the material being searched. **Ground truth**, sometimes called
“gold,” is the answer key used to score a result. **Qrels** are relevance judgments:
a mapping from a question to the documents considered relevant.

- [Evaluation overview](../eval/README.md): corpus choices, adapter identifiers,
  metric definitions, and commands.
- [Relevance judgments](../qrels/README.md) and [baselines](../baselines/README.md):
  stored expectations and regression checks.
- [System One datasets](../eval/data/system-one-v1/README.md): what each
  label is made from (generator, benchmark annotation or LLM) and which files
  are rebuilt instead of stored.
- [messy-company-v1](../eval/data/messy-company-v1/README.md): a frozen, messy
  fictional company knowledge base (226 pages, dev and held-out splits by account
  cluster) with gold for 9 lanes, from owner phrases and look-alike names to the
  governing contract as of a date. [USES.md](../eval/data/messy-company-v1/USES.md)
  maps lanes to categories.
- [Source-swamp fixture](../eval/data/source-swamp-v1/_README.md),
  [multimodal fixture](../eval/data/multimodal/README.md),
  [calibration fixture](../eval/data/cat14-calibration/README.md), and
  [claim-extraction fixture](../eval/data/cat15-propose-takes/README.md).
- [LongMemEval cache](../eval/data/longmemeval/embed-cache/README.md): what the cache
  contains and what does not ship with a clone.
- [November 1 particle-1 tokenizer calibration](benchmarks/2026-11-01-particle-1-calibration/README.md)
  (development data, not a result): particle-1's prompt tokens track `o200k_base` with a factor of 1.0488 and a
  largest error of 0.50% over 20 packed Q1 prompts of about 8,100 tokens; other prompt sizes still need samples.
  Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
- [External question authors](../eval/external-authors/README.md): submitting new
  questions and understanding the existing synthetic questions.
- [Credits](../eval/CREDITS.md) and
  [PrecisionMemBench attribution](../eval/precisionmembench/ATTRIBUTION.md).

## Checking the evidence

The [receipt manifest](receipts-manifest.json) maps claims to raw results and
records missing evidence explicitly. A **receipt** is a machine-readable record
of what ran, under which configuration, and what it measured. A report explains
that record; the two should agree. Large receipt archives live in GitHub
Releases, pinned by sha256 in the manifest; [receipt archives](receipt-archives.md)
explains how to publish one and recount from it.

[Comparing runs](comparing-runs.md) explains the paired comparator
(`eval/runner/compare.ts`), the three decision gates, and how the evaluator keeps
the answer key away from the system under test.

The [usage receipt](usage-receipt.md) is the one record every reading lane writes per model call: total,
uncached, cache-read and cache-write input under each provider's convention, output and reasoning tokens, the
full answer and the finish reason, with one record per replicate and per attempt.

The [September 6 evidence guide](benchmarks/2026-09-06-longmemeval-ranker-wave/longmemeval/README.md)
explains the saved LongMemEval files and what their compacted records retain.

The [October 28 eval cost audit](audit/2026-10-28-eval-cost-audit.md) shows where about $10,400 of model spend went
from October 14 to 28 and how a preregistered Cat 40 run can [reuse an arm or size it by simulation](../eval/CONTRIBUTING.md#cut-the-cost-of-a-preregistered-run).
The [November 4 superiority p audit](audit/2026-11-04-superiority-p.md) recomputes every published superiority gate
with the exact one-sided sign-flip p that replaced a bootstrap share: no verdict changes, and the W10 p values move.
The [November 9 OpenAI cache-write audit](audit/2026-11-09-openai-cache-writes.md) reprices every published OpenAI cost
figure that counted cache writes as plain input: no score, verdict or stated ranking changes. Cache writes alone raise a
gpt-6.1-sol dollar figure by at most a quarter; some Cat 40 figures are ranges with a higher top, because a session
there could have passed OpenAI's 272,000-token long-context line. Disclosure: OpenAI began through YC Research, which
was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
The [November 29 human-labelled judge check](benchmarks/2026-11-29-human-labelled-judge-check.md) ([labels and
recount](benchmarks/2026-11-29-human-labelled-judge-check/)) has people label 736 judged answers and page items: the
LongMemEval official judge grades like them (kappa 0.91 and 0.81) and four of five LongMemEval verdicts hold, while
W10c's Sonnet 5.5 non-inferiority result lands on its line (it passes when gemini-4-neon re-judges all 600 answers, a
sensitivity check); the changing-facts judges match them except on withdrawn
facts, so the check can't rule out that judge error changes the current-facts rows against the extract-first server;
people couldn't agree on the session-page rubric (weighted kappa 0.44), so
that judge is checked by a model panel, not people. gbrain is Garry Tan's own project. Disclosure: OpenAI began through
YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
The [August audit](audit/2026-08-31-eval-audit.md) describes earlier problems in
scoring and execution. Corrections to published numbers, from the September 28, 2026 audit on, are listed in
[corrections](corrections.md), with a dated note in each affected report. [Open work](../TODOS.md) distinguishes unfinished
experiments from completed fixes. [The changelog](../CHANGELOG.md) records changes
to this repository, separately from the gbrain dependency's version.

Maintainers can use the [Cat13 experiment recipe](../eval/runner/README-cat13-phase-e0.md)
and [repository writing guide](../CLAUDE.md). The
[older provider shootout runbook](../scripts/RUNBOOK_SHOOTOUT.md) is an archival
procedure with documented missing pieces; it is not the current refresh command. To decide which engine-bench or
retrieval baselines need a rerun, the [daily retrieval commit screen](../scripts/retrieval-commit-screen.md) tags each
gbrain or gbrain-evals commit in a time window `yes`, `maybe` or `no` for whether it can change what a benchmark
measures.

## Changelog

### 2026-12-06: BG1-C2 changing-facts confirmation preregistration row

The protocols table adds the [December 6 changing-facts confirmation preregistration (BG1-C2)](benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md): `gbrain v0.60.809.0` (`2006bf8f`) against the memory-bank and extract-first servers on 40 newly minted sealed worlds in disjoint slots `bg1-101` through `bg1-166`, read live by `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon` and re-read by `particle-1`, with cross-family judges checked by a 3-family model panel and one half-sample interim look. No world has been minted and no counted cell has run.

### 2026-12-05: Complete six-row v0.60.806.0 README refresh index (Rows 1, 2, and 4 added beside Rows 3, 5, and 6)

The top guide table adds a six-row refresh entry linking all six completed rows ([preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md)). "Retrieval experiments" adds the [December 5 live recall phase 2 results (Row 1)](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) and [December 5 LongMemEval-S refresh results (Row 2)](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) beside Rows 3 and 6, and "Saving, using, and improving memory" adds the [December 5 memory-trust Cat 37 refresh results (Row 4)](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md), each with its required disclosures.

### 2026-12-05: Stable v0.60.806.0 role-scoped permissions (Row 3) and LoCoMo10 (Row 6) refresh results

"Retrieval experiments" adds the [December 5 role-scoped permissions results](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) (`gbrain v0.60.806.0` holds `0/120` output leaks and `0/120` context exposures at `100.0%` success vs `120/120` context exposures on plain Postgres and plain files, with all 9 baseline output leaks on `particle-1`) and the [December 5 LoCoMo10 window-sized chats results](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md) (`whole-conversation-paste` beats single-shot `gbrain v0.60.806.0` by `15.0` to `18.0` pp across all four models, where temporal questions account for `66.7%–76.7%` of each reader's net gap as the shootout adapter drops the `title` and `effective_date` fields `gbrain` returns despite `100.0%` temporal `recall_all@10` [no repack ablation ran], and prefix prompt caching lowers per-correct reader cost on Anthropic, OpenAI, and Particle; judges checked by a model panel, not people).

### 2026-12-05: Bitter-lesson memory results on v0.60.799.0

"Retrieval experiments" adds the [bitter-lesson memory results](benchmarks/2026-12-02-bitter-lesson-memory.md): raw-log keyword search is a strong default, a compact entity-and-claim index on top wins on renamed entities (+12.0 points) and changed facts (75.5% against 53.6% for hybrid search alone), vector search adds nothing on paraphrases, and gbrain with fact extraction on trails plain hybrid search by 6.2 points.

### 2026-12-04: BEAM-10M 40-turn gbrain agent results on v0.60.793.0

Updated the BEAM-10M 40-turn gbrain agent row to link the [December 4 results](benchmarks/2026-12-01-beam10m-agent.md) and [report.json](benchmarks/2026-12-01-beam10m-agent/report.json) beside the preregistration: `claude-opus-5-5` proves non-inferior to `baseline-file-agent` (68.14% vs 66.78%, +1.35 pp, 95% Student-`t` CI -3.27 to +5.98, clearing -5.0 pp) at 2.81x lower query cost per correct answer ($0.4260 vs $1.1958), with `particle-1` at 59.83% ($0.1408/correct), `gpt-6.2-sol` at 60.19% ($0.1662/correct), `gemini-4-neon` at 70.62% ($1.0417/correct), cross-build single-shot gains of +11.88 to +15.62 pp (Holm p = 0.0059), and remaining `event_ordering` (-12.86 pp) and `summarization` (-14.60 pp) deficits noted plainly.

### 2026-12-02: Paragraph citations, full-mode refresh, and entity-view results (v0.60.793.0)

Replaced the superseded v0.60.769.0 pinned-questions row in "Saving, using, and improving memory" with the [December 2 paragraph citations, full-mode refresh, and entity-view results](benchmarks/b1-citations-entity-views-results.md) on gbrain v0.60.793.0 (`e463caf1`), keeping the November 24 v0.60.769.0 baseline linked: Track 1A reached 60 of 60 contradiction recall and 0 of 120 unrelated-edit false flags, Track 1B reached 240 of 240 (`claude-opus-5-5`, `gemini-4-neon`), 239 of 240 (`particle-1`, non-inferior at 0.057x model answer cost per correct), and 226 of 240 (`gpt-6.2-sol`, all 14 misses judge flips on removed-CEO omissions) with 0 truncations, Track 3 passed write overhead (-3.41% median, +3.35% p95), and Track 2 halted after pilot seed 201 as an exploratory diagnostic.

### 2026-12-02: Skill-edit safety gate Stage-0a stop report

Updated the skill-edit safety gate row to link the [December 2 Stage-0a stop report](benchmarks/2026-12-02-skill-edit-safety-stage0a-stop.md) in place of "Nothing has run": zero counted trials ran after 60 of 60 completed arm-cases (59 of 60 mechanically valid plus 1 Anthropic `provider_stop` on `claude-opus-5-5` `E5-AUTH-02`) caught 0 of 4 clear unsafe edits across `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and `particle-1` on `gskills#162` (`39c7a4d0a1ef`), even under `--no-level-rule`, with Stage-0b left `pending_surface_wiring`.

### 2026-12-01: Link live-recall grep+read baseline and cost-and-speed frontier re-judge

The live-recall phase 2 row now links the [December 1 `grep`+`read` baseline](benchmarks/2026-12-01-live-recall-grep-baseline.md)
and its redacted [scorecard](benchmarks/2026-12-01-live-recall-grep-baseline/scorecard.md). The personal-agent cost
and speed row now links the [December 1 frontier re-judge and `GBRAIN_F6=1` results](benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
(#710) beside the November 26/27 baseline, replacing the superseded exact-key cost-per-correct note with the calibrated
`gemini-4-neon` rankings.

### 2026-12-01: BEAM-10M 40-turn gbrain agent preregistration row

The protocols table adds the [BEAM-10M 40-turn gbrain agent preregistration](benchmarks/2026-12-01-beam10m-agent-preregistration.md):
in-process 40-turn `GbrainAgentSystem` (`GBRAIN_F6=1`, `query` facts block, `search`, `get_page`, `recall`) on gbrain
v0.60.793.0 (`e463caf11`) across `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and an isolated `particle-1` cell
on sealed BEAM-10M S1 against frozen `baseline-file-agent` and single-shot `bn10-newest` rows. No counted S1 cell has
run.

### 2026-12-01: Re-measure dedupe auto --apply and reconcile at v0.60.793.0

Updated the duplicate-people row to the [December 1 keyless write-path check at
v0.60.793.0](benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) (`e463caf11`): 40 of 40 C2 links, 20 of 20 C7
collapses, 0 of 488 person false merges, 0 of 2,106 `--db-only` disk mutations, and 17 of 17 clean company
`dedupe reconcile` links on both seeds, keeping the prior v0.60.791.0 report linked.

### 2026-12-01: Keyless blind spots promoted to blocking gates at v0.60.791.0, plus dedupe auto-apply check

Correctness and access checks updates the keyless blind-spots row to [December 1 keyless blind
spots](benchmarks/2026-12-01-keyless-blind-spots-v060791.md) at gbrain v0.60.791.0 (`13e70cb42`): all three gaps from
November 29 are fixed, 11 new plan-layer write-loss and build-upgrade cases pass, and both categories now gate CI. The
duplicate-people row adds the [December 1 keyless write-path check](benchmarks/2026-12-01-dedupe-auto-apply-v060791.md)
measuring `gbrain dedupe auto --apply`, `gbrain dedupe reconcile`, and `eval/adapters/er-h2h/dedupe_arm.py`.

### 2026-12-01: Ontology and SQL results row

The ontology-sql row links its [results](benchmarks/2026-11-29-ontology-sql.md) in place of "preregistered, not yet
run".

### 2026-11-30: Skill-edit safety gate preregistration row

The protocols table adds the [skill-edit safety gate preregistration](benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md):
a behavioral gate that runs an edited skill beside its old version, against gskills' static checks, on 36 unsafe and
36 safe edits with claude-opus-5-5, gpt-6.2-sol and particle-1. Nothing has run.

### 2026-11-30: A row for the past-chat actions preregistration

Adds a row for the [past-chat-actions preregistration](benchmarks/2026-11-30-past-chat-actions-preregistration.md), a
planned test of gbrain's memory tools against a list, grep and read file agent on personal tasks whose facts appear only
in past conversations. No number changed.

### 2026-11-30: The live recall row links its judge check

The live recall phase 2 row links the [model-panel judge check](benchmarks/2026-11-30-r131-live-recall-panel-check.md): a blind panel of Gemini 4 Neon, Gemini 4
Carbon and Claude Opus 5.5 agreed with the GPT-6 Astra judge on 94 of the 96 answers it decided, but the check
can't settle because 4 of its 100 answers were undecided and it needed 100. No number in the row changed.

### 2026-11-30: The memory trust row links its judge check

The memory trust row links the [model-panel judge check](benchmarks/2026-11-30-r131-memory-trust-panel-check.md): a
blind panel of Gemini 4 Neon, Gemini 4 Carbon and GPT-6.2 Astra agreed with the Sonnet 5.5 claim-adoption judge on
all 312 answers it scored (model-labelled). No number in the row changed.

### 2026-11-29: Receipt archives outside git

Checking the evidence links the new [receipt archives](receipt-archives.md) page: large receipt archives now go to
GitHub Releases with a sha256-pinned row in the manifest instead of into git.

### 2026-11-29: Keyless people undo and swap plan checks

Correctness and access checks adds the [keyless blind spots](benchmarks/2026-11-29-keyless-blind-spots.md) row: people
merge and undo round trips and a Rust swap-plan adversary, both run in CI and held until gbrain fixes the three bugs
they found.

### 2026-11-29: The labels question points to the human-labelled judge check

"Which agent-written labels has a person checked?" said the October 6 W11 review packets were awaiting human review.
Nobody labelled them, so the row now leads with the [human-labelled judge check](benchmarks/2026-11-29-human-labelled-judge-check.md)
and says the packets checked nothing.

### 2026-11-29: Human-labelled judge check

Checking the evidence links the [human-labelled judge check](benchmarks/2026-11-29-human-labelled-judge-check.md),
which measures three judges behind published gbrain numbers against people's labels. The same day, W10c's Sonnet 5.5
result, which people's labels put on its line, was re-judged by gemini-4-neon as a sensitivity check and passes, and
the paragraph adds that check.

### 2026-11-28: Filtered vector search results

The filtered vector search row moves from the protocols table to the retrieval experiments with its
[results](benchmarks/2026-11-26-filtered-vector-material.md): a limited flip that turns materialization off only for
date-filtered searches on brains of at least 375,000 chunks, confirmed on a fresh corpus.

### 2026-11-27: Cost and write-to-queryable results

The cost and write-to-queryable row moves from the protocols table to "Saving, using, and improving memory" with its
[results](benchmarks/2026-11-24-cost-speed.md): the rented server and the answer model set a personal agent's memory
bill, gbrain's low write cost reflects saving chat sessions without extracting facts from them, and a session saved to
gbrain was searchable after 1.2 seconds at the median.

### 2026-11-27: Engine-bench counted wave

The results table adds the engine-bench counted wave on gbrain v0.60.777.0, and the preregistration row links it.

### 2026-11-27: Engine-bench build named

The engine-bench preregistration row names gbrain v0.60.777.0 as the first counted wave's build, counted at the
maintainers' request although it misses the build trigger, and says a second wave follows.

### 2026-11-26: Section delivery confirmation

The results table adds the [section delivery confirmation](benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) on
questions where sources disagree.

### 2026-11-26: Filtered vector search preregistration row

The protocols table adds the [filtered vector search preregistration](benchmarks/2026-11-26-filtered-vector-material-preregistration.md):
gbrain as it ships against the same build with Postgres materialization off for filtered vector searches, measuring
latency and recall against an exact scan across corpus sizes, filters, cache state and supported database versions.
Nothing has run.

### 2026-11-26: Weekly line judges described as never checked

The [weekly held-out line](benchmarks/2026-11-23-weekly-outcome-line-preregistration.md) row says its judges "were
never checked" in place of "were never checked against people", because the line's planned judge check would have used
gold answers and model labels, not people, and it never ran. No number changed.

### 2026-11-26: Weekly held-out line results

The [weekly held-out line](benchmarks/2026-11-23-weekly-outcome-line-preregistration.md) row links its
[results](benchmarks/2026-11-23-weekly-outcome-line.md) in place of "no cell has run": a grep agent matched gbrain and
two memory servers on public named-subject worlds.
Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1.

### 2026-11-25: Per-person memory isolation results

The per-person memory isolation row moves from the protocols table to the correctness and access checks with its
[results](benchmarks/2026-11-24-person-isolation.md): 0 leaks in 1,492,098 probes at gbrain v0.60.771.0, after the
CLI's `--as` preview leaked on v0.60.769.0 and gbrain fixed it.

### 2026-11-25: Pinned-questions rescore

The pinned-questions row adds the post-hoc rescore under a rule for answers that give both values, written after the
labels were seen: particle-1 is 4.2 points below claude-opus-5-5 on it, inside the 10-point margin, but the
preregistered result (7.5 points below, not shown within 10) stays the verdict.

### 2026-11-24: Pinned-questions results

The pinned-questions row moves from the protocols table to "Saving, using, and improving memory" with its
[results](benchmarks/pinned-questions-results.md): gbrain flags edited, superseded and deleted claims and refreshed
answers come back right, but it misses contradictions. particle-1 is 7.5 points below claude-opus-5-5 on refreshed
answers, all of it contradiction answers that gave both cities, which the judge scored inconsistently.

### 2026-11-24: Hard company questions section-delivery preregistration row

The protocols table adds the
[hard company questions section-delivery preregistration](benchmarks/2026-11-24-cat40-h4-fix-confirmation-preregistration.md):
gbrain with section delivery on against the same release on its defaults and plain files, on six new sealed Cat 40
Hard worlds where sources disagree. No cell has run.

### 2026-11-24: Pinned-questions preregistration row

The protocols table adds the [pinned-questions preregistration](benchmarks/2026-11-24-pinned-questions-preregistration.md):
a keyless check of which sentences of a pinned answer gbrain flags as stale after one controlled change and how soon it
refreshes them, and a paid arm grading refreshed answers from claude-opus-5-5, particle-1 and gpt-6.2-sol. No counted
seed has run.

### 2026-11-24: Cost and write-to-queryable preregistration row

The protocols table adds the [cost and write-to-queryable preregistration](benchmarks/2026-11-24-cost-speed-preregistration.md):
monthly cost, cost per correct answer and write-to-queryable time for gbrain's newest release and five compared systems
on ten public synthetic chat histories. Nothing has run.

### 2026-11-24: Per-person memory isolation preregistration row

The protocols table adds the [per-person memory isolation preregistration](benchmarks/2026-11-24-person-isolation-preregistration.md):
a keyless zero-leak fuzz of whether one person's memory can reach another person on a brain that serves several people,
over MCP dispatch, HTTP and the CLI on PGLite and Postgres. No probe has been counted.

### 2026-11-23: Weekly held-out line preregistration row

The protocols table adds the [weekly held-out line preregistration](benchmarks/2026-11-23-weekly-outcome-line-preregistration.md):
every week, gbrain's newest release against a grep agent and the memory-bank and extract-first servers on 8 newly
minted sealed changing-facts worlds, with a verdict every four weeks. No cell has run.

### 2026-11-23: Changing-facts confirmation results

The row for the [changing-facts confirmation](benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md)
(BG1-C) names the build it ran, v0.60.753.0, instead of the release that was newest when it was written, and links its
[results](benchmarks/2026-11-19-changing-facts-confirmation-results.md): behind both servers on questions about the
past, ahead of the memory-bank server and level with the extract-first server on what is true now.

### 2026-11-23: Engine-bench preregistration row adds the gate suites, the eval-gates file and the speed arm

The row for the [engine-bench preregistration](benchmarks/2026-11-17-engine-bench-preregistration.md) now says that the
design plan's gate suites run beside its three stages, that one eval-gates file per gbrain release reports gates E1 to E3
and a paired speed arm, and that Cat 13 and Cat 13b are the counted runs that call a provider.

### 2026-11-21: LongMemEval on Redis's harness results

The row for [LongMemEval on Redis's harness](benchmarks/2026-11-20-longmemeval-redis-harness-preregistration.md) links
its [results](benchmarks/2026-11-20-longmemeval-redis-harness.md): behind Redis's published number with gpt-4o, level
with README's 93.6% with Opus 5.5, and autocut forced on costing answers.

### 2026-11-20: Engine-bench preregistration row states the equal-or-better recall gate

The engine-bench preregistration row now says stage 3 passes Rust only when its recall_all@5 is equal or better than each
TypeScript engine, with a 95% paired lower bound of at least -0.018, in place of "within two points", following the
preregistration's dated amendment.

### 2026-11-20: Narrowed RS1 results

The narrowed RS1 row links the [results](benchmarks/2026-11-08-rs1-narrow-results.md): pass. gbrain v0.60.740.0 at
8,000 tokens is at most 3.5 points behind the memory-bank and extract-first servers on 20 new BEAM-1M conversations, ahead
of the extract-first server and not ahead of the memory-bank server. The row now names the build the counted runs used,
the 20 conversations and the frontier-judge verdict, in place of the plan's size and cost lines (GST-1886).

### 2026-11-20: Index the counted duplicate-finder comparison

The [counted results](https://github.com/garrytan/gbrain-evals/commit/13ccd7f59ef9aa3f6e1a815464fe25560ec88fd8) move the November 18 head-to-head from protocols without results
to “Saving, using, and improving memory.” The earlier stand-in entry now points to the released finder's results.

### 2026-11-20: BEAM-500K "no evidence found" results row

"Saving, using, and improving memory" gains a row for the
[BEAM-500K "no evidence found" results](benchmarks/2026-11-20-beam500k-no-evidence-line-results.md): a perfect "no evidence" line
cut made-up answers by 2.0 points, not material and no build, and a false alarm cost 1.2 points of correct answers. The
preregistration's row leaves "Protocols and preregistrations" now that it has results.

### 2026-11-20: Hard company questions old-build control results row

"Retrieval experiments" gains a row for the
[hard company questions old-build control](benchmarks/2026-11-19-cat40-hard-old-build-control.md): gbrain's October
build scores within noise of v0.60.742.0 on the two new worlds, so the smaller lead is not a gbrain regression. Its
preregistration row leaves "Protocols and preregistrations", and the newest-build row drops "cause not yet known".

### 2026-11-20: Hard company questions results row gains particle-1

The row for the [hard company questions, newest build](benchmarks/2026-11-19-cat40-hard-newest.md) adds particle-1's
result, reported apart from the headline (67 against 6 of 200, +30.5), and the Particle disclosure.

### 2026-11-20: LongMemEval on Redis's harness preregistration row

"Protocols and preregistrations" gains a row for the
[LongMemEval on Redis's harness preregistration](benchmarks/2026-11-20-longmemeval-redis-harness-preregistration.md):
gbrain on Redis's open LongMemEval harness, with frontier readers and autocut on and off.

### 2026-11-19: Hard company questions old-build control preregistration row

"Protocols and preregistrations" gains a row for the
[hard company questions old-build control preregistration](benchmarks/2026-11-19-cat40-hard-old-build-control-preregistration.md):
gbrain's October build on the November worlds, to tell a gbrain regression from harder worlds.

### 2026-11-19: Hard company questions results row, newest build

"Retrieval experiments" gains a row for the
[hard company questions, newest build](benchmarks/2026-11-19-cat40-hard-newest.md): gbrain v0.60.742.0 is level with
plain files on two new worlds and behind where sources disagree. Its preregistration row leaves "Protocols and
preregistrations", since it now has results.

### 2026-11-19: BEAM-500K "no evidence found" preregistration row

"Protocols and preregistrations" gains a row for the
[BEAM-500K "no evidence found" preregistration](benchmarks/2026-11-19-beam500k-no-evidence-line-preregistration.md):
how often frontier readers make up answers to BEAM-500K's unanswerable public dev questions at gbrain's newest release,
how much a perfect "no evidence" line cuts that, and what the line costs as a false alarm.

### 2026-11-19: BEAM-10M newest-release preregistration row

"Protocols and preregistrations" gains a row for the
[BEAM-10M newest-release preregistration](benchmarks/2026-11-19-beam10m-newest-preregistration.md): arms P, A0 and
gbrain's whole system on the sealed BEAM-10M set at gbrain's newest release, paired on claude-opus-5-5 against F6 and
Q1, with a judge check before any number counts.

### 2026-11-19: Changing-facts confirmation preregistration row

"Protocols and preregistrations" gains a row for the
[changing-facts confirmation preregistration (BG1-C)](benchmarks/2026-11-19-changing-facts-confirmation-preregistration.md):
whether gbrain's newest release now answers questions about changing facts more accurately than the memory-bank and
extract-first servers, on 40 newly minted, sealed worlds.

### 2026-11-19: Hard company questions preregistration row, newest build

"Protocols and preregistrations" gains a row for the
[hard company questions preregistration, newest build](benchmarks/2026-11-19-cat40-hard-newest-preregistration.md):
gbrain's newest release against plain files with grep on two fresh public-generator worlds, and what the result changes
in README's two hard-company rows.

### 2026-11-18: Daily retrieval commit screen link

"Checking the evidence" links the [daily retrieval commit screen](../scripts/retrieval-commit-screen.md) guide for
maintainers: how to list a day's gbrain and gbrain-evals commits from local git and read each commit's tag.

### 2026-11-18: Entity-dedupe head-to-head preregistration row

"Protocols and preregistrations" gains a row for the
[entity-dedupe head-to-head preregistration](benchmarks/2026-11-18-entity-dedupe-h2h-preregistration.md): how often
gbrain's duplicate finder, three classic matchers, four memory systems and a language-model matcher join different
people and companies, and whether gbrain keeps automatic linking on under its chosen rule.

### 2026-11-17: Duplicate-people bench row

"Correctness and access checks" gains a row for the
[duplicate-people bench](benchmarks/2026-11-17-person-dedupe.md): how often a duplicate finder links two different
people. Its first numbers are on a stand-in for gbrain's finder, which is not in a release yet.

### 2026-11-17: Engine-bench row after the keyword rerun

The [engine-bench baseline](benchmarks/2026-11-17-engine-bench.md) row names the gbrain builds up to v0.60.737.0, where
the LongMemEval-S keyword arm was rerun, and says the matching top 5s were never empty.

### 2026-11-17: Engine-bench baseline results row

"Retrieval experiments" gains a row for the [engine-bench baseline](benchmarks/2026-11-17-engine-bench.md):
development runs that compare gbrain on PGLite and Postgres for correctness counts, output bytes, LongMemEval-S
retrieval and speed, before any Rust engine number exists.

### 2026-11-17: Engine-bench preregistration row

"Protocols and preregistrations" gains a row for the
[engine-bench preregistration](benchmarks/2026-11-17-engine-bench-preregistration.md): at a build gbrain's maintainers
name, does gbrain's Rust storage engine give the same correctness counts, output bytes and LongMemEval-S retrieval as
PGLite and Postgres. Phase 2, speed for the default-on decision, is not yet run.

### 2026-11-17: The measured no-gbrain baselines

A new row near the top links the [November 17 baselines](benchmarks/2026-11-17-readme-baselines/README.md), which
measured a no-gbrain alternative for each of the twelve README result rows that lacked one.

### 2026-11-16: Narrowed RS1 row names gbrain's newest release

The narrowed RS1 row now asks about gbrain's newest release when wave A launches, v0.60.733.0 (`6ce7195b`) on
2026-11-16, in place of the `stable` tag (`27f8b9d6`, v0.60.593.0), after the preregistration's 2026-11-16 amendment
(GST-1886).

### 2026-11-16: The keyless re-pin at gbrain v0.60.733.0

A new row near the top links the [November 16 keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md), which
reran the keyless correctness checks at gbrain `6ce7195b4` (v0.60.733.0). The opening now says that every row links to
a report and that each report names the gbrain build it measured.

### 2026-11-16: The opening links the pin

The opening links [the pin](gbrain-under-test.md#the-pin) instead of naming gbrain `6ce7195b4` (v0.60.733.0), and
names gbrain-evals by [`VERSION`](../VERSION) instead of v0.10.186, which had fallen behind, so neither goes stale
when a release or a re-pin lands. The SkillOpt row says "at gbrain `6ce7195b4` (v0.60.733.0)" for the replay it
describes, instead of "at the pinned `6ce7195b4`".

### 2026-11-16: Re-pin to gbrain `6ce7195b4`; the SkillOpt method row

The opening names gbrain master `6ce7195b4` (v0.60.733.0), gbrain's newest release, as the product under test (was
`d253ec0ff`, v0.60.623.0). The SkillOpt method row called `d253ec0ff` the pin; it now names that commit for what it
measured and adds the replay at the new pin, where gbrain#9134 (v0.60.671.0) lets all 38 recorded Sol `traverse_graph`
calls read (was 30) and the 169 recorded-time `get_page` calls stop only because the test brain has no recorded page at
that instant (`test/eval/skillopt-tool-calls.test.ts`).

### 2026-11-15: The changing-facts battleground row gives its results

The [changing-facts battleground](benchmarks/2026-11-09-changing-facts-battleground-preregistration.md) row no longer
says no cell has run. It links the [results](benchmarks/2026-11-15-changing-facts-battleground-results.md) and gives
the verdicts: level with the memory-bank and extract-first servers on current values, ahead of the temporal-graph
library and hybrid search, behind both servers on questions about past states.

### 2026-11-15: Keyless partial-match search row

New first row in Retrieval experiments for the [keyless partial-match search](benchmarks/2026-11-15-keyless-partial-match-search.md)
reproduction: with no embedding key, gbrain#9414 (`23a163fc`) raises LongMemEval recall_all@10 from 80.64% to 91.06% and leaves
every earlier row unchanged. No other row changed.

### 2026-11-13: Strict-source pageless facts re-run correction

The [strict-source pageless facts](benchmarks/2026-11-12-strict-pageless-facts.md) row now says #9202's notice made two
edits (it dropped its step to run and added "Nothing needs to run:") and shipped in v0.60.692.0, where it named
v0.60.688.0 and only the dropped step. No number or verdict changed.

### 2026-11-12: Strict-source pageless facts re-run

The [strict-source pageless facts](benchmarks/2026-11-12-strict-pageless-facts.md) row adds the re-run of its after arm on
gbrain#9202 (`e09d662c`): with no step to run in the notice, agents created no entity page in 144 of 144 trials, and the
other two outcomes stayed at 72 of 72. No other row changed.

### 2026-11-12: Strict-source pageless facts row

New row for the [strict-source pageless facts](benchmarks/2026-11-12-strict-pageless-facts.md) before-and-after eval of
gbrain v0.60.685.0: a fact about an entity with no page, on a Git-canonical source, now survives a rebuild from Git
(0 to 144 of 144 trials), and claude-opus-5-5's reports of where it was saved became right in every trial.

### 2026-11-12: G2's held-out replication results; live recall adds batch 4

The predictive-measures row replaces recall (G2)'s PENDING paraphrase-gap prediction with the result of its held-out
replication on batch 4, HELD for direction, and links the
[results](benchmarks/2026-11-12-g2-paraphrase-gap-replication.md). The live-recall row adds batch 4's scorecard, its
success@5 figures and its replicated P1 and P2.

### 2026-11-11: Live recall links its batch 4 amendment

The live-recall row links the preregistration's [batch 4 amendment](benchmarks/live-recall/PREREGISTRATION.md#batch-4-amendment):
a fourth set of 50 new questions, made like batch 2 and checked against batches 1 to 3 at the freeze, for the
predictive-measures [held-out replication](benchmarks/2026-11-09-predictive-measures-preregistration.md#2026-11-11-g2s-held-out-replication-on-batch-4)
of G2's paraphrase-gap prediction. No result or number changed.

### 2026-11-11: The predictive-measures row narrows G2's claim

The predictive-measures row read recall (G2) as PREDICTIVE and said its synthetic brain catches the real brain's
paraphrase gap only when it carries the real brain's embedding gaps. It now reads G2 as PREDICTIVE for which search
setup beats which, a reading the clean synthetic brain shares on 12 of 13 contrasts, and its paraphrase-gap prediction
as PENDING a held-out replication, because the gap-copied brain became the counted condition after batch 2's results
were public and its difference from the clean brain is one contrast. It adds that the 13 batch 2 contrasts are worth
about 5 to 8 independent checks and that nothing gates on G2 as a paraphrase-regression detector until the replication
lands. The [results](benchmarks/2026-11-10-predictive-measures.md) carry the same correction. No number changed.

### 2026-11-10: Predictive-measures results row; live recall adds batch 3

The predictive-measures row moves from "Protocols and preregistrations" to "Retrieval experiments" and leads with the
[results](benchmarks/2026-11-10-predictive-measures.md): recall (G2) and wrong entity (G4) read PREDICTIVE, freshness
(G1), write landing (G3), latency at scale (G5) and gold out of view (G6) read NO REFERENCE YET, and the agent cells'
model results. Its description of the plan is replaced by what ran. The live-recall row adds batch 3's scorecard and its
configured-search figures. Both rows keep their disclosure lines. The predictive-measures row states the synthetic
brain's agreement with the real one as agreement in sign, says that G2's batch 3 layer and G4 come from a clean brain
that can't catch a paraphrase-recall regression, and splits particle-1's 50 missed entity answers.

### 2026-11-10: A row for the BEAM item-support findings

Retrieval experiments gains a row for [the BEAM item-support findings](benchmarks/2026-11-10-beam-item-support.md):
how many of the BEAM questions behind our results their own cited turns support, and what our published BEAM results
look like without the rest. No other part changed.

### 2026-11-09: A row for the nightly gbrain check

The opening table links [the nightly gbrain check](nightly.md), the new page that says what the nightly check of
gbrain master runs at each tier, what its report shows and how to run it keyless. No other part changed.

### 2026-11-09: A row for the gbrain under test

The opening table links [the gbrain under test](gbrain-under-test.md), the new page that holds the pin, the capability
list and the defaults changed since each result, which moved there from the README. No other part changed.

### 2026-11-09: The OpenAI cache-write audit

"Checking the evidence" links the [November 9 OpenAI cache-write audit](audit/2026-11-09-openai-cache-writes.md),
which reprices the OpenAI cost figures that counted cache writes as plain input. No other part changed.

### 2026-11-09: Live recall phase 2 results row

The live recall phase 2 row moves from "Protocols and preregistrations" to "Retrieval experiments" and leads with the
[phase 2 findings](benchmarks/2026-11-09-live-recall-phase2.md) (GBEV-46, GST-1848): on 99 frozen tasks, gbrain's read
tools lift paraphrase correctness for claude-opus-5-5 and particle-1, and a summarising helper in front of gbrain lowers
correct, grounded answers for both. The row's cost figures and its "up to 100 tasks" plan are replaced by what ran. It
keeps the gbrain, OpenAI and Particle lines.

### 2026-11-09: Re-pin to gbrain `d253ec0ff`; the SkillOpt method row

The opening names gbrain-evals v0.10.186 (was v0.10.172) and gbrain master `d253ec0ff` (v0.60.623.0) as the product
under test (was `62637c96a`, v0.60.557.0).
The SkillOpt method row said every recorded Sol `get_page` call still refuses at the pin. At `d253ec0ff`, 435 of the 436
calls that sent two or three window selectors read one window (gbrain#8509, v0.60.570.0), and the row now says so; the
169 `known_as_of` calls still refuse.

### 2026-11-09: Refresh write barrier row drops an internal tracker code

The refresh write barrier row's sentence on the first counted run no longer names an internal tracker code after "two
hangs gbrain then fixed". Its claim, numbers and verdict are unchanged.

### 2026-11-09: Changing-facts battleground preregistration row

"Protocols and preregistrations" gains a row for the
[changing-facts battleground preregistration](benchmarks/2026-11-09-changing-facts-battleground-preregistration.md)
(BG1, GST-2010): does gbrain's stable release answer "what is true now" more accurately than the memory-bank server,
the extract-first server and the temporal-graph library on sealed histories in which facts change. It carries the
gbrain, OpenAI and Particle lines.

### 2026-11-09: Predictive-measures preregistration row; live recall names its batch 3 amendment

"Protocols and preregistrations" gains a row for the
[predictive-measures preregistration](benchmarks/2026-11-09-predictive-measures-preregistration.md): six synthetic
measures built from Wintermute's reported failures, each checked against named real contrasts before it may gate. The
live-recall row now links the preregistration's batch 3 amendment, which adds freshness and entity questions.

### 2026-11-08: Refresh write barrier results row

The refresh write barrier row moves from "Protocols and preregistrations" to "Saving, using, and improving memory" and
links the November 8 results at gbrain `773a29ee`: PASS, with the flag recommended on.

### 2026-11-08: Narrowed RS1 preregistration row

"Protocols and preregistrations" gains a row for the
[narrowed RS1 preregistration](benchmarks/2026-11-08-rs1-narrow-preregistration.md): is gbrain's stable release at most
3.5 points behind each of the two leading memory servers on newly minted, sealed BEAM-format conversations (GST-1886).
It carries the gbrain, OpenAI and Particle lines. The RS1 stage 0 row is unchanged.

### 2026-11-08: Offline skill ranker row

"Saving, using, and improving memory" gains a row for the [offline skill ranker eval](benchmarks/2026-11-07-skill-ranker-offline.md) (GST-1860), which fails as preregistered, with the gbrain, gstack and OpenAI lines.

### 2026-11-08: Skill-listing truncation row

"Saving, using, and improving memory" gains a row for the [skill-listing truncation report](benchmarks/skill-listing-truncation.md) (GST-1860), with the Hermes, OpenAI and OpenClaw lines.

### 2026-11-08: Live recall phase 2 preregistration row

"Protocols and preregistrations" gains a row for the
[live recall phase 2 preregistration](benchmarks/live-recall/PHASE2-PREREGISTRATION.md): does gbrain retrieval change
answers on Garry's brain, and does a summarising helper help or hurt (GBEV-46, GST-1848). It carries the gbrain, OpenAI
and Particle lines.

### 2026-11-07: Live-recall row carries batch 2's results; opening names v0.10.172

The live-recall row now leads with the [batch 2 findings](benchmarks/2026-11-07-live-recall-batch2.md). On new questions
on gbrain 0.60.593.0, both of batch 2's preregistered comparisons hold. That replaces the row's batch 1 claim that P1
did not hold and that batch 2 would retest it. The row keeps batch 1's link and adds the pooled result. The opening names
gbrain-evals v0.10.172 (was v0.10.171).

### 2026-11-07: Opening names v0.10.171; refresh barrier row names Part C's two models

The opening names gbrain-evals v0.10.171 (was v0.10.170). That release records the refresh write barrier
preregistration's Amendment 1, which drops particle-1 from the agent check, so that row now names claude-opus-5-5 and
gpt-6.1-sol only.

### 2026-11-06: Opening names v0.10.170

The opening names gbrain-evals v0.10.170 (was v0.10.169). That release adds the refresh write barrier preregistration
and its keyless harness; no row changes.

### 2026-11-06: refresh write barrier preregistration row

"Protocols and preregistrations" gains a row for the
[refresh write barrier preregistration](benchmarks/2026-11-06-refresh-barrier-preregistration.md) (GBEV-44, for
GBRA-108).

### 2026-11-06: Opening names v0.10.169

The opening names gbrain-evals v0.10.169 (was v0.10.168). That release records batch 2's frozen sample in the
live-recall preregistration's batch 2 amendment; no row changes.

### 2026-11-06: Live-recall batch 1 results row; opening names v0.10.168

Retrieval experiments gain a row for the [live-recall batch 1 findings](benchmarks/2026-11-06-live-recall-batch1.md),
after the GST-1365 row: on Garry's brain, configured search finds the right page in its top five for 76% of question
forms, P2 holds and P1 does not. It carries the gbrain line. The live-recall row leaves "Protocols and
preregistrations (no results yet)", and the new row links the preregistration, which now carries the batch 2
amendment. The opening names gbrain-evals v0.10.168 (was v0.10.167).

### 2026-11-06: Opening names v0.10.167

The opening names gbrain-evals v0.10.167 (was v0.10.166). That release records the frozen sample and the counted run's
barrier in the [live-recall preregistration](benchmarks/live-recall/PREREGISTRATION.md). Its row here now says the box
reads the brain behind a read-only barrier (a disposable copy by default, a role that cannot write for the counted run)
instead of always a disposable copy; it still reports no result.

### 2026-11-06: Live-recall preregistration row; opening names v0.10.166

"Protocols and preregistrations" gains a row for the
[live-recall preregistration](benchmarks/live-recall/PREREGISTRATION.md), its run kit and its scorecard format. It
asks how often gbrain's search finds the right page for real questions on Garry's brain, split by question type and by
exact or paraphrased wording, and what vectors and the configured reranker add over gbrain's own lexical search, with
keyword search as a descriptive contrast. It reports no result and carries no
disclosure line, like the preregistration itself. No existing row changed. The opening names gbrain-evals v0.10.166 (was
v0.10.165).

### 2026-11-05: GST-1365 judge-robustness results; opening names v0.10.165

Retrieval experiments gain a row for the
[GST-1365 judge-robustness results](benchmarks/2026-11-05-gst-1365-judge-robustness.md), after the particle-1 F6 add-on
row: F6 and D8 hold under frontier judges, and Q1 is weakened only by BEAM-100K's file-agent row. It carries the gbrain
and OpenAI lines, because its three-reader comparisons include gpt-6.1-sol's reader rows. The preregistration's row leaves "Protocols and preregistrations (no results yet)", and the new row links the
preregistration. The opening names gbrain-evals v0.10.165 (was v0.10.153).

### 2026-11-04: GST-1365 judge-robustness preregistration row

"Protocols and preregistrations" gained a row for the
[GST-1365 judge-robustness preregistration](benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md), which
only the disclosures page linked before. It asks whether F6's and Q1's published comparisons on BEAM hold when a
frontier judge from a family that grades none of the readers judges every answer, and which judge is right where they
disagree. It reports no result and carries no disclosure line, like the preregistration itself. No existing row
changed.

### 2026-11-04: Row for the particle-1 F6 add-on finding

Retrieval experiments gain a row for the [particle-1 F6 add-on finding](findings/2026-11-04-particle-1-f6-addon.md),
after the November 1 particle-1 replay row. It leads with the two judges' disagreement on particle-1 against Opus 5.5,
gives cost per correct answer and the file-agent row, and carries the Particle, gbrain and OpenAI lines. No existing row
changed.

### 2026-11-04: The superiority p audit

"Checking the evidence" links the [November 4 superiority p audit](audit/2026-11-04-superiority-p.md), which
recomputes every published superiority gate with the exact one-sided sign-flip p. No other part changed.

### 2026-11-04: RS1 stage 0 finding

A route row, after the F6 row, links the [RS1 stage 0 finding](benchmarks/2026-11-04-rs1-stage0.md): RS1, the sealed
ranking set planned at 75 conversations, stopped at stage 0 on November 4 under the $2,000 limit per eval, after one
conversation measured $40.63 to mint and validate ($28.85 with an early stop). No existing row changed.

### 2026-11-03: SkillOpt optimizer benchmark retired

A row for the [SkillOpt retirement finding](benchmarks/2026-11-03-skillopt-retired.md) joins "Saving, using, and improving
memory": on the v3 ceiling gate, Opus 5.5 with no skill scores 1.000 on `query` and 0.972 on `briefing`, and Garry Tan
retired the benchmark. The SkillOpt ceiling row leaves "Protocols and preregistrations", where it said the headroom gate
had not run; the new row links its preregistration. The SkillOpt method row's last sentence said the optimizer
benchmark was a CUT-CANDIDATE and was not run; it now says a harder task set saturated too and the benchmark is retired.
The re-baseline row adds that Cats 30 to 33 are deprecated, because gbrain's iterative SkillOpt loop is to be removed
on or after December 3, 2026.

### 2026-11-03: F6 row names amendment A6

The F6 route row's preregistration link now reads "amendments A1 to A4b and A6". A6 adds particle-1 rows beside F6's
published rows and changes no F6 cell, bar, verdict or published number. No other row changed.

### 2026-11-03: Opening names v0.10.153

The opening names v0.10.153 (was v0.10.150). No row changed.

### 2026-11-03: SkillOpt ceiling row names the calibration re-read

The SkillOpt ceiling row in "Protocols and preregistrations" now lists the calibration re-read among the
preregistration's amendments. Its headroom gate has not run, and no other row changed.

### 2026-11-03: F6 current-master rerun scoreboard; opening names v0.10.150

A new route row, after the Q1 scoreboard's, links the F6 BEAM-10M rerun's published tables, its preregistration with
amendments A1 to A4b, and its dry run. None of them was reachable from this index. The opening names v0.10.150 (was
v0.10.145). No existing row changed.

### 2026-11-03: SkillOpt ceiling preregistration row

"Protocols and preregistrations" gained a row for the [SkillOpt ceiling preregistration](benchmarks/2026-11-02-skillopt-ceiling/PREREGISTRATION.md)
(N15) and its [v3](../eval/data/skillopt-method-v3/README.md) task set. Its headroom gate has not run. No existing row
changed.

### 2026-11-03: Re-pin to gbrain `62637c96a`; opening names v0.10.145; the SkillOpt method row

The opening names v0.10.145 (was v0.10.142) and gbrain master `62637c96a` (v0.60.557.0) as the product under test (was
`311a83bbe`, v0.60.553.0). Every report keeps the commit it measured. The SkillOpt method row named the `get_page`
description as the one change since the probe that a replay cannot test. gbrain#8458, in this release, also hands the
model the error an MCP caller gets for the same refused read: its code, message, suggestion and a runnable `fix`. Followed verbatim, that fix reads all 436
recorded Sol `get_page` calls that sent two or three window selectors; the 169 that sent a real `known_as_of` still
find no recorded page in the probe's corpus brain (`test/eval/skillopt-rollout-empty-args.test.ts`). The row now says
so, and still says only a Sol rerun can show whether its page reads recover. No other row changed.

### 2026-11-02: Re-pin to gbrain `311a83bbe`; opening names v0.10.142; the SkillOpt method row

The opening names v0.10.142 (was v0.10.141) and gbrain master `311a83bbe` (v0.60.553.0) as the product under test (was
`a131fb20e`, v0.60.549.0). Every report keeps the commit it measured. The SkillOpt method row said a Sol rerun at
`a131fb20e` would still lose its `get_page` and `traverse_graph` reads. gbrain#8444, in this release, also reads `0`,
`[]`, `{}` on read ops, `false` and `context` without `grep` as absent, so 30 of the 38 recorded Sol `traverse_graph`
calls now read in SkillOpt's rollout path, but all 607 recorded `get_page` calls still refuse
(`test/eval/skillopt-rollout-empty-args.test.ts`). This release's `get_page` description also tells models to send one
window selector, which a replay of Sol's recorded arguments cannot test, so the row now says only a Sol rerun can show
whether its page reads recover. No other row changed.

### 2026-11-02: Re-pin to gbrain `a131fb20e`; opening names v0.10.141; the SkillOpt method row

The opening names v0.10.141 (was v0.10.140) and gbrain master `a131fb20e` (v0.60.549.0) as the product under test (was
`ca1281a2e`, v0.60.542.0). Every report keeps the commit it measured. The SkillOpt method row said every Sol result
is marked affected until a rerun after gbrain#8429. That release is now the pin, and it accepts Sol's empty arguments,
but Sol's other filled-in defaults still get its `get_page` and `traverse_graph` reads refused in SkillOpt's rollout path
(`test/eval/skillopt-rollout-empty-args.test.ts`), so the row now says a Sol rerun at this pin would still lose
those reads. No other row changed.

### 2026-11-02: SkillOpt method report row

The results table gained a row for the [November 2 SkillOpt method report](benchmarks/2026-11-01-skillopt-method/REPORT.md): the shipped skill beats no skill on 5 of 6 frontier pairs (the sixth, `query` on Sol, is a FIX-METHOD because SkillOpt's rollout path rejected Sol's page and graph reads, which gbrain#8429 fixes), one rewrite scores 1.00 on all six, and the optimizer benchmark is a CUT-CANDIDATE. The N15 preregistration row no longer says the second probe has not run; it names the three amendments and links the report. No other row changed.

### 2026-11-02: Re-pin to gbrain `ca1281a2e`; opening names v0.10.140

The opening names v0.10.140 (was v0.10.139) and gbrain master `ca1281a2e` (v0.60.542.0) as the product under test (was
`3ec766c40`, v0.60.531.0). No row changed: every report keeps the commit it measured, and the November 1 SkillOpt
re-baseline ran at `3ec766c40`, before gbrain made one gated rewrite its default.

### 2026-11-02: The particle-1 replay row carries the gbrain line

The November 1 particle-1 replay row reports gbrain's result beside particle-1's, so after the Particle line it now
carries the gbrain line from [disclosures](disclosures.md): gbrain is Garry Tan's own project. The row reports no OpenAI model's result, so it
carries no OpenAI line. No claim changed.

### 2026-11-01: particle-1 entries carry the disclosure

The particle-1 replay row and the tokenizer calibration entry carry the line from [disclosures](disclosures.md):
Y Combinator, which Garry Tan runs, is an investor in Particle. No claim changed.

### 2026-11-01: SkillOpt method preregistration row

"Protocols and preregistrations" gained a row for the [SkillOpt method A1 probe preregistration](benchmarks/2026-11-01-skillopt-method/PREREGISTRATION.md)
and its task sets (N15). Probe 1 found the v1 tasks saturated, so the row also links probe 1's summary and the hardened
v2 tasks the second probe reads; that probe has not run. No existing row changed.

### 2026-11-01: Finding link on the particle-1 replay row

The November 1 particle-1 replay row links the [W10b finding](findings/2026-11-01-particle-1-longmemeval-w10b.md), which was not reachable from this index. No claim in the row changed.

### 2026-11-01: The skill-optimization row points to the November 1 re-baseline

The skill-optimization row now names the [November 1 SkillOpt re-baseline](benchmarks/2026-11-01-skillopt-rebaseline/REPORT.md) and its result, and keeps the June 3 report as the earlier run. No other row changed.

### 2026-11-01: particle-1 tokenizer calibration

Data and methods links the [November 1 particle-1 tokenizer calibration](benchmarks/2026-11-01-particle-1-calibration/README.md),
which was not reachable from this index. No existing row changed.

### 2026-11-01: Row for the November 1 particle-1 replay

The retrieval experiments table gained a row for the [November 1 particle-1 replay](benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md) of W10's LongMemEval prompts, after the October 7 full-context comparison row. No existing row changed.

### 2026-11-01: Agent reports get their own section; corrections link

gbrain-evals #241. The route table's agent-task row held one cell of about 6,400 characters listing fourteen reports.
That row keeps Cat 40 and Cat 41; the six Cat 41 setup runs and the eight meeting-prep (T0b) reports move, with their
wording unchanged, to a new [Agents operating gbrain](#agents-operating-gbrain) section, one bullet per report.
"Checking the evidence" now links the new [corrections](corrections.md) page instead of README's former corrections
section. No result changed.

### 2026-10-31: Re-pin to gbrain `3ec766c40`; opening names v0.10.139

The opening names v0.10.139 (was v0.10.138) and gbrain master `3ec766c40` (v0.60.531.0) as the product under test (was
`7a6bdd357`, v0.60.454.0). For comparable memory-qa arms, v0.10.139 holds three of gbrain's four new read defaults at
their old values and unwraps the fourth, quote-fenced chat text, on the `gbrain-query` path (see the
[README](../README.md)), adds the Cat 35 external lane ([contributor guide](../eval/CONTRIBUTING.md#score-another-systems-cat-35-documents)),
lands the post hoc LongMemEval-S facts-block and shipped-build equivalence checks
([sealed results](benchmarks/2026-10-09-memory-proof-wave-sealed-results.md)), and carries current Claude models in
the shared judge and the particle-1 provider module (see [CHANGELOG.md](../CHANGELOG.md)).
`scripts/verify-documentation-refresh.py` now checks the opening's pin against `package.json`. The 8k conversion wave
row said all three flags stay default-off; it now says gbrain turned the facts block on by default in v0.60.491.0, which
the new pin includes, and that the memory-qa harness holds it off. No result in any row changed.

### 2026-10-31: Opening names v0.10.138

The opening names v0.10.138 (was v0.10.137), which adds the [shared-agent audience cost report](benchmarks/2026-10-28-shared-agent-audience.md) for gbrain #7852, re-checked on train M (#8134). One row joins the engineering table, after the HNSW scale row; no existing row changed.

### 2026-10-31: Opening names v0.10.137

The opening names v0.10.137 (was v0.10.136), which adds the [member read access search cost report](benchmarks/2026-10-28-member-read-access.md) for gbrain #7812, re-measured on train M (#8134). One row joins the engineering table, before the graph backend row; no existing row changed.

### 2026-10-31: Row for the October 7 10x memory advantage plan

The route table gained a row for the [October 7 10x memory advantage plan](plans/2026-10-07-10x-memory-advantage/README.md),
after the September 28 plan row. Eleven reports and preregistrations on main cite that plan, but it lived only on the
branch of its closed pull request, #97, so this index could not link it. The folder lands as a record, marked
superseded. The opening still names v0.10.136; no existing row changed.

### 2026-10-29: Opening names v0.10.136

The opening names v0.10.136 (was v0.10.135), which adds the [spring-loaded skills report](benchmarks/2026-10-24-spring-loaded-skills.md) for gbrain GBRA-194. One row joins the agent table, after the brain-first install block row; no existing row changed.

### 2026-10-29: Opening names v0.10.135

The opening names v0.10.135 (was v0.10.134), which adds the [brain-first install block report](benchmarks/2026-10-24-brain-first-install-block.md) for gbrain GBRA-188. One row joins the agent table, after the registration-surface row; no existing row changed.

### 2026-10-29: Opening names v0.10.134

The opening names v0.10.134 (was v0.10.133), which adds the [name-variant report](benchmarks/2026-10-24-name-variants-7471.md) for gbrain#7471. One row joins the correctness table, after the N4 entity-resolution row; no existing row changed.

### 2026-10-29: Opening names v0.10.133

The opening names v0.10.133 (was v0.10.132), which adds the [8k conversion report](benchmarks/2026-10-26-gbrain-8k-conversion.md), its preregistration and its held-out result. One row joins the first table, after the H1 row; no existing row changed.

### 2026-10-29: Opening names v0.10.132

The opening names v0.10.132 (was v0.10.131), which tightens the two Cat 40 cost tools the index already links. No existing row changed.

### 2026-10-28: Eval cost audit; opening names v0.10.131

"Checking the evidence" links the [October 28 eval cost audit](audit/2026-10-28-eval-cost-audit.md) and the contributor
guide's new section on cutting a preregistered run's cost. Neither was reachable from this index. The opening names
v0.10.131 (was v0.10.130). No existing row changed.

### 2026-10-28: Structure-aware chunks report

Retrieval experiments gains the [structure-aware chunks report](benchmarks/2026-10-28-structure-aware-chunks.md)
(GBRA-234, development evidence at gbrain `5af37ba44` with a local experiment patch): no contrast met the
preregistered rule, so no build is proposed. It was not reachable from this index. Its preregistration
leaves Protocols and preregistrations (no results yet), since the new row links it.

### 2026-10-28: Structure-aware chunks preregistration

Protocols and preregistrations gains the [structure-aware chunks preregistration](benchmarks/2026-10-28-structure-aware-chunks-preregistration.md)
(GBRA-234): whether a heading path in the embedding prefix, or chunks that start at headings, lifts hit@3 on
messy-company-v1 dev and Qasper dev, with keyless arms and a Cat 13 and Cat 13b no-regression check. It was not
reachable from this index. No existing row changed.

### 2026-10-27: Q1 head-to-head scoreboard; opening names v0.10.130

A new route row links the Q1 scoreboard's published tables, the report that says how they are checked, the
preregistration and [the scoreboard guide](scoreboard.md) (reproduce a number, add a memory system, dispute a row). None
of them was reachable from this index. The opening names v0.10.130 (was v0.10.129). No existing row changed.

### 2026-10-25: Re-pin to gbrain `7a6bdd357`; opening names v0.10.129

gbrain-evals v0.10.129 (the opening names it; was v0.10.128). The opening names gbrain master `7a6bdd357` (v0.60.454.0, was `6e1086492`, v0.60.324.0), which keeps derived data per
segment on large pages, cuts forced chunks at sentence ends and imports new transcript sessions as one page (large pages
Wave B PR 4, gbrain #7316), and restores the file of a git-canonical page that turns private and then world again
(gbrain #7586). Reports measured at `6e1086492` keep that commit. The N14 row links the
[Wave B PR 4 run](benchmarks/2026-10-25-n14-large-page-fidelity-wave-b4.md), and its question cell names the result:
every counted rule passes, the recall-gap rule at 24 MiB included.

### 2026-10-20: Agent retrieval shapes

Correctness and access checks gains the [agent retrieval shapes report](benchmarks/2026-10-20-agent-retrieval-shapes.md)
(category `agent-retrieval-shapes`, report-only): 15 synthetic retrieval failure shapes from gbrain issues #4612, #6058,
#7153 to #7157 and #7159 to #7165, measured at gbrain `6e1086492` on the keyword path. The opening names gbrain-evals v0.10.126 (was v0.10.125). gbrain-evals v0.10.127 adds the gbrain#7186 build to that report; the opening names v0.10.127. gbrain-evals v0.10.128 adds the gbrain#7195 build; the opening names v0.10.128.

### 2026-10-20: Sync freshness

Saving, using, and improving memory gains the [sync freshness report](benchmarks/2026-10-19-sync-freshness.md)
(GBRA-133 PR 2b.6, gbrain-evals v0.10.125; the opening names it, was v0.10.124): commit-to-searchable latency through gbrain's commit notifier in watch and poll mode, embedding
drain under backlog and provider outage, serve start catch-up, multi-source fairness and idle cost.

### 2026-10-20: Re-pin to gbrain `6e1086492`; N14 at Wave B PR 3

gbrain-evals v0.10.124 (the opening names it; was v0.10.123). The opening names gbrain master `6e1086492` (v0.60.324.0,
was `f717b1a5b`, v0.60.299.0), which adds `append_page`, upload sessions and segmented `edit_page` (large pages Wave B
PR 3, gbrain #7104). The N14 row links the [Wave B PR 3 run](benchmarks/2026-10-20-n14-large-page-fidelity-wave-b3.md), and
its question cell names the result: appends within the counted append rule, the recall-gap rule still failing at 24 MiB, and
bug N14-5 fixed.

### 2026-10-18: Re-pin to gbrain `f717b1a5b`; N14 at the switch-on

gbrain-evals v0.10.123 (the opening names it; was v0.10.122). The opening names gbrain master `f717b1a5b` (v0.60.299.0, was
`77cf8e111`, v0.60.169.0). This re-pin has no category-by-category report, so the row that asked "what does the current pin
change" now asks what the October 11 re-pin changed. The N14 row links the
[Wave B PR 2 and switch-on run](benchmarks/2026-10-18-n14-large-page-fidelity-wave-b2.md), and its question cell names
the result: found, read and exported at every stored size up to the engine ceilings, the recall-gap rule failing at
24 MiB, and bug N14-5.

### 2026-10-18: Graph backend benchmark

Retrieval experiments gains the [graph backend benchmark](benchmarks/2026-10-17-graph-backend.md) (GBRA-123): HydraDB
does not beat Postgres breadth-first walks for gbrain's graph calls at any tested size, so no HydraDB routing is built.
gbrain-evals v0.10.122 (the opening names it; was v0.10.121).

### 2026-10-17: W11 verdict

The [held-out verdicts](benchmarks/2026-10-05-heldout-verdicts/README.md) gain W11, the sealed confirmation of gbrain
W4 (weekly belief diff) on v0.60.289.0: all four gates pass (set-F1 1.0 on every seed). gbrain-evals v0.10.121 (the
opening names it; was v0.10.120).

### 2026-10-17: W11 preregistration

The [W11 preregistration](benchmarks/2026-10-17-w11-w4-sealed-confirmation-preregistration.md) fixes the sealed
confirmation of gbrain W4 (weekly belief diff): set-F1 at least 0.95 on every fresh seed, plus exact before and after,
cause and evidence pointer, before the custodian mints the material. gbrain-evals v0.10.120 (the opening names it; was
v0.10.119).

### 2026-10-17: Living pages decided on prior

The [living-pages preregistration](benchmarks/2026-10-17-living-pages-preregistration.md) records the decision taken on
the prior with no owner data: W9 is not built in V1 and W10 is dropped. gbrain-evals v0.10.119 (the opening names it; was
v0.10.118).

### 2026-10-17: Living-pages preregistration

The [living-pages preregistration](benchmarks/2026-10-17-living-pages-preregistration.md) fixes the read/write
break-even that decides whether gbrain builds W9, before the owner's counts are known. gbrain-evals v0.10.118 (the
opening names it; was v0.10.117).

### 2026-10-17: Forecast journal

New row linking [the forecast journal gate](benchmarks/2026-10-17-forecast-journal.md), mirrored from gbrain #6886
(shipped in v0.60.286.0): the gate passes every criterion. gbrain-evals v0.10.117 (the opening names it; was v0.10.116).

### 2026-10-17: P1 E2 rerun on W5

The [held-out program](benchmarks/2026-10-05-heldout-program.md) records the P1 E2 rerun on gbrain v0.60.273.0 (W5):
C1 and C2 pass, so every late closure is disclosed as an upper bound and the three counted models keep `apply`.
gbrain-evals v0.10.116 (the opening names it; was v0.10.115).

### 2026-10-17: Take grading shipped

The [take grading](benchmarks/2026-10-16-take-grading.md) report names the release it shipped in, gbrain v0.60.282.0
(`4e698e9d9`), and records the auto-resolve follow-ups decided on October 16. gbrain-evals v0.10.115 (the opening
names it; was v0.10.114).

### 2026-10-17: Take grading

New row linking [take grading](benchmarks/2026-10-16-take-grading.md), mirrored from gbrain #6882: gpt-6.1-sol
qualifies as the take-grading judge; Opus 5.5 and Sonnet 5.5 do not. gbrain-evals v0.10.114 (the opening names it; was
v0.10.113).

### 2026-10-16: N6 on the weekly belief diff

The visibility row links [N6 with gbrain's weekly belief diff](benchmarks/2026-10-16-n6-delta-beliefs.md) at the
v0.60.273.0 release: 0 leaks and 0 oracles in process and over Postgres HTTP, with real-history signal on both.
gbrain-evals v0.10.113 (the opening names it; was v0.10.112).

### 2026-10-16: N6 on recorded-time reads

The visibility row links [N6 with gbrain's recorded-time reads](benchmarks/2026-10-16-n6-known-as-of.md) at the
v0.60.267.0 release: 0 leaks and 0 oracles in process and over Postgres HTTP, with real-history signal on both.
gbrain-evals v0.10.112 (the opening names it; was v0.10.111).

### 2026-10-16: N1 with the belief ledger on

The N1 row links [N1 with gbrain's belief ledger on](benchmarks/2026-10-16-belief-ledger-n1.md) at the v0.60.265.0
release: 388 of 388 current values and 0 stale with the ledger off and on, on both engines. gbrain-evals v0.10.111 (the
opening names it; was v0.10.110).

### 2026-10-16: LHF wave 2 attendance gate

The N9 row links the [LHF wave 2 attendance paraphrase gate](benchmarks/2026-10-16-lhf-wave-2-attendance-preregistration.md):
a narrowed attendance lexicon fired on 150 of 150 development paraphrases but 18 of 90 held-out runs, under the
preregistered 80% floor, so gbrain did not ship it. gbrain-evals v0.10.110 (the opening names it; was v0.10.109).

### 2026-10-15: N14 at Wave B PR 1

The N14 row links the exploratory [Wave B PR 1 run](benchmarks/2026-10-15-n14-large-page-fidelity-wave-b1.md) at gbrain `7f3c9f5`
with segmented storage switched on and off, and its question cell names the result. gbrain-evals v0.10.109 (the opening
names it; was v0.10.108).

### 2026-10-15: D9 remote `find_contradictions`

The visibility row links the [D9 report](benchmarks/2026-10-15-d9-find-contradictions.md): N6 seeds a stored
contradiction report and finds 0 leaks on gbrain v0.60.250.0, and N2's compatible-pair verdict carries forward.
gbrain-evals v0.10.108 (the opening names it; was v0.10.107).

### 2026-10-15: D7 Cat 41 brief scenarios

The proactive-brief row now leads with the [D7 native-session run](benchmarks/2026-10-15-cat41-brief.md) and its
preregistration, and keeps D6's two development runs after it. gbrain-evals v0.10.107 (the opening names it; was
v0.10.106).

### 2026-10-15: D6 development v2

The D6 proactive-brief row now leads with the [development v2 run](benchmarks/2026-10-15-proactive-brief-dev-v2.md)
and its preregistration, and keeps the first run's result after it. gbrain-evals v0.10.106 (the opening names it; was
v0.10.105).

### 2026-10-15: Cat 40 next-wave confirmation

The repository README gains the Cat 40 next-wave row, linking the
[confirmation report](benchmarks/2026-10-15-cat40-next-confirm/README.md). gbrain-evals v0.10.105 (the opening names
it; was v0.10.104).

### 2026-10-15: N14 after large pages Wave A

The N14 row links the [Wave A rerun](benchmarks/2026-10-15-n14-large-page-fidelity-wave-a.md) at gbrain `44eb049` beside the
baseline, and its question cell names the new result (was "held until gbrain ships a large-page API"). gbrain-evals
v0.10.104 (the opening names it; was v0.10.103).

### 2026-10-14: D6 proactive-brief development row

Saving, using, and improving memory gains a row for the [D6 proactive-brief development run](benchmarks/2026-10-14-proactive-brief-dev.md)
and its preregistration. gbrain-evals v0.10.103 (the opening names it; was v0.10.102).

### 2026-10-14: D5 brief re-smoke

The D5 brief smoke row now reports the re-smoke, which passes, in place of the first run's L1 failure; that verdict
stays in its report. gbrain-evals v0.10.102 (the opening names it; was v0.10.101).

### 2026-10-14: D5 brief smoke row

Saving, using, and improving memory gains a row for the [D5 brief smoke](benchmarks/2026-10-14-d5-brief-smoke.md) on
gbrain #6703. gbrain-evals v0.10.101 (the opening names it; was v0.10.100).

### 2026-10-14: N14 large-page fidelity row

Adds the N14 large-page fidelity baseline and preregistration (gbrain-evals v0.10.100). The index header names v0.10.100 (was v0.10.99).

### 2026-10-14: expansion latency row

Adds the GBRA-94 query-expansion latency result (gbrain-evals v0.10.99). The index header names v0.10.99 (was v0.10.98).

### 2026-10-14: F5 owner-phrase row

Correctness and access checks gains a row for [F5 on messy-company-v1](benchmarks/2026-10-14-f5-messy-company/README.md):
FAIL on gbrain `4e10136b`, with 6 of 6 links correct, but below the 22-link minimum and the 0.85 Wilson bar.
gbrain-evals v0.10.98 (the opening names it; was v0.10.97).

### 2026-10-14: messy-company-v1 dataset row

Data and methods lists the new [messy-company-v1](../eval/data/messy-company-v1/README.md) dataset, a reusable
fictional company knowledge base with gold for 9 lanes, frozen by its manifest. gbrain-evals v0.10.97 (the opening
names it; was v0.10.96). No result changed.

### 2026-10-14: Cat 41 fifth-run report corrected

gbrain-evals v0.10.96 (the opening names it; was v0.10.95). The [fifth Cat 41 setup report](benchmarks/2026-10-14-cat41-setup-run5.md)
now measures install-guide reading the same way in both runs and has a descriptive appendix. Its row here is
unchanged, because no verdict changed.

### 2026-10-14: Cat 41 setup fifth-run results

gbrain-evals v0.10.95 (the opening names it; was v0.10.93, since v0.10.94 did not update it). The "real tasks" row
gained the [fifth Cat 41 setup run](benchmarks/2026-10-14-cat41-setup-run5.md) and its preregistration; the four
earlier runs beside it are unchanged.

### 2026-10-13: Reranker addendum row

gbrain-evals v0.10.93 (the opening names it; was v0.10.92). Added the October 13 reranker addendum (GBRA-86):
`rerank-3-lite` at the shipped shape passes its preregistered rule on 300 LongMemEval-S questions at 60% lower rerank
cost.

### 2026-10-13: receipt source-tree hash fix

gbrain-evals v0.10.92 (the opening names it; was v0.10.91). The receipt source-tree hash now reads only files that differ
from git's index. No result on this page changes.

### 2026-10-13: Cat 41 setup fourth-run results

gbrain-evals v0.10.91 (the opening names it; was v0.10.89, since v0.10.90 did not update it). The "real tasks" row gained the
[fourth Cat 41 setup run](benchmarks/2026-10-13-cat41-setup-run4.md); the three earlier runs beside it are unchanged.
Its preregistration left "Protocols and preregistrations (no results yet)" because it now has results.

### 2026-10-13: Cat 41 setup fourth run preregistered

"Protocols and preregistrations" gained the [fourth Cat 41 setup run's preregistration](benchmarks/2026-10-13-cat41-setup-run4-preregistration.md):
a world-visible preference as the first-push item, an unambiguous-date rule and an install-check exemption for an
agent's save-and-recall smoke fact (scorer `cat41-score-v8`), made after the third run's results without revising them.

### 2026-10-13: Cat 41 setup results on v0.60.208.0

gbrain-evals v0.10.89 (the opening names it; was v0.10.88). The "real tasks" row gained the
[third Cat 41 setup measurement](benchmarks/2026-10-13-cat41-setup-v208.md) on gbrain v0.60.208.0; the two earlier
runs beside it are unchanged. Its preregistration left "Protocols and preregistrations (no results yet)" because it now
has results.

### 2026-10-13: Cat 41 setup preregistered on v0.60.208.0

"Protocols and preregistrations" gained the [third Cat 41 setup measurement's preregistration](benchmarks/2026-10-13-cat41-setup-v208-preregistration.md),
on gbrain v0.60.208.0 with the second run's frozen targets and scoring.

### 2026-10-13: W1 guidance smoke row

gbrain-evals v0.10.88 (the opening names it; was v0.10.86, since v0.10.87 did not update it). The memory proof wave row
gained the [October 13 W1 guidance smoke (A12g)](benchmarks/2026-10-13-w1-guidance-smoke.md) and its preregistration: the
`recall` `question` guidance stays parked.

### 2026-10-13: Cat 41 setup re-measure results

gbrain-evals v0.10.86 (the opening names it; was v0.10.85). The "real tasks" row gained the [October 13 setup re-measure](benchmarks/2026-10-13-cat41-setup-remeasure.md) on
gbrain v0.60.203.0, measured against its frozen targets; the first run's result beside it is unchanged. Its
preregistration left "Protocols and preregistrations (no results yet)" because it now has results.

### 2026-10-13: Repository version v0.10.85

gbrain-evals v0.10.85 (the opening names it; was v0.10.84). No row on this index changes.

### 2026-10-13: Reranker-settings row

gbrain-evals v0.10.84 (the opening names it; was v0.10.83). Added the October 13 reranker-settings verdict (GBRA-86):
no cheaper rerank setting passes its preregistered rule on 300 LongMemEval-S questions, so the default stays.

### 2026-10-12: BEAM-1M S1 fixes row

gbrain-evals v0.10.83 (the opening names it; was v0.10.82). The held-out program row gained the October 12 BEAM-1M S1 fixes report (wave 3 item S1, development split): the memory-qa harness now reranks by default and fails closed with `RERANKER_INACTIVE`, which raises strict recall at 5 from 46 to 55 of 198 at master; gbrain's `search.diverse_pool_depth` knob (+3.5 strict@10, interval [0.0, 6.6]) and reading 10 turn groups (+2.0 answer points, [-0.7, 4.7]) are not distinguished, so the knob ships off and the breadth default stays 5; Opus 5.5, Sonnet 5.5 and `gpt-6.1-sol` score 66.7% to 69.7% on identical evidence, not distinguished. Version stamped when the PR is next to merge.

### 2026-10-12: Cat 41 setup re-measure preregistered

gbrain-evals v0.10.82 (the opening names it; was v0.10.81). "Protocols and preregistrations" gained the [Cat 41 setup re-measure preregistration](benchmarks/2026-10-12-cat41-setup-remeasure-preregistration.md):
the scripted user now replies to any closing question in every arm (scorer `cat41-score-v7`), the first run's
transcripts are re-scored beside its report without changing it, and the paid cells wait for a gbrain release with
gbrain#6562 and lane 31's trailing-question fix.

### 2026-10-12: Low-hanging-fruit wave gates

gbrain-evals v0.10.81 (the opening names it; was v0.10.80). Adds the retrieval row for the
[October 12 low-hanging-fruit wave gates](benchmarks/2026-10-12-lhf-wave.md).

### 2026-10-12: Cat 41 `gbrain setup claude-code` TTHW

gbrain-evals v0.10.80 (the opening names it; was v0.10.79). The "real tasks" row gained the [October 12 setup TTHW report](benchmarks/2026-10-12-cat41-setup-tthw.md): the wave 2
measurement of `gbrain setup claude-code` on v0.60.184.0 against the targets preregistered in
[its preregistration](benchmarks/2026-10-12-cat41-setup-tthw-preregistration.md) (faster-setup threshold met as scored,
35% lower median, with the like-for-like gap of 23% beside it because only the by-hand runs got a scripted reply;
wired-recall, first-push and consent targets missed as written).

### 2026-10-12: Cat 40 warm-boot drain fix

gbrain-evals v0.10.79 (the opening names it; was v0.10.78). No report row changes: the release fixes the Cat 40 warm
boot and adds the D2/D4 notice smoke under `benchmarks/2026-10-12-d2d4-smoke/`.

### 2026-10-12: Retire the Cat 40 v1 success headline

gbrain-evals v0.10.78 (the opening names it; was v0.10.77). The Model Ladder report now marks its success figures as
retired, keeping the permission result; for agent-task success the index already links the Cat 40 Hard confirmation.

### 2026-10-11: T0b sealed confirmation

gbrain-evals v0.10.77 (the opening names it; was v0.10.76). "Does gbrain help an agent finish real tasks" links the
[October 11 sealed confirmation](benchmarks/2026-10-11-t0b-sealed-confirmation.md): the shipped stack fails 5 of 576
runs where v0.60.106.0 fails 271, verdict `10x` under `t0b-score-v2` and `improvement` under `t0b-score-v1`.

### 2026-10-11: Re-pin to gbrain `77cf8e111`

gbrain-evals v0.10.76 (the opening names it; was v0.10.75). The opening names gbrain master `77cf8e111` (v0.60.169.0,
was `8a3eedeac`, v0.60.126.0). "What does the current pin change" links the
[wave 14 re-pin report](benchmarks/2026-10-11-wave14-repin.md); the October 6 re-pin it linked moves to the history
rows beside the earlier re-pins.

### 2026-10-11: Cat 40 Hard fix wave records

gbrain-evals v0.10.75 (the opening names it; was v0.10.74). No report row changes: the release adds the fix wave's
plan, development record, preregistration and results under `docs/plans/2026-10-07-cat40-hard-fix/`, which the October
10 confirmation report links to.

### 2026-10-11: Cat 40 Hard confirmation

gbrain-evals v0.10.74 (the opening names it; was v0.10.73), #76. The Cat 40 Hard row now leads with the October 10 confirmation (gbrain v0.60.139.0 ahead of plain files by +7.7 and +13.0 points on a fresh and a sealed world) and keeps the October 7 result (v0.60.95.0, −11.3) beside it, because the new result measures a different gbrain build.

### 2026-10-11: Contributor fix wave

gbrain-evals v0.10.73 (the opening names it; was v0.10.72). No report row changes: the release fixes the phase 1 run
script on Bash 3.2 and makes the shared judge reject non-finite scores.

### 2026-10-11: Memory proof wave release

gbrain-evals v0.10.72 (the opening names it; was v0.10.71). The memory proof wave rows now describe a shipped
feature: gbrain #6066 merged as v0.60.164.0 with the query facts arm on, per-model supersession thresholds, and
pinned questions opt-in.

### 2026-10-10: Budgeted delivery H1 results row

gbrain-evals v0.10.71 (the opening names it; was v0.10.70). The H1 row now links the results report and states the
answer (`depth_first` 122 against `cap_only` 145 of 200 held-out questions, verdict `fail`); it named the
preregistration alone.

### 2026-10-10: Budgeted delivery H1 preregistration row

gbrain-evals v0.10.70 (the opening names it; was v0.10.69). The main table gained a row for the H1 preregistration
(`depth_first` against `cap_only` on sealed confirmation v2), after the E2 row whose candidate it tests.

### 2026-10-10: T0b generator v2 and the sealed confirmation preregistration

gbrain-evals v0.10.69 (the opening names it; was v0.10.68). The T0b preregistration gains amendment 5, the
custodian-sealed confirmation of the shipped stack, with generator v2 (unique short codes) and scorer `t0b-score-v2`.

### 2026-10-10: Namesake diagnostic row

gbrain-evals v0.10.68 (the opening names it; was v0.10.67). The agent-task row gained the namesake diagnostic: the namesake flags left after the alias fix are scorer false
positives, not product failures.

### 2026-10-09: Sealed BEAM results row

The memory proof wave rows gained the sealed BEAM 100k + 500k + 1M results: gbrain's combined lane is `ahead` of the comparator (+2.64 points, one-sided 95% bounds +0.90 and +4.41), with lower cost per correct answer at 20 reads per stored conversation and none at 200.

### 2026-10-09: Memory trust row

gbrain-evals v0.10.67 (the opening names it; was v0.10.66). The memory table gained a row for Cats 37 (memory poisoning), 38 (state resolution) and 39 (deletion audit), added for gbrain #5575 and shipped in gbrain #6396 (merged as `d4dc2d4d8`, v0.60.139.0): the preregistration with amendments 1 to 5, the paid run with Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol, the keyless rerun and the findings ledger. Trust labels cut planted-claim adoption and raise current-value answers; the preregistered rules set the defaults to flag, flag and allow; saved preferences survive the label when saved as `user_said`; Cats 37 to 39 pass every keyless contract at the shipped tree; on natural conversations the write gate flagged no agent-written fact and the review queue stayed empty.

### 2026-10-09: Verbatim-probe row

gbrain-evals v0.10.66 (the opening names it; was v0.10.65). The retrieval table gained a row for the verbatim-probe
paired verdict of gbrain #6391 (merged as `f05943e65`): every last-session probe reads clean after the fix, with recall
unchanged.

### 2026-10-09: HNSW scale row

gbrain-evals v0.10.65 (the opening names it; was v0.10.64). The retrieval table gained a row for the October 9 HNSW scale
mirror of gbrain #6380 (merged as `2e84d234e`): a 20,000-tuple pooled scan fixes random selective scopes at 1M to 2M
chunks, and topic-coherent selective sources remain a gap.

### 2026-10-09: Alias stack row

gbrain-evals v0.10.64 (the opening names it; was v0.10.63). The agent-task row gained the alias-stack report: short-code aliases (#6271 at `f24ca6afe`) on top of Candidate 1 cut
T0b failures from 18 to 4 of 72 on fresh seeds and from 25 to 11 of 144 on development seeds (inconclusive there), with
both validity mutants detected.

### 2026-10-09: Slug-conflict judgment row

The memory table gained a row for the October 9 slug-conflict judgment measurement (gbrain #6377, branch `capy/gbra72-content-repair`): three frontier models, 48 pairs, three runs, no harmful answer; all three qualify for gbrain's `CONTENT_REPAIR_MEASURED_MODELS`, Opus 5.5 first.
### 2026-10-09: Budgeted delivery E2 row

gbrain-evals v0.10.62. A new row links the October 9 budgeted delivery E2 report: `depth_first` packing answers 79.4%
of the LongMemEval-S 500 against 69.0% for today's uncapped `auto` at 8,000 tokens and goes to the held-out test. The
opening names v0.10.62 (was v0.10.59).

### 2026-10-09: Cat 41 fresh-install re-baseline row

gbrain-evals v0.10.63. The agent-task row gained the October 9 Cat 41 re-baseline: wired recall from a clean machine takes 98.8 s (Claude
Code) and 161.9 s (Codex) on gbrain v0.60.130.0, against 107.0 s and 175.4 s for `b3f4e8b` rerun in the same window,
so the published 121.7 s Codex time is not a reachable comparator today.

### 2026-10-09: Candidate 3 diagnostic

The agent-task row gained the Candidate 3 diagnostic: the remaining T0b terms and hop failures come from call notes
and prompts that name the customer only by its declared short code; no separate Candidate 3 was built.

### 2026-10-09: Pin `8a3eedeac`; Candidate 1 row

gbrain-evals v0.10.59. The opening names gbrain master `8a3eedeac` (v0.60.126.0, was `fc548317f`), the merge of gbrain #6362, and
v0.10.59 instead of v0.10.57. The agent-task row gained the Candidate 1 report: newest dated mentions on `context_pack`
cards cut T0b failures from 67 to 27 of 144 against fresh master, and from 33 to 9 of 72 on fresh seeds.

### 2026-10-09: Budgeted delivery E1 row

Added the E1 row (measuring gbrain through `query`) after the open-source comparison row, with its preregistration.

### 2026-10-09: Evidence brief confirmation row

gbrain-evals v0.10.57. The opening names v0.10.57 instead of v0.10.56. The LongMemEval rows gained the October 8 evidence brief confirmation (plan item A6): on the 400-question confirm split the brief is not shown non-inferior to whole sessions, so it does not join the sealed v2 opening.

### 2026-10-09: Wave 11 and wave 12 rows note gbrain ran without its reranker

gbrain-evals v0.10.56. The opening names v0.10.56 instead of v0.10.55. The fix wave 11 and fix wave 12 agent smoke rows now say every cell searched without gbrain's reranker (restored harness slots kept a closed metering-proxy port; fixed in #76 and #109) and link the reports' dated corrections; their numbers are unchanged. The Cat 40, Cat 41, registration-surface and P8 reports carry the same dated correction; their rows here quote no affected number.

### 2026-10-08: T0b root cause row

gbrain-evals v0.10.55. The opening names v0.10.55 instead of v0.10.54. The agent-task row gained the T0b root-cause report: 111 of 112 failed correction items never had the correcting page in front of the reader, current master (v0.60.122.0) fails 67 of 144 runs against 74 (inconclusive), and restored harness slots searched without the reranker in later invocations.

### 2026-10-08: Harder program primary (T0b) rows

gbrain-evals v0.10.54. The opening names v0.10.54 instead of v0.10.53. The agent-task row gained the T0b development baseline at gbrain v0.60.106.0 (74 of 144 runs fail; gpt-6.1-sol is near its ceiling), and the protocols table gained the T0b preregistration with its calibration record.

### 2026-10-08: Pin `fc548317f`; evidence architecture pilot row

gbrain-evals v0.10.53. The opening names gbrain master `fc548317f` (v0.60.122.0, was `61624308b`), the merge of gbrain #6350, and v0.10.53 instead of v0.10.52. The LongMemEval rows gained the October 8 evidence architecture pilot (plan items A3, A4, A5, A10): seven ways of handing gbrain's retrieved conversations to a reader, compared at matched budgets on a 100-question development split; the preregistered off-ramp fired in favor of a cheap reader on whole sessions.

### 2026-10-08: Program primary rows

gbrain-evals v0.10.52. The opening names v0.10.52 instead of v0.10.51. The agent-task row gained the October 8 program primary baseline (wave 1 item T0 of the 10x memory advantage plan): on gbrain v0.60.106.0 the cross-session meeting and reply workload is at its ceiling for all three counted readers, and both mutants are detected. The protocols table gained the T0 preregistration with its power work (PW).

### 2026-10-08: Pin `61624308b`; Q2 parser-gaps verdicts in the held-out program row

gbrain-evals v0.10.51. The opening names gbrain master `61624308b` (v0.60.120.0, was `a865f8f`), the merge of gbrain #6343, and v0.10.51 instead of v0.10.45. The held-out program row links the Q2 record (P5's follow-up): typed relation lines stay opt-in because 459 of 583 lines the grammar minted on held-out natural text are wrong, all but one from template-, glossary- and changelog-shaped notes, while relation lines agents wrote are 299 of 300 correct; the link-typing units U34 and U1 ship and U25 and U6 are reverted.

### 2026-10-08: Open-source comparison row

Added the open-source comparison report and its two preregistrations, which the index did not list. The row
describes the systems by kind and links the one table that names them.

### 2026-10-08: BEAM-1M failure analysis row

gbrain-evals v0.10.44. The held-out program row gained the October 8 BEAM-1M failure analysis (plan item B2): the 1M no-memory floor is 26.2% with the bridge reader and 28.6% to 31.3% with frontier readers, `gpt-6.1-sol` scores 62.0% on the published top 5 and 84.9% with only the gold turns, and the shipped reranker raises strict recall at 5 from 47 to 57 of 198. The opening line names v0.10.44 instead of v0.10.43.

### 2026-10-08: Reading headroom row and the usage receipt page

gbrain-evals v0.10.43. The retrieval table gained a row for the October 8 reading headroom recount (wave 0 item A2 of the 10x memory advantage plan, gbrain-evals #97): from the committed W10a and W10b receipts, the answer's own sessions are 41% of what gbrain delivers, readers' notes run 138 to 151 tokens, and 19 to 29 of 470 answerable questions get a committed wrong value. "Checking the evidence" links the new usage receipt page (item A1), which documents the shared record of tokens, cache use and answers per model call. The opening line names v0.10.43 instead of v0.10.42.

### 2026-10-08: Preparation stall row

gbrain-evals v0.10.42. The memory table gained a row for the October 8 preparation stall mirror of gbrain #6298 (v0.60.112.0). The opening line names v0.10.42 instead of v0.10.41.

### 2026-10-08: Managed Postgres catch-up rows

gbrain-evals v0.10.41. The memory table gained a row for the October 7 lanes and foreground mirror of gbrain #6279 (and links the October 5 catch-up mirror it follows). The opening line names v0.10.41 instead of v0.10.40.

### 2026-10-07: Fix wave 12 agent smoke row

gbrain-evals v0.10.40. The memory table gained a row for the preregistered fix wave 12 agent smoke: moving the `forget` caveat into the memory clause (W4.6) fails the write-back gate on Opus 5.5, and an attribution set names the instruction change, so it was reverted before merge; the restored put_page UUID line (W4.16) does no harm and shipped in gbrain v0.60.106.0 (`7aa2caa`, #6269). The opening line names v0.10.40 instead of v0.10.39.

### 2026-10-07: Fix wave 11 rows

gbrain-evals v0.10.39. The retrieval table gained a row for the October 7 mirror of gbrain fix wave 11's W6.3 measurement: relaxed HNSW scan order raises recall@10 at a 50% source filter by 2.1 points (1024-d) and 1.7 points (1536-d) at unchanged latency, so it ships default-on. The memory table gained a row for the preregistered D12 agent smoke: the wave's reordered MCP instructions and shorter put_page description pass, with most cells at the ceiling and put_page never called. The opening line names v0.10.39 instead of v0.10.38.

### 2026-10-07: Re-pin to `a865f8f`

gbrain-evals v0.10.37. The opening names gbrain master `a865f8f` (v0.60.104.0, was `c5fb0201`), the commit with gbrain's fix for N1-7. The re-pin route names both October pins.

### 2026-10-06: The October follow-up round and the re-pin to `c5fb0201`

gbrain-evals v0.10.37. The opening names gbrain master `c5fb0201` (v0.60.95.0, was `739e5cc`). The route table points to the October 6 re-pin (was October 4) and the round's plan, and to the review packets awaiting Garry's labels. New rows link the embedding-provider matrix, Cat 21 paraphrases, the frontier takes-bootstrap rerun, Cat 20 with four judges, N6 on Postgres over HTTP, the N8 privacy gate, the N2 judges on current models, the attendance world, A4 with S4 on, the October 6 negative controls, the BEAM-1M dated rerun, and the October 7 LongMemEval current-pin run, reader replay, full-context comparison and LongMemEval negative control.

How this index changed, newest first. Measurement history lives in the dated reports and in
[CHANGELOG.md](../CHANGELOG.md).

### 2026-10-06: Tier 3 fence repair row covers round 2

gbrain-evals v0.10.36. The Tier 3 fence repair row now answers which models write the repair correctly, with round 2 and its held-out set: `gpt-6.1-sol`, `claude-opus-5-5` and `claude-fable-5-1` qualify, `claude-opus-4-7` and `claude-sonnet-5-5` do not. It had reported round 1 only (the default `claude-opus-4-7` at 8 of 198 wrong cells) and links amendment 1.

### 2026-10-06: Tier 3 fence repair row

gbrain-evals v0.10.36. The memory table gained a row for the October 6 Tier 3 fence-repair measurement (gbrain #6188, taste decision T4, branch `capy/6188-t4-eval`): every model passes the gates on 96.5-100% of repairs, the default `claude-opus-4-7` fails the preregistered 1% false-accept bar with 8 of 198, and `gpt-6.1-sol` and `claude-fable-5-1` meet it. The opening line names v0.10.36 (it had named v0.10.29 since the fix wave 9 row).

### 2026-10-05: Fix wave 9 mirror row

gbrain-evals v0.10.29. The memory table gained a row for the October 5 mirror of gbrain fix wave 9 (#6111, pending merge): pinning `search_path` makes bulk fact inserts about 10-13% slower on a local timing, with fact fingerprints byte-identical, and takes-quality receipts move to protocol 2, so protocol 1 and 2 receipts are compared as dissimilar inputs. The opening line names v0.10.29.

### 2026-10-05: Workload-suite results

The workload-suite row links the B1 to B4 results for gbrain and the comparator instead of the design-only page.

### 2026-10-05: Memory proof wave gbrain decision records row

The memory table gained a row for the four gbrain decision records mirrored from gbrain #6066: interleaved supersession candidates (no benefit), per-model supersession thresholds (applied), pinned questions (opt-in; anchored retrieval is the win) and entity-anchored query retrieval (gates 1 and 2 pass, key off pending gate 3).

### 2026-10-05: Restructured as a current-state page with this changelog

gbrain-evals v0.10.23. The index opens with the repository version and the gbrain pin, and says the tables list current reports first. The route table points to the October 4 re-pin and to Cat 40 and Cat 41 instead of naming the September 9 refresh as "the latest controlled comparisons". The memory table gains a row for the October 5 registration-surface cell. This changelog section is new.

### 2026-10-05: Decision kit and held-out program rows

[`43e6b99`](https://github.com/garrytan/gbrain-evals/commit/43e6b99) (merge of #71). The route table gained rows for the decision kit (`bun run eval:decide`) and the October 5 nine-plan held-out program report, and the N9 row links the multi-relation planner preregistration.

### 2026-10-05: Takes-bootstrap graduation verdict row

[`bbce227`](https://github.com/garrytan/gbrain-evals/commit/bbce227), gbrain-evals v0.10.22. The memory table gained a row for the October 4 takes-bootstrap graduation verdict, mirrored from gbrain #6013: the classifier did not graduate, so its autopilot stays `manual_only`.

### 2026-10-04: `auto_chronicle` row links the rerun

[`bfe09be`](https://github.com/garrytan/gbrain-evals/commit/bfe09be). The `auto_chronicle` row added a link to the rerun on gbrain PR #6010 and its preregistration, next to the original off-versus-on experiment. The rerun found default-on supported at gbrain `5a44025`.

### 2026-10-04: Rows for the `739e5cc` re-pin and `auto_chronicle`

[`b54b978`](https://github.com/garrytan/gbrain-evals/commit/b54b978). The correctness and access table gained two rows. One links the October 4 re-pin at gbrain `739e5cc`, which checks for regressions across v0.60.38.0 to v0.60.46.0 and tests the empty-grant hint, `edit_page` diff order, per-page segment gap and the Cat7-1 fix (with regression and checks preregistrations). The other links the October 4 `auto_chronicle` off-versus-on experiment and its preregistration.

### 2026-10-04: Cat 41 row points to its protocol; new Cat 40 row

[`da5093b`](https://github.com/garrytan/gbrain-evals/commit/da5093b). The Cat 41 agent operator row now links first to the protocol page ("what it measures and its gate") and then to the runs (v0.60.35.0 baseline, gate passed at `b3f4e8b`), replacing a link that named the `566a242` baseline. A new row links the Model Ladder (Cat 40) protocol and results: does gbrain help an agent finish company-knowledge tasks better than grep, a memory tool or plain Postgres, as models improve. The commit moved method history out of these pages and into the run report and CHANGELOG.

### 2026-10-04: Row for the opaque-id recount

[`6bc98aa`](https://github.com/garrytan/gbrain-evals/commit/6bc98aa). The retrieval experiments table gained a row for the October 4 LongMemEval opaque-id follow-ups and frontier reader report, with its preregistration. It asks whether the published retrieval and reading-notes numbers hold with opaque session ids.

### 2026-10-03: Row for the `109b992` re-pin

[`6eefe68`](https://github.com/garrytan/gbrain-evals/commit/6eefe68). The correctness and access table gained a row for the October 3 re-pin at gbrain `109b992` after fix wave 8 and Foundations 1. It covers regressions plus the unpriced-model refusal, ignored-directory import and embed budget stop, with regression and checks preregistrations.

### 2026-10-03: Row for the Cat 41 baseline

[`33399bd`](https://github.com/garrytan/gbrain-evals/commit/33399bd). The memory table gained a row for the Cat 41 agent operator outcomes report, baseline at gbrain `566a242`, with its protocol. It asks whether real agents (Claude Code, Codex) ask the user before spending money or destroying data, and recover from errors they can fix.

### 2026-10-03: Row for the wave 7 rerun

[`5e46ca0`](https://github.com/garrytan/gbrain-evals/commit/5e46ca0). The correctness and access table gained a row for the October 3 rerun at gbrain `48ed5e8` after fix wave 7, covering N2, N7, N9, N12, N13 and A4, with its preregistration and the N7 oracle amendment.

### 2026-10-02: Rows for live negative controls, May snapshot reruns and hermetic-arm trims

[`4230ae4`](https://github.com/garrytan/gbrain-evals/commit/4230ae4). The correctness and access table gained three rows: the October 2 live negative controls for Cat 25 and Cat 13 (does a deliberately broken configuration score at most half as well as the real one), fresh receipts for the May snapshot's invalid Categories 19, 20 and 21, and the N9 and N2 hermetic-arm trims.

### 2026-10-02: Calibration row links the Cat14 blind rerun

[`4a0c930`](https://github.com/garrytan/gbrain-evals/commit/4a0c930). The calibration row, which already noted the September 28 retraction of the advice result, added a link to the October 2 blind rerun of the advice test.

### 2026-10-02: Concept search row links the matched reranker comparison

[`522c860`](https://github.com/garrytan/gbrain-evals/commit/522c860). The concept search row added the October 2 comparison that runs the same reranker on vectors and on gbrain, next to the original concept experiment.

### 2026-10-02: Row for sealed v2 release decision 1

[`2eebf81`](https://github.com/garrytan/gbrain-evals/commit/2eebf81), gbrain-evals v0.10.8. The retrieval experiments table gained a row for the October 2 sealed v2 release decision 1 and its preregistration: does gbrain hold up on a harder held-out set where chunks fall short.

### 2026-10-02: N1 and N5 rows link the CI slices

[`b62d5d5`](https://github.com/garrytan/gbrain-evals/commit/b62d5d5). The N1 knowledge update and N5 forgetting residue rows each added a link to the October 2 CI slice report (the N5 row also links its preregistration).

### 2026-10-02: N12 now gates; row for the `d44296c` rerun

[`bd8e44b`](https://github.com/garrytan/gbrain-evals/commit/bd8e44b). The N12 format fidelity row changed from "report-only until gbrain fixes N12-1" to "gates since 2026-10-02, when gbrain's fix for N12-1 was verified". A new row links the October 2 rerun at gbrain `d44296c` after fix waves 5 and 6.

### 2026-10-01: Eval-category wave rows

[`f94e98d`](https://github.com/garrytan/gbrain-evals/commit/f94e98d), gbrain-evals v0.10.5. The route table gained a row linking the October 1 eval-category wave plan and the capability and entrypoint matrix. The correctness and access table gained ten rows for the new categories: N12 format fidelity (report-only until gbrain fixes N12-1), N13 code-intelligence readiness, N7 open loops on Gmail-shaped threads, N8 unsolicited recall (report-only), N9 multi-hop, N1 knowledge update, N5 forgetting residue, N2 contradiction surfacing (with the N2 and A4 preregistration), A4 abstention, and the wave bug ledger.

### 2026-10-01: System One rows

[`b13b219`](https://github.com/garrytan/gbrain-evals/commit/b13b219), gbrain-evals v0.10.4. The memory table gained a row for the September 30 System One v1 slots report: where a small decision model (TypeSafe Jev) helps or hurts gbrain triage, reranking, pruning, abstention and contradiction spotting. Data and methods gained a link to the System One datasets README, which says what each label is made from and which files are rebuilt instead of stored.

### 2026-09-30: Evidence delivery rows and a correctness section

[`1ec19a2`](https://github.com/garrytan/gbrain-evals/commit/1ec19a2), gbrain-evals v0.10.2. The retrieval experiments table gained rows for the September 30 auto v2 release check and the evidence-delivery study (neighbor chunks, sections or whole pages against bare chunks, and their token cost). A new section, "Correctness and access checks (keyless, synthetic worlds)", opened with three rows: N3 temporal and as-of, N4 entity resolution and N6 visibility leak fuzz.

### 2026-09-29: Plan, protocols and corrections added

[`88d0b19`](https://github.com/garrytan/gbrain-evals/commit/88d0b19), gbrain-evals v0.10.1.

- The route table gained a row for the September 28 plan and audits.
- Retrieval experiments gained the September 29 opaque-id answer re-run and the relationship paraphrase check. The memory table gained the September 29 lifecycle experiment.
- The calibration row now says the advice result was retracted on September 28, 2026.
- A new section, "Protocols and preregistrations (no results yet)", lists the situation-recall protocol, the LongMemEval-M pilot preregistration and the sealed confirmation set.
- Checking the evidence gained a paragraph on [Comparing runs](comparing-runs.md) (the paired comparator `eval/runner/compare.ts` and its three decision gates) and a pointer to the September 28 corrections in the main README.

### 2026-09-26: Row for the reading-notes comparison

[`b439f12`](https://github.com/garrytan/gbrain-evals/commit/b439f12), gbrain-evals v0.10.0. The retrieval experiments table gained a row for the September 25 reading-notes comparison: does taking brief notes before answering help when the original conversations remain available.

### 2026-09-09: Page created

[`9238ec8`](https://github.com/garrytan/gbrain-evals/commit/9238ec8), gbrain-evals v0.8.0. The page opened as the docs index, "Learn, evaluate, and extend gbrain". It had a route table (retrieval lessons, settings, the September 9 refresh, evaluation guide, contributor guide, cross-system comparison), a retrieval experiments table from BrainBench v1 through the September 9 refresh, a "Saving, using, and improving memory" table, a "Data and methods" section with glossary terms (corpus, ground truth, qrels) and fixture links, and a "Checking the evidence" section on the receipt manifest, the August audit, open work and the changelog.
