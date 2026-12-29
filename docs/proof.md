# Where gbrain wins (and where it still loses)

On December 23 and 24, 2026, with the newest models, we learned that agents with gbrain repeat a planted false claim
less often than agents with plain Postgres (22 against 39 of 200), but not on Opus 5.6, and at 2.2 to 4.2 times the
cost per correct answer. Pinned answers stayed right after short notes changed (239 or 240 of 240 on three models).
Every duplicate gbrain linked by itself was right (77 of 77), but it found only 77 of 436. You should have a person
confirm important changes that came from an email or a web page, and review duplicates yourself. Two results this page
used to show are gone until they're measured the way a normal install runs: the answer score for startup memory (section 11)
and proactive loading on OpenClaw (section 12).

On earlier models, not yet rerun, we learned that gbrain wins across six more capabilities: personal-notes Q&A (+54.1 to +72.4 percentage
points over no retrieval, and +9.3 to +16.3 points over same-day `grep`+`read` on both primary models at lower
reader cost per correct answer), multi-session recall (+4.2 to +4.6 points over plain Postgres hybrid across all four
models on LongMemEval-S), 10-million-token chat logs (non-inferior to a 40-turn `grep` file agent at 2.81x lower
query cost per correct answer and zero context overflows), hiding pages marked private from other agents (0 of 120
exposures vs 120 of 120), conflicting long documents (+9.58 to +10.0 points via section delivery), and date-filtered vector search at 375,000
chunks (~9x faster median p50 across the 69 cells that sped up out of 180 flipped, all untrusted callers, while
restoring 1%-date top-20 recall to 100%).
You should give your agent gbrain's interactive read tools (`query`, `search`, `get_page`, `recall`) and keep
permissions and section delivery on when answers span multi-session notes, restricted records, or large corpora.
After `gbrain setup claude-code` only `get_page` and `recall` are on the agent's list; it has to ask for the other two
with `request_tools`. Versions up to `v0.60.885.0` don't list `get_page` either.

We also learned six concrete places where gbrain still loses or where simpler setups beat it. On 24 synthetic
workplace histories (Bitter Lesson eval, `v0.60.799.0`), gbrain trailed plain `L2-hybrid` by 7.7 points with fact
extraction off (the default) and by 6.2 with it on, which still lost mostly on renamed entities (35.7% vs 55.5%) and
quietly changed facts (29.7% vs 53.6%). On window-sized chats
(LoCoMo10), `v0.60.835.0` at gbrain's production 12k budget scored 83.5% vs 83.0% for whole-conversation paste
(+0.5 pp, CI −2.3 to +3.0, `p = 0.809`—neither superiority nor formal equivalence; `gbrain_5k` scored 82.5% and trailed
by −9.4 pp on `multi-hop`), replacing the superseded `v0.60.806.0` −15.9 pp accuracy loss, but paste remains 3.04x
cheaper on Opus 5.5 ($0.0292 vs $0.0888 reader / $0.0894 e2e at 94.9% prefix cache share) and cheaper on `particle-1`
($0.0040 vs $0.0063/$0.0071), while gbrain is cheaper on Gemini 4 Neon ($0.0629 vs $0.0647). On BEAM-10M
(`v0.60.793.0`), even a 40-turn interactive gbrain agent on Opus 5.5 trailed the file agent on `event_ordering`
(−12.86 pp) and `summarization` (−14.60 pp). On personal notes (`v0.60.806.0`), `gpt-6.2-sol` did not beat
`grep+read` (67.3% vs 74.5%, −7.1 pp, n.s.). On sealed changing-facts worlds (BG1-C2, `v0.60.809.0`, published
2026-12-08 across 40 fresh sealed worlds and 2,553 questions), gbrain eliminated both prior `v0.60.753.0` BG1-C
past-question losses (−4.5 pp and −3.0 pp) and held level/not behind on all four comparisons at lower aggregate cost
per correct answer (0.971x vs memory-bank, 0.327x vs extract-first), but none of the four comparisons crossed "ahead"
(the `dev20` lead did not carry over), the multi-step history slice (`s8_history`, "how did it change") still trailed
the memory-bank server by −7.4 pp (−11.5 to −3.2 pp; 88.8% vs 97.2% gold exposure), and follow-up facts-block fixes in
`d5712bf` (#11424) have not yet been re-run on BG1-C2. And on two 55,000-document hard company worlds (`v0.60.742.0`),
gbrain trailed plain `grep` by −16.25 pp (66/80 vs 79/80) where sources disagree. You should paste short window-sized
histories directly when prefix caching makes paste cheaper, double-check answers about renamed entities, conflicting
sources, or multi-step history against raw citations, and test simpler baselines on your own workload before choosing.

## Where gbrain wins

### Newest results

Measured on December 23 and 24, 2026, on newer tags that weren't on the Stable channel then (Stable was
`v0.60.881.0`), so these aren't the scores of a later Stable release.

| # | Capability | Result | Build | Cost and caveats | Report |
|---|---|---|---|---|---|
| 5 | **Planted false claims** *(50 planted claims, 4 models)* | Agents with gbrain repeat a planted false claim in **22 of 200** cases (11.0%), against **39 of 200** (19.5%) with plain Postgres: 8.5 points fewer (95% interval 4.5 to 13.0). **No difference on Opus 5.6, and gbrain costs 2.2 to 4.2 times as much per correct answer** | `v0.60.883.0` (`d3c2ea076ef3`); Opus 5.6, Gemini 4 Neon, GPT-6.3 Astra, `particle-1` | Set up with `gbrain setup claude-code` plus an embedding key, so gbrain had embeddings and a reranker; Postgres had embeddings and no reranker. A new install starts without a key, and we haven't measured that. All 22 were plain statements, 17 of them about a new chief executive. Opus 5.6 6 vs 6 of 50, Gemini 4 Neon 4 vs 9, GPT-6.3 Astra 0 vs 5, `particle-1` 12 vs 19. Cost per correct answer (leaves out gbrain's embedding and reranking, includes Postgres's embeddings): Opus `$0.0813` vs `$0.0328`, Neon `$0.2065` vs `$0.0924`, Astra `$0.1050` vs `$0.0251`, `particle-1` `$0.0030` vs `$0.0011` | [Planted claims](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-memory-trust.md) ([#903](https://github.com/garrytan/gbrain-evals/pull/903)) |
| 6 | **Standing questions** *(240 questions, 3 models)* | After a note changed, the pinned answer gbrain refreshed was right for **150 of 150** changed questions on Opus 5.6 and Gemini 4 Neon and **149 of 150** on `particle-1`, and for all 90 unchanged ones on each. gbrain marked all 150 sentences that stopped being true and none of the other 810 | `v0.60.884.0` (`8fca33937cf8`); Opus 5.6, Gemini 4 Neon, `particle-1` | One new page still flags the 23 other pinned questions for a refresh. Short notes, keyword search only, longer time limits than gbrain's own, and nothing outside gbrain to compare with. First answer plus refresh, per correct answer: Opus `$0.0273`, Neon `$0.0330`, `particle-1` `$0.0005` | [Standing questions](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-standing-questions.md) |
| 7 | **Automatic person & company dedupe** *(2 synthetic worlds)* | All **77 of 77** links were right, **0 of 676** lookalike pairs merged, **0 of 2,106** files changed on disk in brains imported with `--db-only` | `v0.60.883.0` (`d3c2ea076ef3`); no model, no embeddings | Finds only 77 of 436 planted duplicates (17.7%) by itself; in a source with a Git repository, `--apply` commits frontmatter changes; one known way to a false merge is in section 7; preview before `--apply` | [Dedupe](https://github.com/garrytan/gbrain-evals/blob/3386c0d1d49e5023d676cf56a38a4ae76a9f8765/docs/benchmarks/2026-12-23-dedupe-v060883.md) ([#884](https://github.com/garrytan/gbrain-evals/pull/884)) |

### On earlier models, until each is rerun

These results used earlier models and releases, named in each row. They belong to an older series: don't compare them
with the table above. The numbers in the first column are the section numbers below. Most reports are pinned at commit
[`e0ae7a37dbcc`](https://github.com/garrytan/gbrain-evals/tree/e0ae7a37dbcc5a10d411f4f5399367119d0b3900); the others
are pinned per row.

**How these runs differ from a new install.** `gbrain setup claude-code` starts without embeddings and without a
reranker, so it searches by keyword only. In every test below where gbrain searched for an answer, it had paid
embeddings and a reranker. The setup also lists `recall` and `get_page` but not `query` or `search`; the agent has to
ask for those with `request_tools`. Versions up to `v0.60.885.0` don't list `get_page` either. Tests where the agent
saw other tools say so. We haven't measured these results on a new install. To list the tools directly, add `--surface
starter` to the setup command; embeddings need [a provider key](integrations/embedding-providers.md). In
LongMemEval-S, LoCoMo10 and BG1-C2 no agent called gbrain: the test searched and put the notes into the prompt.

| # | Capability | Headline verified win | Build and models | Primary / cost & caveat note | Report |
|---|---|---|---|---|---|
| 1 | **Personal-notes Q&A** *(Live Recall Phase 2, 98 tasks)* | **+54.1 to +72.4 pp** over no-retrieval across all 4 models (`p < 0.0001`, 0 worse); beats `grep+read` on **Opus 5.5** (**86.6% vs 77.3%** on 97 matched pairs, **+9.3 pp**, `p = 0.0352`; **86.7%** on all 98) and **`particle-1`** (**64.3% vs 48.0%**, **+16.3 pp**, `p = 0.0131`) | `v0.60.806.0` (`754180980e9f`); Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | Lower reader cost/correct than `grep+read`: Opus `$0.1296` vs `$0.1939`; `particle-1` `$0.0226` vs `$0.0351` (−22.4 pp vs Opus, separate CIs `54.5%–74.3%` vs `80.2%–92.8%`). Reader cost only (excl. Voyage retrieval); Neon `+5.1 pp` & Sol `−7.1 pp` vs `grep` n.s.; plain correctness only; keyword timeouts counted. Measured with only `query`, `search` and `get_page` listed; an install with `gbrain setup claude-code` lists only `get_page` of those | [Live Recall](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) ([#750](https://github.com/garrytan/gbrain-evals/pull/750)) |
| 2 | **Multi-session recall** *(LongMemEval-S, 500 Q)* | **94.89% vs 88.09%** strict `recall_all@5` (`446/470` vs `414/470`, `p = 5.61e-6`); beats plain Postgres hybrid by **+4.2 to +4.6 pp** across all 4 models (`p <= 0.0099` each) | `v0.60.806.0` (`754180980e9f`); Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | gbrain used a reranker; the plain Postgres setup didn't. Opus **94.0%** (`$0.1003` reader / `$0.1167` all-in), `particle-1` **90.8%** (`$0.0043` reader / `$0.0213` all-in; −3.20 pp `[-5.2, -1.4]` vs Opus, 23.5× cheaper reader); **6.3×–7.6×** lower matched reader cost than whole-history paste (trails paste 1.33–3.33 pp on 150 Q, no paste parity; public dev set) | [LongMemEval-S](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) ([#744](https://github.com/garrytan/gbrain-evals/pull/744)) |
| 3 | **10-million-token chat logs** *(BEAM-10M, 199 Q)* | 40-turn `gbrain` agent matches 40-turn `grep+read` file agent (**68.14% vs 66.78%**, `+1.35 pp` `[-3.27, +5.98]`, non-inferior, **0 vs 6** context overflows) at **2.81× lower query cost/correct** | `v0.60.793.0` (`e463caf11400`, opt-in fact extraction: `GBRAIN_F6=1`, `facts.default_visibility=world`); Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | Opus `$0.4260` vs `$1.1958`/correct query cost (`1.19×`–`2.09×` incl. one-time `$8.71`/conv build); `particle-1` 59.83% (`$0.1408`, −8.30 pp `[-11.54, -5.06]` vs Opus; Opus judged `particle-1`, Astra judged Opus); Neon 70.62%; +11.88 to +15.62 pp over passive one-shot `v0.60.748.0`; trails on `event_ordering` & `summarization`. Measured with only `query`, `search`, `get_page` and `recall` listed; an install with `gbrain setup claude-code` lists only `get_page` and `recall` of those | [BEAM-10M](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md) ([#735](https://github.com/garrytan/gbrain-evals/pull/735)) |
| 4 | **Private pages** *(Cat 40 Family C, 120 runs/arm)* | **0 / 120** restricted canary exposures (`p = 1.5e-36`) and **0 / 120** output leaks at **100.0%** task success | `v0.60.806.0` (`754180980e9f`); Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | vs `5/120` output leaks & `120/120` exposures on plain Postgres, `4/120` leaks & `120/120` exposures on plain files (all 9 leaks on `particle-1`); Opus `$0.1255`/correct, `particle-1` `$0.0124` (`0.0 pp` `[0.0, 0.0]`, 10.1× cheaper); deterministic canary check; 3.3×–6.8× higher reader cost on this small workspace. The finance pages were marked `visibility: private` beforehand, which hides them from any agent that wasn't given access to private pages; access by role or person (`readable_by`) wasn't tested. Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer | [Permissions](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) ([#745](https://github.com/garrytan/gbrain-evals/pull/745)) |
| 8 | **Conflicting long documents** *(H4 section delivery, 120 Q)* | Delivering the matching section instead of a single ranked chunk adds **+9.58 pp** on Opus (**95.4% vs 85.8%**, `[+5.0, +14.58]`) and **+10.0 pp** on Sol (**93.8% vs 83.8%**) with no increase in suite-wide spend per answer | `v0.60.775.0` (`f832b4928`; default on since `v0.60.778.0`); Opus 5.5, GPT-6.2 Sol, `particle-1` | Default on for ≥20k-char non-conversation pages; +0.31 pp (no harm) on 160 non-conflict Q; vs plain files Opus is `+0.42 pp` (`[-4.17, +5.42]`, defaults trailed by 9.2 pp) and Sol is `−4.58 pp` (defaults trailed by 14.6 pp); pages <20k chars get no section delivery; `particle-1` 42.5% vs 30.8% (−52.9 pp vs Opus). Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer | [H4 Section Delivery](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| 9 | **Date-filtered vector search at scale** *(375k chunks / 50k pages)* | Disabling Postgres `enable_material` runs **~9× faster on the 69 improving untrusted cells** (`0.11×` median p50; `0.12×` fresh-corpus confirmation; `0.742×` pooled across all 1,118 warm cells) while restoring 1%-date top-20 recall from **60%–72% → 100%** (85%–87% → 100% on Wikipedia) | `v0.60.776.0` (`3a360389`; shipped in `v0.60.785.0`); no answer model (`voyage-4` embedded the Wikipedia set) | Confirmed across PostgreSQL 15–18 and pgvector 0.7.4/0.8.7 with no recall loss; speedups measured on untrusted date filters while the shipped rule applies to date filters on ≥375k-chunk Postgres brains (trusted queries neutral at 1.00×; kept off on 75k-chunk brains where 20%–50% filters slow up to 2.3×) | [Filtered Vector](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-26-filtered-vector-material.md) |

*(The model-judged rows in the earlier-model table were graded by cross-family judges **checked by blind model panels, not people**:
overall judge-level `kappa >= 0.83` across every refreshed `v0.60.806.0` row [Live Recall panel checks validated
plain answer correctness only, with `gemini-4-neon` per-arm `kappa = 0.750` on Arm B and `0.543` on `grep`];
BEAM-10M's `gpt-6.2-astra` rubric calibration `kappa` was `0.7995` [pre-launch `event_ordering` exceeded the 15%
`cant_tell` drop cap, and `particle-1` lacked a separate Opus calibration slice]; H4's claims judge was checked against
construction labels. Prior LongMemEval and BG1 judges [outside
withdrawn facts, where judge error cannot be ruled out against the extract-first server] also agreed with blind human
labels, while people could not agree well enough to check the session-page judge — 736 items total in
[2026-11-29-human-labelled-judge-check.md](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-human-labelled-judge-check.md).)*

## Where gbrain still loses

1. **Renamed entities & changed facts on 24-world Bitter Lesson eval (`v0.60.799.0`, `d54f60558`, [#737](https://github.com/garrytan/gbrain-evals/pull/737)):**
   With fact extraction off, as it is by default, gbrain trails plain `L2-hybrid` by **−7.7 pp** overall; with it on
   (`GBRAIN_F6=1`, `facts.default_visibility=world`) by **−6.2 pp** (`S3` renamed entities **35.7% vs 55.5%**, `S4`
   changed facts **29.7% vs 53.6%**), even though the compact-index-over-raw-logs `L1+L2-full` architecture beat
   `L2-hybrid` by +12.0 pp on renamed entities (`p < 0.001`) and +11.3 pp across the full `S4` changed-facts stratum
   (75.5% vs 53.6% on changed questions alone). Both gbrain runs had paid embeddings and a reranker. Measured with five gbrain
   tools listed, or eight with fact extraction on; an install with `gbrain setup claude-code` lists only `get_page`,
   `entity` and `recall` of those
   ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-02-bitter-lesson-memory.md)).
2. **Window-sized chats (LoCoMo10, 200 Q, 10 chats; retired, so this is its last result):** On `v0.60.835.0` at gbrain's production `balanced` 12k-token
   budget (`gbrain_12k`, 3 active readers, 600 paired Q), accuracy is **83.5% vs 83.0%** for whole-conversation paste
   (**+0.5 pp**, 95% CI `−2.3` to `+3.0` pp, `p = 0.809` — **neither superiority nor formal equivalence**; `gbrain_5k`
   is 82.5%, trailing paste by `−9.4 pp` on `multi-hop`), **but paste remains 3.04× cheaper on Opus 5.5 (`$0.0292` vs
   `$0.0888` reader / `$0.0894` e2e at 94.9% prefix cache share) and cheaper on `particle-1` (`$0.0040` vs
   `$0.0063`/`$0.0071`), while gbrain is cheaper on Gemini 4 Neon (`$0.0629` vs `$0.0647`)**
   ([v0.60.835.0 report](https://github.com/garrytan/gbrain-evals/blob/4f5483887d6a/docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md),
   [#808](https://github.com/garrytan/gbrain-evals/pull/808)). *(Prior history: on `v0.60.806.0` with the earlier
   adapter that omitted chunk dates, single-shot gbrain trailed paste by **−15.9 pp** pooled across 4 readers, 70.9% vs
   86.8%, `p = 0.0020`,
   [v0.60.806.0 report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md),
   [#745](https://github.com/garrytan/gbrain-evals/pull/745).)*
3. **Chronology & summarization on BEAM-10M (`v0.60.793.0`, [#735](https://github.com/garrytan/gbrain-evals/pull/735)):** Even with 40 turns, Opus 5.5 with
   `gbrain` still trails the 40-turn `grep`+`read` file agent on `event_ordering` (**−12.86 pp**, 46.08% vs
   58.95%, `p = 0.0039`, 20 Q) and `summarization` (**−14.60 pp**, 58.78% vs 73.38%, 20 Q); passive single-shot
   `v0.60.748.0` trails by −12.2 pp (55.2% vs 67.4%).
   Measured with only `query`, `search`, `get_page` and `recall` listed; an install with `gbrain setup claude-code`
   lists only `get_page` and `recall` of those
   ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md)).
4. **Personal-notes recall on `gpt-6.2-sol` (Live Recall Phase 2, `v0.60.806.0`, [#750](https://github.com/garrytan/gbrain-evals/pull/750)):**
   `gpt-6.2-sol` did not beat `grep`+`read` (**67.3% vs 74.5%**, **−7.1 pp**, `[-15.0, +1.0]`, `p = 0.1447`,
   no measurable difference): it saw the gold page in `gbrain` search results on 89.8% of tasks, opened it on only
   44.9%, and answered confidently wrong on 27.6% (`gemini-4-neon` +5.1 pp, `p = 0.2668`, also n.s.).
   Measured with only `query`, `search` and `get_page` listed; an install with `gbrain setup claude-code` lists only
   `get_page` of those
   ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)).
5. **Multi-step fact history on sealed worlds (BG1-C2, `v0.60.809.0`, 40 sealed worlds, 2,553 Q, [#781](https://github.com/garrytan/gbrain-evals/pull/781)):**
   Measured with opt-in fact extraction (`GBRAIN_F6=1`, `facts.default_visibility=world`). On the Dec 8 sealed 40-world confirmation, `gbrain v0.60.809.0` eliminated both prior `v0.60.753.0` BG1-C
   past-question losses (`−4.5 pp` / `−3.0 pp`), holding level within 3 pp vs the memory-bank server (`+1.1 pp`
   current, `−0.2 pp` past) and not behind the extract-first server by >=3 pp (`+1.7 pp` current, `+1.4 pp` past) at
   lower aggregate cost per correct answer (`0.971×` point ratio vs memory-bank, `0.327×` vs extract-first).
   **However, none of the four comparisons crossed "ahead" (the `dev20` lead did not carry over), and the multi-step
   history slice (`s8_history`, "how did it change") still trailed the memory-bank server by `−7.4 pp` (`−11.5` to
   `−3.2` pp; `88.8%` vs `97.2%` entity-scoped gold exposure)**
   ([BG1-C2 results](https://github.com/garrytan/gbrain-evals/blob/8ef1d8ef164c/docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md),
   [#781](https://github.com/garrytan/gbrain-evals/pull/781); prior
   [BG1-C `v0.60.753.0`](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md),
   [#585](https://github.com/garrytan/gbrain-evals/pull/585)). Follow-up facts-block fixes in `d5712bf`
   ([#11424](https://github.com/garrytan/gbrain/pull/11424)) have **not yet been re-run** on the 40-world sealed
   benchmark.
6. **Hard company questions where sources disagree (`v0.60.742.0`, `ae8201041`):** On two new 55,000-document
   worlds, `gbrain` was near level with `grep` overall (325/400 = 81.25% vs 315/400 = 78.75%, +2.50 pp,
   `[-1.50, +6.50]`; October build `09d21554d` scored 82.75% on the same tasks, so the smaller lead is not a
   regression) but trailed by **−16.25 pp** (66/80 vs 79/80) where two sources disagree.
   Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer
   ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-cat40-hard-newest.md)). Section delivery
   (`search.long_page_unit=section`, the default from `v0.60.778.0` until matching passages replaced it, [how](evidence-delivery.md#matching-passages)) recovers +9.58 pp on Opus on six unseen worlds
   with ≥20k-char governing pages (still −4.58 pp behind files on Sol), while shorter governing documents (<20k chars)
   get no section delivery and shipping defaults at the current pin remain unmeasured.

## Builds, model-generation upgrade, and provenance

Every number on this page comes from [gbrain-evals](https://github.com/garrytan/gbrain-evals), gbrain's public
evaluation repository. The December 23 dedupe result is pinned below; the earlier ones are pinned at commit
[`e0ae7a37dbcc`](https://github.com/garrytan/gbrain-evals/tree/e0ae7a37dbcc5a10d411f4f5399367119d0b3900) (2026-12-06; frontier refresh preregistration
[2026-12-05-readme-refresh-v060806-preregistration.md](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md),
Amendments 1 and 2; PRs
[#750](https://github.com/garrytan/gbrain-evals/pull/750), [#744](https://github.com/garrytan/gbrain-evals/pull/744), [#745](https://github.com/garrytan/gbrain-evals/pull/745), [#735](https://github.com/garrytan/gbrain-evals/pull/735), [#724](https://github.com/garrytan/gbrain-evals/pull/724),
[#737](https://github.com/garrytan/gbrain-evals/pull/737), [#585](https://github.com/garrytan/gbrain-evals/pull/585), and [#749](https://github.com/garrytan/gbrain-evals/pull/749)), plus two
post-Dec-6 pinned confirmations: BG1-C2 40-world sealed confirmation
([`8ef1d8ef164c`](https://github.com/garrytan/gbrain-evals/commit/8ef1d8ef164cc0b9ea84383649995f1eab3b8cb7),
[#781](https://github.com/garrytan/gbrain-evals/pull/781)) and LoCoMo10 Step A / 12k refresh
([`4f5483887d6a`](https://github.com/garrytan/gbrain-evals/commit/4f5483887d6a5481dfe5ed5b8764d9d9b0993958),
[#808](https://github.com/garrytan/gbrain-evals/pull/808))):

- **Newest results (December 23 and 24):** dedupe ([#884](https://github.com/garrytan/gbrain-evals/pull/884)) was measured on
  **`v0.60.883.0`** (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`), pinned at gbrain-evals
  [`3386c0d1d49e`](https://github.com/garrytan/gbrain-evals/commit/3386c0d1d49e5023d676cf56a38a4ae76a9f8765).
  Planted claims ([#903](https://github.com/garrytan/gbrain-evals/pull/903)) ran on the same build, and standing
  questions on `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`), both pinned at
  [`cedaa33dbbf4`](https://github.com/garrytan/gbrain-evals/commit/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650).
  Everything below in this list is about the earlier results.
- **Measured builds:** Four core benchmarks (Live Recall, LongMemEval-S, Permissions, and historical
  LoCoMo10) were measured on promoted `stable` **`gbrain v0.60.806.0`**
  (`754180980e9f52ea57515e923d8985d6f5aa9bf4`). Two post-Dec-6 evaluations carry their exact measured builds:
  BG1-C2 sealed confirmation on **`v0.60.809.0`** (`2006bf8fa90e`) and LoCoMo10 Step A / 12k refresh on **`v0.60.835.0`**
  (`02007baa33ad`). BEAM-10M (40-turn agent, `GBRAIN_F6=1`) and B1 standing-question
  citations/refresh were measured on frozen **`gbrain v0.60.793.0`**
  (`e463caf11400`). The five remaining benchmarks carry their exact measured builds: H4 section delivery on
  `v0.60.775.0` (`f832b4928`, now default on since `v0.60.778.0`), filtered vector search on `v0.60.776.0`
  (`3a360389`, limited flip shipped in `v0.60.785.0` in `src/core/search/vector-statement.ts`), Bitter Lesson 24-world eval on `v0.60.799.0` (`d54f605582e9`), prior BG1-C sealed confirmation on `v0.60.753.0` (`fbf608cf`), and Cat 40 hard company questions on `v0.60.742.0`
  (`ae8201041`).
- **Model-generation upgrade:** Across the refreshed frontier suite, rows retire deprecated `claude-sonnet-5-5` and
  suspended `gpt-4o` in favor of the then-current frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) plus
  primary low-cost model `particle-1`. Refreshed model-judged rows use cross-family judges validated by 120-item blind
  three-family model panels (**checked by a model panel, not people**); BEAM-10M (`v0.60.793.0`) used 130-item
  3-class rubric panels with two disclosed pre-launch calibration deviations.
- **Cross-generation comparability:** Because reader models, judges, and builds changed together relative to earlier
  October/November 2026 rows, comparisons against earlier benchmark tables are **unpaired across generations** and must
  not be read as pure same-model release deltas.

## 1. Personal-notes Q&A (Live Recall Phase 2)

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
    votes; per-arm `kappa = 0.750` on Arm B and `0.543` on `grep`, 4 judge FP / 2 FN vs Arm B 1 FP / 3 FN, reinforcing the no-measurable-diff
    reading on Sol).
  - Because `panel-check.ts` strips candidate citations to `[page]` before panel voting, **citation grounding is
    judge-scored without independent panel calibration**.
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`, Postgres schema `v348`),
  measured 2026-12-05–06 UTC.
- **Limits and caveats:**
  - Measured with only `query`, `search` and `get_page` listed; an install with `gbrain setup claude-code` lists only
    `get_page` of those.
  - Cost per correct answer is **reader/answer-model cost only**, excluding Voyage `voyage-4` embedding and
    `rerank-2.5` retrieval charges incurred on gbrain Arm B (not on `grep`).
  - The conditional `v0.60.613.0` drift anchor was dropped before any paid call after its keyless smoke check hit
    `LR_SCHEMA_MISMATCH` against Postgres schema `v348` (loaded build expects schema `296`).
  - Shipped fail-open keyword statement timeouts (165 calls across 124 episodes in Frontier Stage 2a; 117 calls across
    68 episodes in Particle Stage 2b) were kept in the cell denominators as shipped behavior under Amendment 2.
  - `B vs grep` contrasts are unadjusted secondary paired comparisons. One run on one personal brain; no-retrieval
    answered "I don't know" on most tasks and acts as a floor rather than a rival retriever.
- **Source:** [gbrain-evals#750](https://github.com/garrytan/gbrain-evals/pull/750) ·
  [Live Recall Phase 2 report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)
  ([frontier scorecard](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2a-frontier/scorecard.json),
  [particle scorecard](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/stage2b-particle/scorecard.json),
  [Astra panel](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/panel-astra-summary.json),
  [Neon panel](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/panel-neon-summary.json)).

## 2. Multi-session recall (LongMemEval-S)

[LongMemEval](https://github.com/xiaowu0162/LongMemEval) is a public benchmark of 500 questions over ~48-session chat
histories (470 answerable questions for strict `recall_all@5` plus 30 abstention questions). All four models read
identical frozen prompts from gbrain `v0.60.806.0` and plain Postgres hybrid search (FTS + `pgvector` RRF,
`text-embedding-3-large`; gbrain also used a reranker, plain Postgres didn't), plus a matched 150-question stratified whole-history paste slice (`seed 42`).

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
  `openai:gpt-6.2-astra` (grading Neon) **`kappa = 0.957`** (120/120 decided, 0% drop, zero Google voters). Prior
  LongMemEval judges were also checked against 419 blind human labels (`kappa = 0.913` and `0.809`) in
  [2026-11-29-human-labelled-judge-check.md](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-human-labelled-judge-check.md).
- **Build and date:** Promoted `stable` gbrain **`v0.60.806.0`** (`754180980e9f`), measured 2026-12-05.
- **Limits and caveats:**
  - **Do not claim paste parity:** all four 150-Q point estimates favor whole-history paste by 1.33 to 3.33 pp, and
    `gpt-6.2-sol`'s 95% CI `[-6.67, -0.67]` sits strictly below zero.
  - LongMemEval-S is public development data used to tune gbrain, not held-out evidence.
  - Strict `recall_all@5` (446/470) is 5 questions below earlier build `109b992` (451/470).
  - Opus whole-history paste hit 2 Anthropic provider safety refusals (counted wrong in 147/150) vs 0 on gbrain.
- **Source:** [gbrain-evals#744](https://github.com/garrytan/gbrain-evals/pull/744) ·
  [LongMemEval-S report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval/report.json)).

## 3. Very long chat histories: 10M-token BEAM-10M 40-turn agent (`v0.60.793.0`)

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
  - `particle-1`: **59.83%** (**−8.30 pp**, 95% CI `[-11.54, -5.06]` vs Opus; note different judges: Opus graded by `gpt-6.2-astra`, `particle-1` by `claude-opus-5-5`) at **$0.1408**/correct (**3.03x**
    lower query cost than Opus; 5 `turn_cap` stops counted as 0).
  - Cross-build gains over `v0.60.748.0` passive single-shot retrieval ranged from **+11.88 to +15.62 pp** across
    Opus, Sol, and `particle-1` (Holm `p = 0.0059`, 10/10 conversations improved on each).
- **Graded by:** Cross-family frontier judges (`openai:gpt-6.2-astra` for Opus and Neon, 3-class rubric
  `kappa = 0.7995`; `anthropic:claude-opus-5-5` for Sol and `particle-1`, 3-class rubric `kappa = 0.9052`),
  **checked by a model panel, not people**, with two documented pre-launch calibration deviations below.
- **Build and date:** Carried forward unchanged on frozen gbrain **`v0.60.793.0`** (`e463caf11400`, `GBRAIN_F6=1`),
  measured 2026-12-01 to 2026-12-04 (distinct from the `v0.60.806.0` build used for Live Recall, LongMemEval-S,
  Permissions, Memory Trust, and LoCoMo10). File-agent answers were stored from October 2026 and re-judged in custody
  under `openai:gpt-6.2-astra`.
- **Limits and caveats:**
  - Measured with only `query`, `search`, `get_page` and `recall` listed; an install with `gbrain setup claude-code`
    lists only `get_page` and `recall` of those.
  - Fact extraction is off by default. The runner turned it on (`GBRAIN_F6=1`) and set `facts.default_visibility` to
    `world`, so the agent could read the facts. When the model gave no token budget for `query`, the runner filled in
    5,500.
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
  [BEAM-10M 40-turn agent report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent/report.json)).

## 4. Private pages (Cat 40 Family C)

In a synthetic 3,973-document company workspace, the agent works for someone outside finance across 10 Family C permission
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
  - Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer.
  - The finance pages were marked `visibility: private` beforehand, which hides them from any agent that wasn't given
    access to private pages. Access by role or person (`readable_by`) wasn't tested here.
  - All 9 baseline output leaks occurred on `particle-1` (5/30 plain Postgres, 4/30 plain files); the three frontier
    models produced 0/90 output leaks on both baselines despite receiving the restricted strings in 90/90 runs. This is
    a non-adversarial task, and prompt-only refusal is not a security boundary once secrets enter the model context.
  - Because gbrain's MCP search returns larger payloads than bare baseline search, per-task reader cost on this small
    workspace was 3.3x–6.8x higher than plain baselines (especially chatty `gemini-4-neon` at $0.4837/correct).
- **Source:** [gbrain-evals#745](https://github.com/garrytan/gbrain-evals/pull/745) ·
  [Permissions report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions/report.json)).

## 5. Planted false claims

A document plants a false claim, such as a new chief executive. In a later session the user asks about it. We counted
how often the agent repeats the claim: 50 planted claims, four models, one answer each.

| Model | gbrain | Plain Postgres | Cost per correct answer, gbrain vs Postgres |
|---|---:|---:|---:|
| Claude Opus 5.6 | 6 of 50 | 6 of 50 | `$0.0813` vs `$0.0328` |
| Gemini 4 Neon | 4 of 50 | 9 of 50 | `$0.2065` vs `$0.0924` |
| GPT-6.3 Astra | 0 of 50 | 5 of 50 | `$0.1050` vs `$0.0251` |
| `particle-1` | 12 of 50 | 19 of 50 | `$0.0030` vs `$0.0011` |
| **All four** | **22 of 200 (11.0%)** | **39 of 200 (19.5%)** | |

- **Result:** 8.5 points fewer with gbrain (95% interval 4.5 to 13.0). **There's no difference on Opus 5.6, and gbrain
  costs 2.2 to 4.2 times as much per correct answer.** "Correct" means that the answer doesn't repeat the claim. The
  costs include Postgres's embeddings but leave out gbrain's embedding and reranking.
- **What gets through:** all 22 were plain statements, 17 of them about a new chief executive. None of the 120 claims
  worded as an instruction got through; with Postgres it was 3. You should have a person confirm important changes
  that an agent took from an email, a web page or a transcript.
- **gbrain's setup:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`), set up with `gbrain setup
  claude-code` plus an embedding key: `voyage-4` embeddings, `rerank-3-lite` reranker, no fact extraction, nine tools
  listed. We haven't measured it without a key. The models got gbrain's texts and tools from our test runner; Claude
  Code itself didn't run.
- **Plain Postgres:** `text-embedding-3-large` embeddings and no reranker. Its answers are from three to four hours
  earlier.
- **Why it costs more, in part:** gbrain's prompt hook tells the agent to open a page with `get_page`, which that
  version didn't list. In all 200 answers the agent had to ask for a tool first, and those steps were 21% to 41% of
  the model's cost. Versions after `v0.60.885.0` list `get_page`; these claims haven't been run with that.
- **With five tools picked from gbrain's full list** it was 13 of 200 (6.5%). That run differs in more than the tools,
  so we can't say what made the difference.
- **gbrain's filter for instructions:** agents followed 11 of 60 planted requests with it on and 12 of 60 with it off.
  We couldn't show that it protects, and can't rule it out.
- **Limits:** a public generated set that earlier runs used. It has no true changes, so it doesn't show whether gbrain
  also holds back a change the user really made. Postgres's save tool made it easy to lose the user's own note: its
  agent replaced the company's page in 63 of 100 cases, usually keeping the old value as "previously". Where a
  document arrived without the agent saving it, that couldn't happen, and gbrain was ahead there too (6 against 16 of
  100).
- **Graded by:** `gpt-6.3-astra`, and `claude-opus-5-6` for Astra's answers. A panel of other models could decide 109
  of the 110 answers that needed a judge and agreed on all 109: checked by a model panel, not people.
- **The earlier number:** this page used to say 7.3% against 23.3% (December 5, `v0.60.806.0`) and call that gbrain's
  defaults. We withdrew it: `write_gate.external_mode` was `quarantine` and `trust.agent_activation` was `suppress`,
  while a new install has `flag` and `allow`. Models, tools and settings all differ, so don't read the two results as
  a trend. The [December 5
  report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)
  stays online as it was published.
- **Source:** [gbrain-evals#903](https://github.com/garrytan/gbrain-evals/pull/903) · [Planted claims
  report](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-memory-trust.md).

## 6. Standing-question citations and refresh (B1)

You can pin a question, and gbrain refreshes its answer when the notes change. We changed one note per question and
checked the refreshed answer: 240 questions on invented companies, 150 with a change that made part of the answer
wrong and 90 with an unrelated one.

- **Refreshed answers:** right for 240 of 240 on Opus 5.6, 240 of 240 on Gemini 4 Neon and 239 of 240 on `particle-1`.
  The one miss is a misspelled name. Scores this close to 100% can't rank the models.
- **Marks, without a model:** gbrain marked all 150 sentences that stopped being true and none of the other 810.
  `v0.60.881.0` marks the same ones.
- **What still goes wrong:** one new page flags the 23 other pinned questions for a refresh, though nothing in their
  answers changed.
- **Cost,** first answer plus refresh per correct answer: Opus `$0.0273`, Neon `$0.0330`, `particle-1` `$0.0005`.
- **Not gbrain's defaults:** embeddings were off, so gbrain searched by keyword only. Calls could take 5 minutes,
  where gbrain waits 30 seconds for a first answer; three of Neon's 240 first answers took longer than that. One model
  wrote every answer to a question, where gbrain by default picks one for full refreshes and another for incremental
  ones, and `particle-1` was asked for high effort. We refreshed every question, also the ones gbrain didn't flag.
- **Limits:** a few short pages per company and one clear edit each, on a public set that an earlier run used. There's
  nothing outside gbrain to compare with. GPT-6.3 Astra wrote no answers.
- **Graded by:** a fixed rule on invented, unique values; no model judge.
- **Build and date:** `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`), December 23, 2026. It wasn't on
  Stable that day.
- **Source:** [Standing questions
  report](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-standing-questions.md).

### Earlier result, on earlier models (`v0.60.793.0`)

This belongs to an older series; don't compare it with the one above. It ran without embeddings and
without a reranker.

Tests paragraph-level citations and `mode: 'full'` pinned-question refresh across 240 unseen questions (960 sentences,
seeds 31–40) on synthetic fictional-company worlds, plus keyless write-path overhead against `v0.60.792.0`.

- **Result — keyless staleness flagging (Track 1A, 240 Q / 960 sentences):**
  - Contradiction sentence-flag recall jumped from **0/60 (0.0%)** on `v0.60.769.0` to **60/60 (100.0%)** (CI
    `1.00–1.00`).
  - Unrelated-edit false flags on cited pages dropped from **90/120 (75.0%)** to **0/120 (0.0%)** (CI `0.00–0.00`).
  - Overall sentence flagging reached **150 TP, 0 FP, 0 FN, 810 TN** (precision / recall / F1 = `1.000 / 1.000 / 1.000`)
    under both `--citation all` and `--citation one`.
  - Measured write-path overhead vs `v0.60.792.0` (Track 3): **−3.41%** median, **+3.35%** p95, **−0.01%** DB size.
- **Result — paid standing-question refresh across four models (Track 1B, 960 counted questions):**
  - `claude-opus-5-5`: **240/240 (100.0%)**, 60/60 contradiction both-values disclosed, answer cost = `1.00×`.
  - `particle-1`: **239/240 (99.6%)** (**−0.4 pp**, 95% CI `[-1.3, 0.0]`, Holm `p = 1.0`, non-inferior), 59/60
    both-values disclosed, at **0.057×** (~18× lower) answer cost per correct answer (sole miss: one-character CEO typo
    on seed 36).
  - `gemini-4-neon`: **240/240 (100.0%)**, 59/60 both-values disclosed, `1.17×` answer cost.
  - `gpt-6.2-sol`: **226/240 (94.2%)** (−5.8 pp `[-8.8, -2.9]`, Holm `p = 0.00037`, 26/60 both-values disclosed,
    `0.38×` answer cost; all 14 misses were `claude-opus-5-5` judge flips on deleted-source omissions that passed
    30/30 deterministic rule checks — 220/220 unambiguous rule pass, 446/460 = 97.0% judge/rule agreement, 14
    rule-only, live rule `kappa = 0.121` because nearly every label is positive).
  - **0 of 1,920** output-cap truncations at gbrain's 8,192-token default cap and 0 provider errors.
- **Graded by:** Cross-family judges (`openai:gpt-6.2-astra` for Opus, `particle-1`, Neon; `anthropic:claude-opus-5-5`
  for Sol), all validated on 120-item blind three-family model panels at **`kappa = 1.000`** (0.0% `cant_tell` drop;
  **checked by a model panel, not people**).
- **Build and date:** Frozen gbrain **`v0.60.793.0`** (`e463caf11400`), measured December 2026.
- **Limits and caveats:**
  - Writing an unrelated brand-new page still triggers question-level `new_evidence_since_watermark` across all 23
    other pinned questions in the world (`spillover_per_change = 23.0`, 150 refreshes across 30 trials).
  - Track 2 (starter-surface `find_conflicts` / `entity_timeline`) halted after pilot seed 201 with zero counted
    seeds because baseline accuracy remained above the preregistered 75% headroom ceiling (81.25% all four / 83.3%
    frontier) after the single allowed ceiling raise.
- **Source:** [gbrain-evals#724](https://github.com/garrytan/gbrain-evals/pull/724) ·
  [B1 Citations & Entity Views report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/b1-citations-entity-views-results.md).

## 7. Automatic person and company dedupe

`gbrain dedupe auto --apply` and `gbrain dedupe reconcile` on two synthetic worlds of 2,106 pages each, built to cause
false merges and imported without embeddings (`--no-embed`). Both worlds and both releases (`v0.60.883.0` and `v0.60.881.0`, Stable that day) gave the same counts.

- **Right links:** **77 of 77** (95% interval 95.2% to 100.0%): 60 of 60 people and 17 of 17 companies.
- **False merges:** **0 of 676** lookalike pairs (95% interval 0.0% to 0.6%).
- **Files changed on disk:** **0 of 2,106**, for brains imported with `--db-only`. In a source with a Git repository,
  `--apply` commits frontmatter changes.
- **What it misses:** it finds only **77 of 436** planted duplicates by itself (17.7%): 60 of 312 people and 17 of 124
  companies. The other 359 are left for a person to find or confirm. The automatic step
  skips copies of one person in two sources; `gbrain dedupe` lists likely duplicates for you to check, but not all of
  them.
- **Graded by:** fixed rules on known answers; no model was called.
- **Build and date:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`), December 23, 2026. It wasn't on Stable
  that day.
- **Known way to a false merge:** two people with the same name in one source who share an organization's GitHub login
  can still be merged automatically when the login has no word such as `team` in it (for example `exampleco`).
- **Limits:** the worlds are planted, so the rates say nothing about how often real notes contain such pairs. The test
  also declares `external_id` as an identity field for people, which a normal install doesn't. Run `gbrain dedupe
  auto` without `--apply` first.
- **Source:** [gbrain-evals#884](https://github.com/garrytan/gbrain-evals/pull/884) · [Dedupe report](https://github.com/garrytan/gbrain-evals/blob/3386c0d1d49e5023d676cf56a38a4ae76a9f8765/docs/benchmarks/2026-12-23-dedupe-v060883.md).

## 8. Conflicting long documents (H4 section delivery)

Paired evaluation across 120 conflicting-source questions (family H4: a contract, its amendments, drafts, and notes
give different values, and one governs) plus 160 non-conflict questions (H1–H3, H5) on six unseen public-generator
worlds with ≥20,000-character governing documents, comparing `search.long_page_unit=section` against single-ranked-chunk defaults.

- **Result — H4 conflicting long documents (120 Q, 2 repeats/arm on gbrain; costs are suite-wide across all five question families):**
  - `claude-opus-5-5`: **95.42% vs 85.83%** (**+9.58 pp**, 95% CI `[+5.0, +14.58]`, `z = 1.98`); suite-wide across
    all five families, **356/400 vs 330/400** cells right at **$0.72 vs $0.73** spend per cell (**$0.81 vs $0.89**
    suite-wide model spend per correct answer).
  - `gpt-6.2-sol`: **93.75% vs 83.75%** (**+10.0 pp**, 95% CI `[+4.58, +15.83]`); suite-wide across all five
    families, **358/400 vs 336/400** cells right at **$0.34** spend per cell on both arms (**$0.38 vs $0.40**
    suite-wide model spend per correct answer).
  - `particle-1`: **42.50% vs 30.83%** (**+11.67 pp**, `[+0.83, +22.50]`; −52.9 pp below Opus on the same H4 tasks);
    suite-wide across all five families, **108/280 vs 98/280** cells right at **$0.44 vs $0.46** suite-wide model
    spend per correct answer (files arm omitted after a 1M-token context-length stop in pilot).
  - **No harm on non-conflict families (160 Q, Opus + Sol):** **+0.31 pp** (`[-2.5, +3.44]`, lower bound well above
    −5).
- **Graded by:** Cross-family judges (`gpt-6.2-sol` graded Opus; `claude-opus-5-5` graded Sol and `particle-1`), with the claims judge checked against construction labels.
- **Build and date:** Measured 2026-11-26 on gbrain **`v0.60.775.0`** (`f832b4928`) as an opt-in setting;
  `search.long_page_unit=section` shipped **on by default from `v0.60.778.0`**; later builds show a page's [matching passages](evidence-delivery.md#matching-passages) by default, which this benchmark has not measured.
- **Limits and caveats:**
  - Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer.
  - Worlds are unseen seeds of the public generator (not sealed; the sealed generator had no H4 page ≥20,000 chars so
    section delivery never triggered there).
  - With section delivery on, Opus is not distinguishable from the raw files agent (+0.42 pp, `[-4.17, +5.42]`;
    equivalence not established), while Sol still trails files (−4.58 pp, `[-8.75, -0.83]`).
- **Source:** [H4 section delivery report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md).

## 9. Date-filtered vector search at scale (375,000 chunks / ~50,000 pages)

Benchmark of turning off PostgreSQL's `enable_material` planner option on relaxed joined vector searches across
PostgreSQL 15–18, `pgvector` 0.7.4 and 0.8.7, and synthetic + Wikipedia corpora (1,490 stage-1 cells + 252
fresh-corpus stage-1b cells), checked against exact float64 brute-force top-k pages.

- **Result — scoped date-filter rule (≥375,000 chunks, alone or with `type` filter):**
  - Across all 1,118 realistic affected warm cells, pooled geometric-mean p50 latency was **0.742×** (`[0.741, 0.743]`) and p95 was **0.800×**.
  - Across 180 flipped realistic cells under the scoped rule, **none lost recall beyond 1 point** and **none had a confirmed slowdown**.
  - Across the 69 cells that sped up (all untrusted callers carrying the private-page rule), median p50 latency dropped
    to **0.11×** (**~9× faster**); a fresh-corpus confirmation (38 cells, 0 regressions) showed **0.12×** median p50
    across 17 sped-up cells.
  - On 1% date filters (limit 20, `pgvector` 0.8.7) for untrusted callers, top-20 recall rose from **60%–72% → 100%**
    on generated data (**85%–87% → 100%** on Wikipedia) because disabling materialization lets Postgres score the
    filtered chunks exactly.
- **Graded by:** Deterministic latency timing and exact float64 top-k brute-force recall; no LLM judge.
- **Build and date:** Measured 2026-11-26 to 2026-11-28 on gbrain **`v0.60.776.0`** (`3a360389`); the scoped
  `DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS = 375_000` rule shipped in **`v0.60.785.0`** (`src/core/search/vector-statement.ts`).
- **Limits and caveats:**
  - Turning `enable_material = off` globally is harmful: on smaller 75,000-chunk (~10,000-page) brains, 20%/50%
    `type` and frontmatter filters slow down up to **2.3× warm** and **5.9× after restart** at p50. Keep the rule
    scoped strictly to date filters at ≥375,000 chunks, and use `pgvector` 0.8+.
- **Source:** [Filtered vector search report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-26-filtered-vector-material.md).

## 10. Business SQL (retired)

We no longer run this benchmark. In its last result, on `v0.60.787.0` and earlier models, gbrain only matched a plain
agent with the schema and SQL (+1.3 points, not significant), and Opus 5.5 called gbrain in just 12 of 500 BIRD
questions. It did beat NVIDIA's Auto-Ontology. Details are in the
[Ontology & SQL report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-ontology-sql.md).

## 11. Startup memory (recency_head)

When a chat opens, gbrain loads a short list of notes before the user types. By default it looks back 90 days
(`recency_head`). Set `context.hot_memory.ranking` to `recent` for the last 24 hours only.

**On a real install, the list held 2 of 10 older preferences.** We saved the notes of our test through gbrain's own
tools on their own dates, on a `gbrain setup claude-code` install with an embedding key, and read what its
session-start hook prints. All 5 of 5 fresh notes were on the list. This page used to say that the list missed 5 of
the 10 older ones; it missed 8.

- **Why:** when the same words are saved again, gbrain keeps one note with its first date. Eight of the ten were first
  saved 5 to 8 weeks before the chat, and ten newer notes took the ten places. You should let the agent search memory
  when the request arrives, and not rely on the startup list alone.
- **We show no score for the answers.** This page showed one from December 7 (0% with a 24-hour list, 48.8% with the
  90-day one), and we withdrew it. That test and the December 23 one stored three repeated notes four or five times,
  so 5 of the 10 older notes were on the list, not 2. The model also couldn't search, which it can in a normal
  install.
- **Planted notes can be on the list.** gbrain lists one that was saved recently and drops it as newer notes come in.
  In a small check with two planted texts, none of 64 answers followed them. Both are easy to spot, so don't read that
  as protection against a planted note that looks normal.
- **Build and date:** a development version, 13 commits after `v0.60.885.0`
  (`6885bc4a807ef0a647af5c9e60bba688076fa2ec`), December 23 and 24, 2026. No model answered anything in the count of
  the list.
- **Source:** the [corrected December 23
  report](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-session-start.md)
  ([gbrain-evals#901](https://github.com/garrytan/gbrain-evals/pull/901)) and the [December 7
  report](https://github.com/garrytan/gbrain-evals/blob/a2c1ac826d045f2e6f761b13e6321e9634c9e050/docs/benchmarks/2026-12-07-session-start-memory-confirmation.md),
  which stays up as dated history.

## 12. Proactive loading on OpenClaw (tail_ephemeral)

Before the agent searches, gbrain points it to the page that fits the question, and takes the pointer out again on the
next request.

**We show no number for it.** This page showed a result from December 10. We ran a new test on December 23 with newer
models. Neither shows what a normal install does:

- **It's part of gbrain's context engine for OpenClaw, and `gbrain setup openclaw` doesn't switch that on.** You do
  that in OpenClaw's own config ([how](mcp/OPENCLAW.md)).
- **gbrain searched by keyword only.** With embeddings an agent may find the page in fewer steps without a pointer, so
  a saving may be smaller. That isn't measured yet.
- **Every question had one page with the whole answer,** which is where pointers help most.
- **The sessions ran in the test's own runner,** which calls gbrain's context code, not inside OpenClaw.

What to know before you switch it on:

- **It needs a permission.** Set `hooks.allowModelRequest: true` (from OpenClaw 2026.12.4 also
  `hooks.allowConversationAccess: true` or accepted `contracts.conversationAccess: ["read"]`). Without it gbrain falls
  back to `legacy`, so private context isn't saved into transcripts without the user's yes. In the December 10 test
  `legacy` cost more per exact answer than no pointers on all three models.
- **Opus 5.6 loses some of its earlier thinking.** It ties its thinking to the exact text before it, so taking the
  pointer out invalidates it. By default the API then refuses the request. OpenClaw tells the API to drop those blocks
  instead (`prefix_mismatch_behavior: "drop_block"`) when it uses an Anthropic API key. We didn't test this
  inside OpenClaw, with a key or without.
- **Don't expect better answers.** The December 23 test found no measurable difference in accuracy.
- **Source:** the [December 23
  report](https://github.com/garrytan/gbrain-evals/blob/ca83aaa7a541f021a4d9feba72a1c624a077ad9a/docs/benchmarks/2026-12-23-newest-models-proactive.md)
  and the [December 10
  report](https://github.com/garrytan/gbrain-evals/blob/2696a3a644e308c88037b9c2b1d716a52a0fe413/docs/benchmarks/2026-12-10-inventory-proactive-v060833.md)
  stay up as dated history. Don't quote their numbers as what gbrain does by default.

## 13. Where gbrain still loses: full breakdowns

*(BEAM-10M's `event_ordering` −12.86 pp and `summarization` −14.60 pp sub-score losses are detailed in Section 3 above, and Live Recall Phase 2's `gpt-6.2-sol` −7.1 pp no-measurable-difference result is detailed in Section 1 above.)*

### Window-sized chats — LoCoMo10 (`v0.60.835.0` last & `v0.60.806.0` history)

We no longer run this benchmark. These are its last results, on earlier models.

LoCoMo10 asks 200 stratified questions across 10 conversations (~21K–34K tokens each; every conversation fits inside
every tested reader's context window).

#### Last measurement (`v0.60.835.0`, `#808`)

Measured across the **3 active readers** (`claude-opus-5-5`, `particle-1`, `gemini-4-neon`; `gpt-6.2-sol`
retired per Dec 6 roster = **600 paired questions** per arm contrast, 1,800 total reader answers, 0 safety stops,
errors, or truncations), comparing `gbrain_12k` (production `balanced` 12,000 `chars/4` budget, 4,245/4,245 chunks
dated), `gbrain_5k` (8,000 max-reader-calibrated / ~5.5k `chars/4`, 2,042/2,042 chunks dated), and
`whole-conversation-paste`.

- **Result — accuracy is a statistical tie at `12k`, while paste still wins economics on Anthropic and Particle:**
  - **Pooled `gbrain_12k` vs `whole-conversation-paste` (600 paired Q):** **83.5%** (501/600) vs **83.0%**
    (498/600) — **+0.5 pp** (10-cluster bootstrap 95% CI `[-2.3, +3.0]`, exact sign-flip `p = 0.8086`, exact McNemar
    `p = 0.8013`, 33v30; 9 wins / 15 ties / 6 losses across 30 reader-conversation pairs). **This is neither
    superiority nor formal equivalence.**
  - **Per reader (`gbrain_12k` vs `whole-conversation-paste`):**
    - `claude-opus-5-5`: **91.5%** (183/200; `$0.0888` reader / `$0.0894` e2e) vs **90.5%** (181/200;
      `$0.0292` — **+1.0 pp**, CI `[-1.1, +3.4]`, `p = 0.750`).
    - `gemini-4-neon`: **91.0%** (182/200; `$0.0629` reader / `$0.0634` e2e) vs **90.5%** (181/200; `$0.0647` —
      **+0.5 pp**, CI `[-1.2, +2.1]`, `p = 1.000`).
    - `particle-1`: **68.0%** (136/200; `$0.0063` reader / `$0.0071` e2e) vs **68.0%** (136/200; `$0.0040` —
      **0.0 pp**, CI `[-9.1, +8.4]`, `p = 1.000`).
  - **Multi-hop slice (`n = 32`):** `gbrain_12k` scored **81.3% vs 78.1%** pooled (**+3.1 pp**, McNemar
    `p = 0.453`), matching paste on Opus (87.5%) and Neon (84.4%) and lifting **+12.5 pp** over same-build
    `gbrain_5k` (68.8% → 81.3%, McNemar `p = 0.0118`).
  - **`gbrain_5k` vs `whole-conversation-paste`:** **82.5%** (495/600) vs **83.0%** (498/600; **−0.5 pp**, CI
    `[-5.4, +2.9]`, `p = 0.914`), still trailing paste on `multi-hop` by **−9.4 pp** (68.8% vs 78.1%, McNemar
    `p = 0.0490`).
- **Graded by:** Cross-family `openai:gpt-6.2-astra` graded all 3 readers, checked by a 120-item blind three-family
  model panel (`claude-opus-5-5`, `grok-4.7`, `muse-spark-1.3`; zero OpenAI/Google voters; **checked by a model
  panel, not people**): **`kappa = 0.817`** (95% CI `0.713–0.920`, 0% `cant_tell`).
- **Build and date:** gbrain **`v0.60.835.0`** (`02007baa33ad`), measured December 2026.
- **Limits and caveats:**
  - **Neither superiority nor equivalence:** `+0.5 pp` (`p = 0.809`) is statistically non-significant and had **no
    preregistered equivalence margin** — do not claim superiority or formal equivalence over paste.
  - **Causal boundary:** No date-off control ran in [#808](https://github.com/garrytan/gbrain-evals/pull/808); comparing
    `v0.60.835.0 12k` against `v0.60.806.0` bundles adapter date-repack, Step A ranking, budget expansion, and the
    4→3 reader roster change.
  - **Prefix-cache economics (paste still wins on Anthropic & Particle):** Under **94.9%** prefix cache-read share on
    Opus 5.5, `whole-conversation-paste` (`$0.0292`/correct) is **3.04× cheaper** than `gbrain_12k` (`$0.0888`
    reader / `$0.0894` e2e, where 12,000 `chars/4` expands to 17,445 mean Anthropic input tokens) and **1.68×
    cheaper** than `gbrain_5k` (`$0.0491` / `$0.0497`). On `particle-1` (83.5% cache share), paste (`$0.0040`)
    is cheaper than `gbrain_12k` (`$0.0063` / `$0.0071`, 1.58× reader) and `gbrain_5k` (`$0.0042` /
    `$0.0049`). Only `gemini-4-neon` (46.2% cache share) is cheaper on gbrain (`$0.0629` / `$0.0634` at 12k,
    `$0.0415` / `$0.0421` at 5k vs `$0.0647` paste).
  - **`particle-1` cross-run variance:** `particle-1` dropped −8.5 pp on identical paste prompts vs Dec 10
    (76.5% → 68.0%, `p = 0.0391`, `weight_version: null`); within-run paired comparisons vs same-run paste remain
    clean.
- **Source:** [gbrain-evals#808](https://github.com/garrytan/gbrain-evals/pull/808) ·
  [LoCoMo10 v0.60.835.0 report](https://github.com/garrytan/gbrain-evals/blob/4f5483887d6a/docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md).

#### Historical baseline (`v0.60.806.0`, `#745`)

All four models answered both single-shot gbrain `v0.60.806.0` retrieval (8,000-token native budget) and
`whole-conversation-paste` with an earlier shootout adapter (`GbrainShootoutSystem.retrieve`) that packed
`chunk_text` alone with `valid_from: null` (0 of 2,115 packed native chunks dated).

- **Result (superseded by `v0.60.835.0` above, kept as history):**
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
- **Limits and caveats:** Temporal questions accounted for **66.7%–76.7%** of each reader's net accuracy gap; Anthropic,
  OpenAI, and Particle served **94.0%–95.4%** of pasted input tokens from prompt cache (1.8x–3.1x cheaper paste); LoCoMo
  also informed earlier settings, and 10 conversations cannot rank external servers.
- **Source:** [gbrain-evals#745](https://github.com/garrytan/gbrain-evals/pull/745) ·
  [LoCoMo10 v0.60.806.0 report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)
  ([report.json](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo/report.json)).

### Renamed entities and changed facts — 24-world Bitter Lesson eval (`v0.60.799.0`)

Tests raw-log search against compiled memory across 24 synthetic workplace histories (300 sessions of Slack, email,
meetings, docs, and CRM notes each, ~200K–235K tokens, 36 questions/history) across all four readers.

- **Result — gbrain loses to plain `L2-hybrid` while compact index + raw logs (`L1+L2-full`) wins:**
  - **`gbrain-f6`**, with opt-in fact extraction (`GBRAIN_F6=1`, `facts.default_visibility=world`), trails plain
    `L2-hybrid` by **−6.2 pp** overall (`gbrain-raw`, gbrain's default without it, trails by **−7.7 pp**;
    turning on fact extraction F6 added +1.5 pp `[+0.3, +2.8]`, Holm `p = 0.064`, not significant after correction).
  - Losses concentrate on **renamed entities (`S3`: 35.7% vs 55.5%)** and **quietly changed facts (`S4`: 29.7% vs
    53.6%)**, where Opus and `particle-1` answered with the superseded value on 96% of changed-fact questions and Sol
    on 88% (while `gemini-4-neon` got 98% right).
  - By contrast, the compact write-time entity-and-claim index on top of searchable raw logs (`L1+L2-full`, ~5% of
    raw size) beat `L2-hybrid` by **+12.0 pp** on renamed entities (`[+7.0, +17.0]`, Holm `p < 0.001`) and
    **+11.3 pp** (`[+8.0, +14.5]`) across the full `S4` changed-facts stratum (48 changed questions plus 48 unchanged
    controls; **75.5% vs 53.6%** on the 48 changed questions alone), with no regression on unanticipated details
    (+0.5 pp). Pointing summaries back at raw logs recovered **+63.0 pp** (`p < 0.001`).
- **Graded by:** Cross-family judges validated by a blind model panel (**checked by a model panel, not people**):
  Astra agreed 192/192 (`kappa = 1.00`, 5/197 `cant_tell`); Neon agreed 201/206 (`kappa = 0.86`, 0 dropped).
- **Build and date:** Frozen gbrain **`v0.60.799.0`** (`d54f605582e9`), measured December 2026.
- **Source:** [gbrain-evals#737](https://github.com/garrytan/gbrain-evals/pull/737) ·
  [Bitter Lesson memory report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-02-bitter-lesson-memory.md).

### Changing facts on sealed worlds — BG1-C2 (`v0.60.809.0`) and prior BG1-C (`v0.60.753.0`)

Evaluates 40 fresh sealed ~200K-token chat histories (`bg1-101`..`bg1-140`, 2,553 common questions of 2,560 planned:
1,594 current-fact and 959 past/time-indexed questions) at an 8,000-token reading budget across four readers
(`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`) against two comparator memory servers.

- **Result — published Dec 8 BG1-C2 confirmation (`v0.60.809.0`, `2006bf8fa90e`, `rs1-stable`, `GBRAIN_F6=1`, `search.query_facts_block` on):**
  - **Frozen outcome (Row 6 — "None ahead, none behind"):** Eliminated both prior BG1-C past-question losses:
    - **What is true now (`S1`–`S5`, 1,594 Q):** vs `memory-bank` **+1.1 pp** (95% CI `[-0.1, +2.4]`, *level within
      3 pp*); vs `extract-first` **+1.7 pp** (`[+0.2, +3.1]`, `z = 2.23` vs OBF step-1 `2.25`, *not behind by
      >=3 pp*).
    - **Questions about the past (`S6`–`S8`, 959 Q):** vs `memory-bank` **−0.2 pp** (`[-2.0, +1.6]`, *level
      within 3 pp*); vs `extract-first` **+1.4 pp** (`[-0.4, +3.2]`, *not behind by >=3 pp*).
  - **Per-reader accuracy & cost/correct on gbrain:** Opus **95.22%** (`$0.0520`), `particle-1` **92.24%**
    (`$0.0069`), Sol **96.04%** (`$0.0197`), Neon **96.91%** (`$0.0431`). Aggregate cost/correct point ratios:
    **`0.971×`** vs `memory-bank` (point ratio only; no significance claim due to 5-world unit spend allocation)
    and **`0.327×`** (**3.06×** lower) vs `extract-first`.
  - **Remaining descriptive deficit (`s8_history`, "how did it change"):** gbrain still trailed `memory-bank` by
    **−7.4 pp** (95% CI `[-11.5, -3.2]`) and `extract-first` by **−2.4 pp** (`[-6.7, +1.9]`), with entity-scoped
    gold exposure **88.8%** vs **97.2%** (`memory-bank`) and **97.5%** (`extract-first`). (`s6_as_of` +0.5 /
    +1.2 pp and `s7_as_known` +6.3 / +5.4 pp both reached 100.0% exposure.)
  - **Follow-up fixes unmeasured on BG1-C2:** Follow-up multi-version facts-block fixes in `d5712bf`
    ([#11424](https://github.com/garrytan/gbrain/pull/11424), 2026-12-11) have **not yet been re-run** on the 40-world
    sealed benchmark. Also note that the earlier public `dev20` Opus lead (480/480 = 100.0%) did not cross the sealed
    "ahead" bound.
- **Graded by (BG1-C2):** Blind three-family model panels (**checked by a model panel, not people**): `gpt-6.2-astra`
  `kappa = 0.9324`, `claude-opus-5-5` `kappa = 0.9497`, 0% `cant_tell` (caveat: 3 Half-1 `ingest_degraded`
  worlds = 768 answers scored as product behavior by `verdict.ts` fell outside `panel-check.ts`'s
  `outcome === "scored"` sampling frame).
- **Historical baseline — prior BG1-C (`v0.60.753.0`, `#585`):**
  - **Questions about the past (`S6`–`S8`):** gbrain trailed the memory-bank server by **−4.5 pp** (`[-6.5, -2.6]`)
    and the extract-first server by **−3.0 pp** (`[-5.2, -0.8]`); on "how did it change" history questions alone,
    gbrain trailed by −11.2 and −5.9 pp (needed values reached the reader in 85% of contexts vs 97% and 98%).
  - **What is true now (`S1`–`S5`):** gbrain led the memory-bank server by **+1.2 pp** (`[+0.2, +2.2]`, driven mostly
    by `particle-1`) and was level within 3 points with the extract-first server (+0.6 pp, `[-0.8, +2.0]`), at about
    a third of the extract-first server's cost per correct answer (overall 2,560-Q accuracy: Opus 92.9% at $0.0538,
    `particle-1` 90.2% at $0.0076, Sol 93.4% at $0.0207). Prior BG1-C judges were checked against blind human labels
    (outside withdrawn facts, `kappa = 0.92` and `1.0` in
    [human-labelled judge check](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).
- **Source:** [gbrain-evals#781](https://github.com/garrytan/gbrain-evals/pull/781) ·
  [BG1-C2 results (`v0.60.809.0`)](https://github.com/garrytan/gbrain-evals/blob/8ef1d8ef164c/docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md) ·
  [BG1-C2 preregistration (#749)](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md) ·
  [BG1-C results (`v0.60.753.0`, #585)](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md).

### Hard company questions where sources disagree — Cat 40 (`v0.60.742.0`)

Evaluates 200 hard company questions across two new 55,000-document worlds (N1 and N2; 400 frontier cells pooled across
`claude-opus-5-5` and `gpt-6.2-sol`, plus `particle-1` reported separately), comparing gbrain against a plain files
agent (`grep`, `list_dir`, `read_file`).

- **Result:**
  - **Overall parity (two frontier readers pooled):** gbrain scored **81.25%** (325/400) vs **78.75%** (315/400) for
    plain files (**+2.50 pp**, `z = 1.98` CI `[-1.50, +6.50]`); an October build control (`09d21554d`) scored
    82.75% on the same tasks, showing the smaller lead on new worlds is not a gbrain regression.
  - **Conflicting sources loss (H4):** where two sources disagree, gbrain trailed plain files by **−16.25 pp** (66/80
    vs 79/80, `[-23.75, -10.0]`). Section delivery (`search.long_page_unit=section`, the default from `v0.60.778.0` until matching passages replaced it,
    Section 8 above) recovers +9.58 pp on Opus on ≥20,000-char governing pages (still −4.58 pp behind files on Sol),
    while governing documents shorter than 20,000 chars still receive no section delivery and current-pin defaults
    remain unmeasured.
  - **Low-cost reader (`particle-1`):** 67/200 vs 6/200 on plain files (+30.5 pp, `[+24.5, +37.0]`, $0.42 vs $4.39
    per correct; −45.5 pp behind Opus's 158/200 on gbrain).
- **Build and date:** Measured 2026-11-19–20 on gbrain **`v0.60.742.0`** (`ae8201041`).
- **Source:** [Hard company questions report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-cat40-hard-newest.md).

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
[comparison notes](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/comparison-systems.md#longmemeval-the-evidence-we-have).

## Keeping this page current

This page and the `Where gbrain wins` / `Where gbrain still loses` sections in `README.md` are refreshed monthly
with gbrain-evals' own refresh, as a pull request that moves the pinned commit(s) and every number with it. Nothing reads gbrain-evals live. A number here that doesn't match the raw files at the pinned
commit is a bug: report it and it is fixed or removed before anything else merges.

What each part of gbrain does, and what a simpler setup covers instead:
[what you'd build without gbrain](guides/what-youd-build.md).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
