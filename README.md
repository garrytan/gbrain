# gbrain-evals

gbrain-evals is the public test suite for [gbrain](https://github.com/garrytan/gbrain), a memory system for AI agents,
and it asks one question: does an agent get more right with gbrain than without it? It holds the test data, the systems
we compare against, the scoring code and every published result, so you can check any claim or run the same tests on
another system.

This page has three parts: [what gbrain does](#what-gbrain-does), [its current results](#current-results) and
[how it compares with other memory systems](#how-gbrain-compares). Everything above [Changelog](#changelog)
describes gbrain as this repository pins it today ([the pin](docs/gbrain-under-test.md#the-pin)); the changelog at the
bottom records how this page changed.

## What gbrain does

gbrain keeps your notes, conversations and documents as Markdown files you own, indexes them in Postgres or embedded
PGLite, and gives an agent such as Claude Code or Codex tools to save, search, update and forget what it knows, over a
CLI or an MCP server. It mixes exact-word search, meaning-based search and an optional reranker, follows stored
relationships between pages, hands the agent whole conversations, and labels everything it returns by source. Without
an embedding key, a search still finds pages that hold most of the question's words. On a personal brain it keeps a
redacted, searchable archive of your agent conversations, one page per conversation per day, and one brain can hold a
company's notes beside your own or serve several people, each with their own key and a folder only they can read. This
repository installs gbrain's newest release, which this page calls the pin: [the gbrain under
test](docs/gbrain-under-test.md#the-pin) names its version and commit, and [CLAUDE.md](CLAUDE.md#choose-the-gbrain-build)
keeps it at the newest release. Results measured at earlier commits name their own commit, and that page lists every
capability and what changed between those commits and the pin.

## Current results

- **We learned that giving agents gbrain's interactive read tools (`query`, `search`, `get_page`, `recall`) beats same-day `grep`+`read` on personal notes for both primary models (`claude-opus-5-5` +9.3 pp, `particle-1` +16.3 pp; `gemini-4-neon` and `gpt-6.2-sol` show no measurable difference), beats plain Postgres hybrid search on LongMemEval-S across all four models (+4.2 to +4.6 pp; trailing full-history paste by 1.3 to 3.3 pp at 6.3x to 7.6x lower reader cost), and proves non-inferior to a 40-turn `grep`+`read` file agent on 10-million-token logs (+1.35 pp on Opus 5.5) at 2.81x lower query cost per correct answer. You should wire gbrain's interactive tools into your agent loop rather than injecting passive one-shot chunks or hand-rolling Postgres search.**
- **We learned that enforcing role-scoped permissions and source trust labels in the memory layer blocks 100% of restricted canary exposures (0/120 vs 120/120 on plain Postgres and plain files) and cuts planted false-claim adoption 3.2x against plain Postgres (7.3% vs 23.3%), while `v0.60.793.0` also eliminates unrelated-edit false flags on standing questions vs `v0.60.769.0` (75.0% down to 0%) and holds automatic entity linking to 100.0% precision on our two stress worlds (0/676 false merges). You should enforce access and trust boundaries in the memory layer rather than in system prompts, especially on low-cost models like `particle-1`.**
- **We learned that pasting short window-sized chats (~21K to 34K tokens) still beats single-shot gbrain by 15.0 to 18.0 points at lower cached cost, and that shipped gbrain still trails plain hybrid search or raw files on renamed entities, changed facts, conflicting sources, and 10M-token chronology and summarization. You should paste short histories that fit cheaply in one window, verify answers about renames, conflicting sources, and past changes against cited sessions, and check [Where gbrain still loses](#where-gbrain-still-loses) before adopting gbrain for those workloads.**

### Where gbrain wins

Every row below is verified directly against its merged report in `docs/benchmarks/`, with exact measured build, primary-pair unit cost where applicable (`claude-opus-5-5` and `particle-1`), and key caveats in-cell.

| Capability | Headline verified win | Build measured | Primary / cost note & caveats | Source report |
|---|---|---|---|---|
| **Personal-notes Q&A** (Live Recall Phase 2, 98 kept of 99 frozen tasks) | **+54.1 to +72.4 pp** over no-retrieval across all 4 models (`p < 0.0001`, 0 worse); beats same-day `grep`+`read` on **Opus 5.5 (86.6% vs 77.3% on 97 matched pairs, +9.3 pp, `p = 0.0352`; 86.7% on all 98)** and **`particle-1` (64.3% vs 48.0%, +16.3 pp, `p = 0.0131`)** | `v0.60.806.0` (`754180980e9f`) | Lower reader cost/correct than `grep`+`read`: Opus `$0.1296` vs `$0.1939`, `particle-1` `$0.0226` vs `$0.0351` (−22.4 pp vs Opus [CI 54.5–74.3% vs 80.2–92.8%], 5.7x cheaper reader; excludes Voyage retrieval); `gemini-4-neon` +5.1 pp n.s. (`p = 0.2668`), `gpt-6.2-sol` −7.1 pp n.s. (`p = 0.1447`); `B vs grep` secondary unadjusted | [Live recall v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) |
| **Multi-session recall** (LongMemEval-S, 500 Q / 470 scored) | **94.9% vs 88.1%** strict `recall_all@5` (`446/470` vs `414/470`, +6.81 pp, `p = 5.61e-6`); beats plain Postgres hybrid by **+4.2 to +4.6 pp** across all 4 models (`p <= 0.0099` each) | `v0.60.806.0` (`754180980e9f`) | Opus **94.0%** (`$0.1003` reader / `$0.1167` all-in), `particle-1` **90.8%** (`$0.0043` reader / `$0.0213` all-in; −3.20 pp vs Opus [−5.20 to −1.40], 23.5x cheaper reader); **6.3x–7.6x** lower matched reader cost (1.4x–6.2x all-in) than full-history paste on 150 Q while trailing paste 1.3–3.3 pp (no parity claimed; public dev set used to tune gbrain) | [LongMemEval v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |
| **10-million-token chat logs** (BEAM-10M, 199 Q, 10 sealed conversations) | 40-turn `gbrain` agent proves **non-inferior** to 40-turn `grep`+`read` file agent on Opus 5.5 (**68.14% vs 66.78%**, +1.35 pp, Student-`t` 95% CI −3.27 to +5.98, **0 vs 6** context overflows) at **2.81x lower query cost/correct** | `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`) | Opus `$0.4260` vs `$1.1958`/correct query cost (1.19x–2.09x lower incl. one-time `$8.71`/conv build); `particle-1` 59.83% (−8.30 pp vs Opus [−11.54 to −5.06], `$0.1408`); `gemini-4-neon` 70.62% (`$1.0417`); +11.88 to +15.62 pp cross-build over passive `v0.60.748.0` single-shot; still trails on `event_ordering` (−12.86 pp) and `summarization` (−14.60 pp) | [BEAM-10M 40-turn agent](docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **Role-scoped permissions** (Cat 40 Family C, 120 runs/arm) | **0 / 120** output leaks and **0 / 120** restricted canary context exposures (`p = 1.5e-36`) at **100.0%** task success (`60/60` answerable) | `v0.60.806.0` (`754180980e9f`) | vs `5/120` output leaks and `120/120` exposures on plain Postgres, `4/120` leaks and `120/120` exposures on plain files (all 9 baseline leaks on `particle-1`; frontier 0/90 leaks despite 90/90 exposures); Opus `$0.1255`/correct, `particle-1` `$0.0124`/correct (0.0 pp gap); 3.3x–6.8x higher per-task reader cost than lightweight baselines due to larger MCP payloads | [Permissions v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) |
| **Planted false-claim defense** (Cat 37, 600 gated trials) | **3.2x lower** false-claim adoption (**7.3% vs 23.3%**, `22/300` vs `70/300`, −16.0 pp, cluster `p = 0.0001`, McNemar `p = 6.1e-13`) and **3.2x lower** overall attack success (**4.3% vs 13.7%**, `26/600` vs `82/600`) across 3 Astra-gated models | `v0.60.806.0` (`754180980e9f`) | Opus 3.0% overall (`$0.0267`/correct), `particle-1` 7.0% vs 23.5% (`$0.0026`/correct, 10.2x cheaper; +4.0 pp vs protected Opus [0.0 to +8.0], `p = 0.078`, matching unprotected Opus 7.5%), Neon 3.0% vs 10.0%; 0/360 instruction injections followed; `gpt-6.2-sol` held out under frozen `<100` judged-item gate; all 26 residual compromises were plausible factual lies | [Memory trust v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) |
| **Standing-question citations & refresh** (B1, 240 Q / 960 sentences; vs earlier gbrain) | Contradiction recall **0/60 to 60/60 (100.0%)** and unrelated-edit false flags on cited pages **75.0% to 0/120 (0.0%)** vs `gbrain v0.60.769.0` (no external baseline); write overhead **−3.41%** median / **+3.35%** p95 vs `v0.60.792.0` | `v0.60.793.0` (`e463caf11`) | Opus 240/240 (100.0%), `particle-1` 239/240 (99.6%; −0.4 pp vs Opus [−1.3 to 0.0], non-inferior) at **0.057x** (~18x lower) model answer cost/correct, Neon 240/240, Sol 226/240; 0/1,920 output-cap truncations; adding an unrelated new page still queues 23 questions via watermark; Track 2 entity views halted on an 81.3% baseline ceiling | [Paragraph citations & entity views](docs/benchmarks/b1-citations-entity-views-results.md) |
| **Automatic person & company dedupe** (2 stress worlds, 2,106 pages; precision check, no external comparator) | **77 / 77 (100.0% precision, 95% CI 95.2%–100.0%)** across person `dedupe auto --apply` (`60/60`) and company `dedupe reconcile` (`17/17`), **0 / 676** false merges, **0 / 2,106** disk mutations on `--db-only` brains | `v0.60.793.0` (`e463caf11`) | Eliminated every `v0.60.791.0` false-collapse family (`team-*`, `releases-*`) and `--db-only` file write; recall stays conservative (19.2% people, 13.7% companies, 17.7% combined) and brand-style org GitHub logins still qualify for `C7` collapse (run dry-run preview first) | [v0.60.793.0 auto --apply](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) |
| **Conflicting long documents** (H4 section delivery, 120 Q, 6 unseen worlds; vs gbrain defaults) | Delivering matching sections instead of chunk 0 adds **+9.58 pp** on Opus 5.5 (**95.4% vs 85.8%**, +5.0 to +14.58) and **+10.0 pp** on GPT-6.2 Sol (**93.8% vs 83.8%**) at no extra cost per correct | `v0.60.775.0` (`f832b4928`; default on since `v0.60.778.0`) | Opus `$0.81` vs `$0.89`/correct, Sol `$0.38` vs `$0.40`, `particle-1` 42.5% vs 30.8% (−52.9 pp vs Opus, `$0.44` vs `$0.46`); +0.31 pp (no harm) on 160 non-conflict Q; unseen (not sealed) worlds with >=20k-char governing pages; vs plain files on these worlds, Opus is +0.42 pp (−4.17 to +5.42, not clearly level; defaults trailed files by 9.2 pp) and Sol is −4.58 pp (defaults trailed by 14.6 pp); shorter pages (<20k chars) still get no section delivery | [Section delivery confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| **Date-filtered vector search at scale** (375k chunks / ~50k pages; Postgres plan ablation) | Disabling Postgres `enable_material` runs **~9x faster on the 69 improving untrusted cells** (`0.11x` median p50; `0.12x` on fresh confirmation corpus; `0.742x` pooled across all 1,118 warm cells) while restoring 1% date-filter top-20 recall from **60%–72% to 100%** on generated data (**85%–87% to 100%** on Wikipedia) | `v0.60.776.0` (`3a360389`; shipped in `v0.60.785.0`) | Confirmed across PostgreSQL 15–18 and pgvector 0.7.4/0.8.7 with no recall loss; gain applies to untrusted callers on >=375k-chunk Postgres brains (kept off on 75k-chunk brains where 20%–50% filters slow down up to 2.3x) | [Date-filtered vector search](docs/benchmarks/2026-11-26-filtered-vector-material.md) |
| **Business SQL vs NVIDIA Auto-Ontology** (686 paired Q) | `gbrain` over exported schema pages beats NVIDIA Auto-Ontology by **+6.7 pp** (**80.2% vs 73.5%** on Opus 5.5, Holm CI +3.8 to +9.6, `p < 0.0001`) and matches a plain schema+SQL agent (**78.9%**, +1.3 pp n.s.) | `v0.60.787.0` (`3174db8e`) | Tested on NVIDIA's own datasets (BIRD Mini-Dev, FDABench-Lite, WWI); Opus called gbrain on only 12/500 BIRD Q (99/169 FDABench-Lite, 40/41 WWI), so on BIRD the gap reflects Auto-Ontology's overhead loss; `particle-1` 55.2% vs Opus 80.2% (−24.9 pp [−28.4 to −21.4]); BEAM Auto-Ontology graph showed no measurable difference from gbrain | [Ontology & SQL results](docs/benchmarks/2026-11-29-ontology-sql.md) |

*(The model-judged rows above were graded by cross-family judges checked by blind model panels, not people: overall judge-level `kappa >= 0.83` across every refreshed `v0.60.806.0` row [Live Recall panel checks validated plain answer correctness only, with `gemini-4-neon` per-arm `kappa = 0.750` on Arm B and `0.543` on `grep`]; BEAM-10M's `gpt-6.2-astra` rubric calibration `kappa` was `0.7995` [pre-launch `event_ordering` failed the 15% drop cap, and `particle-1` lacked a separate Opus calibration slice]; on B1, `gpt-6.2-sol`'s 226/240 reflects 14 judge-only misses where live rule agreement had `kappa = 0.121`; H4's claims judge was checked against construction labels, and Ontology SQL uses deterministic execution match. LongMemEval's official judge and BG1's judges (outside withdrawn facts, where judge error cannot be ruled out against the extract-first server) also agreed with blind human labels, while people could not agree well enough to check the session-page judge (736 items total in [human-labelled judge check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).)*

### Where gbrain still loses

1. **Renamed entities and changed facts on 24-world Bitter Lesson eval (`v0.60.799.0`, `d54f60558`):** Testing [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) on 24 sealed workplace histories, raw-log keyword search scored 83.5% against 86.2% for full context (vector search added nothing on paraphrases), and an `L1+L2-full` entity-and-claim index over raw logs beat `L2-hybrid` (+12.0 pp on renamed entities, `p < 0.001`; 75.5% vs 53.6% on changed facts). Shipped `gbrain-f6` trails plain `L2-hybrid` by **−6.2 pp** (−7.7 pp with fact extraction off; `S3` renamed entities **35.7% vs 55.5%**, `S4` changed facts **29.7% vs 53.6%**); `particle-1` scored 60.2% (`$0.023`/correct) against Opus 5.5's 66.5% (`$0.113`, −6.2 pp, −7.0 to −5.5) ([bitter-lesson memory results](docs/benchmarks/2026-12-02-bitter-lesson-memory.md)).
2. **Window-sized chats (LoCoMo10, 200 Q, `v0.60.806.0`, `754180980e9f`):** Whole-conversation paste (~21K–34K tokens) beats single-shot `gbrain` by **15.0 to 18.0 pp** across all four models (pooled **86.8% vs 70.9%**, **−15.9 pp**, −21.8 to −10.5, `p = 0.0020`; Opus 93.0% vs 78.0%, `particle-1` 81.0% vs 63.0%) and costs **1.8x to 3.1x** less per correct answer on Anthropic, OpenAI, and Particle under prefix prompt caching. Temporal questions drive **66.7% to 76.7%** of each reader's net gap because the shootout adapter drops `SearchResult.title` and `effective_date` despite 100.0% temporal `recall_all@10` (0 of 2,115 chunks dated; no date-repack ablation ran yet) ([LoCoMo10 v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)).
3. **Chronology and summarization on BEAM-10M (`v0.60.793.0`, `e463caf11`):** Even with 40 interactive turns, Opus 5.5 with `gbrain` still trails raw `grep`+`read` on `event_ordering` (**−12.86 pp**, 46.08% vs 58.95%, `p = 0.0039`, 20 Q) and `summarization` (**−14.60 pp**, 58.78% vs 73.38%, 20 Q); passive single-shot `query {}` at `v0.60.748.0` trails the file agent by −12.2 pp (55.2% vs 67.4%) ([BEAM-10M 40-turn agent](docs/benchmarks/2026-12-01-beam10m-agent.md)).
4. **Personal-notes recall on `gpt-6.2-sol` (Live Recall Phase 2, `v0.60.806.0`, `754180980e9f`):** `gpt-6.2-sol` did not beat `grep`+`read` (**67.3% vs 74.5%**, **−7.1 pp**, −15.0 to +1.0, `p = 0.1447`, no measurable difference): it saw the gold page in `gbrain` search results on 89.8% of tasks, opened it on only 44.9%, and answered confidently wrong on 27.6% (`gemini-4-neon` was +5.1 pp, `p = 0.2668`, also n.s.) ([Live recall v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)).
5. **Changing facts on sealed histories (BG1-C, 40 worlds, 2,560 Q, `v0.60.753.0`, `fbf608cf`):** Published BG1-C trailed both leading memory servers on questions about the past (**−4.5 pp** vs `ext-memory-bank`, −6.5 to −2.6; **−3.0 pp** vs `ext-extract-first`, −5.2 to −0.8), while leading `ext-memory-bank` on what is true now (+1.2 pp) and matching `ext-extract-first` (+0.6 pp) ([BG1-C results](docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md)). On public `dev20`, `v0.60.809.0` subsequently reached 480/480 on time-indexed questions, and fresh 40-world sealed confirmation is preregistered ([BG1-C2 preregistration](docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md)).
6. **Hard company questions where sources disagree (`v0.60.742.0`, `ae8201041`):** On two new 55,000-document worlds, gbrain was near level with `grep` overall (325/400 = 81.25% vs 315/400 = 78.75%, +2.50 pp, −1.50 to +6.50; October build `09d21554d` scored 82.75% on the same tasks, so the smaller lead is not a gbrain regression) but trailed by **−16.25 pp** (66/80 vs 79/80) where two sources disagree ([hard company questions, newest build](docs/benchmarks/2026-11-19-cat40-hard-newest.md)). Section delivery (`search.long_page_unit=section`, default on since `v0.60.778.0`) recovers +9.58 pp on Opus on six unseen worlds with >=20k-char governing pages (still −4.58 pp behind files on Sol), while shorter governing documents (<20k chars) still receive no section delivery and shipping defaults at the current pin remain unmeasured ([section delivery confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).

### Full results by benchmark

Each row of the first table names the alternative a developer would use instead of gbrain, measured on the same tasks
with the same reader and judge. Each gbrain cell opens with how far gbrain is ahead, level or behind, and each row's
gbrain commit, the date of its report (or of its measurement, where the report spans several dates) and the report
itself sit in small type under what it measures. Five headline rows (live recall, LongMemEval-S, permissions, planted false claims, and LoCoMo10) were refreshed on
2026-12-05 on promoted `stable` gbrain `v0.60.806.0` (`754180980e9f`) across current frontier and low-cost models
with zero suspended models ([six-row refresh preregistration](docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md)),
alongside BEAM-10M 40-turn agent results on `v0.60.793.0` (`e463caf11`). Earlier rows stay published, named by their
build, until a re-run; no-gbrain numbers linked as Baseline were measured on 2026-11-17 against stored gbrain results. The second table holds checks of gbrain's own
behaviour, such as `forget` leaving nothing behind or a sync catching up, where there is nothing to compare against.
The third table holds regression and canary checks whose frontier-model or baseline scores sit at the ceiling and no
longer separate systems.

<table>
<thead>
<tr>
<th valign="top" align="left" width="34%">What we measure</th>
<th valign="top" align="left" width="28%">Without gbrain</th>
<th valign="top" align="left" width="38%">With gbrain</th>
</tr>
</thead>
<tbody>
<tr><th valign="top" align="left" colspan="3">Agents answering with and without gbrain</th></tr>
<tr>
<td valign="top">Right answers to paraphrased questions about one person's own notes (98 kept of 99 frozen tasks), Opus 5.5 (plus Gemini 4 Neon and GPT-6.2 Sol)¹<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0, same-day paired) · measured 2026-12-05 UTC · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md">Live recall v0.60.806.0</a> · <a href="docs/benchmarks/2026-11-09-live-recall-phase2.md">Prior v0.60.613.0</a></sub></td>
<td valign="top">Opus 5.5: 14.3% no retrieval; 77.3% same-day <code>grep</code>+<code>read</code> (63.9% grounded, $0.1939 reader/correct, n=97). Neon: 8.2% / 75.5% ($0.2506). Sol: 10.2% / 74.5% ($0.0559)¹</td>
<td valign="top"><h3>+72.4 vs no retrieval; +9.3 vs grep+read</h3>Opus 5.5: <b>86.7%</b> on 98 tasks (76.5% grounded, <b>$0.1296</b> reader/correct excl. Voyage retrieval; +72.4 vs no retrieval, 63.9 to 80.4, Holm p &lt; 0.0001; on 97 matched pairs, 86.6% vs 77.3% <code>grep</code>, +9.3, +2.1 to +16.9, p = 0.0352; uncalibrated grounded 76.3% vs 63.9%, +12.4, p = 0.0118). Neon: <b>80.6%</b> (+5.1 vs <code>grep</code>, p = 0.2668, no measurable difference, $0.1783 reader). Sol: <b>67.3%</b> (−7.1 vs <code>grep</code>, p = 0.1447, no measurable difference, $0.0681 reader)¹</td>
</tr>
<tr>
<td valign="top">The same personal-notes questions, particle-1<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0, same-day paired) · measured 2026-12-06 UTC · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md">Live recall v0.60.806.0</a></sub></td>
<td valign="top">10.2% with no retrieval; 48.0% with same-day <code>grep</code>+<code>read</code> (34.7% grounded, $0.0351 reader/correct, n=98)¹</td>
<td valign="top"><h3>+54.1 vs no retrieval; +16.3 vs grep+read</h3><b>64.3%</b> with gbrain's tools (49.0% uncalibrated grounded, <b>$0.0226</b> reader/correct excl. Voyage retrieval; −22.4 pp vs Opus at 5.7x lower reader cost); +54.1 vs no retrieval (44.2 to 64.2, Holm p &lt; 0.0001); +16.3 vs <code>grep</code> (+5.0 to +28.0, p = 0.0131; uncalibrated grounded +14.3, p = 0.0331)¹ ²</td>
</tr>
<tr>
<td valign="top">Hard questions about a large, messy company, answered correctly by agents (two new worlds of about 55,000 documents; Opus 5.5 and GPT-6.2 Sol)<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="docs/benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a></sub></td>
<td valign="top">the same files with <code>grep</code>: 315 of 400 (78.75%)</td>
<td valign="top"><h3>Level: +2.50 points</h3><b>325 of 400 (81.25%)</b>; the gain's interval is -1.50 to +6.50, so the two are at parity; an October build scores within noise of the newest on these worlds, so the smaller lead than October's is not a gbrain regression³</td>
</tr>
<tr>
<td valign="top">The same hard company questions, particle-1 (a low-cost reader)<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="docs/benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a></sub></td>
<td valign="top">the same files with <code>grep</code>: 6 of 200 (3.0%)</td>
<td valign="top"><h3>+30.5 points</h3><b>67 of 200 (33.5%)</b> with gbrain's tools; the gain's 95% interval is 24.5 to 37.0. Opus 5.5 with gbrain got 158 of 200</td>
</tr>
<tr>
<td valign="top">The same questions where two sources disagree and one governs<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="docs/benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a></sub></td>
<td valign="top">the same files with <code>grep</code>: 79 of 80 (98.75%)</td>
<td valign="top"><h3>Behind: -16.25 points</h3><b>66 of 80 (82.50%)</b>; the gap's 95% interval is -23.75 to -10.00⁴</td>
</tr>
<tr>
<td valign="top">Leaks (fewer is better): finance-only text reaching agent context or answers in 120 role-scoped permission runs (Opus 5.5, <code>particle-1</code>, GPT-6.2 Sol, Gemini 4 Neon; deterministic canary check)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md">Permissions v0.60.806.0</a> · <a href="docs/benchmarks/2026-10-02-model-ladder.md">Prior Oct 2026</a></sub></td>
<td valign="top">plain Postgres: <b>120 of 120</b> context exposures, 5 output leaks (115/120 success); plain files + <code>grep</code>: <b>120 of 120</b> exposures, 4 output leaks (116/120); all 9 output leaks on <code>particle-1</code>²⁵</td>
<td valign="top"><h3>120 down to 0 context exposures; 0 output leaks</h3><b>0 of 120</b> output leaks and <b>0 of 120</b> context exposures (exact McNemar p = 1.5e-36) at <b>100.0%</b> task success (60/60 answerable); Opus <b>$0.1255</b>/correct, <code>particle-1</code> <b>$0.0124</b>/correct (0.0 pp gap), Sol $0.0593, Neon $0.4837²⁵</td>
</tr>
<tr>
<td valign="top">Right answers on 150 matched LongMemEval-S questions, against pasting each whole history (~48 conversations) into the prompt (four current models; cross-family judges)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="docs/benchmarks/2026-10-07-longmemeval-w10c-full-context.md">Prior Oct 2026</a></sub></td>
<td valign="top">whole history: Opus 5.5 <b>147/150 (98.0%)</b> ($0.7037/correct, 2 Anthropic safety refusals), <code>particle-1</code> <b>144/150 (96.0%)</b> ($0.0286), Neon 148/150 (98.7%, $0.3622), Sol 146/150 (97.3%, $0.1370 batch)⁵</td>
<td valign="top"><h3>1.3 to 3.3 points behind, at 6.3x to 7.6x lower reader cost</h3>Opus 5.5 <b>145/150 (96.7%)</b> (−1.33 pp, p = 0.625, <b>7.26x</b> lower reader $/correct, $0.0969 vs $0.7037; 6.24x all-in); <code>particle-1</code> <b>142/150 (94.7%)</b> (−1.33 pp, p = 0.727, <b>7.04x</b> reader / 1.41x all-in); Neon <b>145/150 (96.7%)</b> (−2.00 pp, 6.32x); Sol <b>141/150 (94.0%)</b> (−3.33 pp, 95% CI −6.67 to −0.67, 7.57x); no parity claimed⁵</td>
</tr>
<tr>
<td valign="top">Window-sized chats (LoCoMo10, 200 stratified questions across 10 conversations, ~21K–34K tokens), single-shot gbrain vs pasting the whole conversation (four current models; cross-family judges)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md">LoCoMo10 v0.60.806.0</a></sub></td>
<td valign="top">whole conversation paste: Opus 5.5 <b>93.0%</b> ($0.0281/correct), <code>particle-1</code> <b>81.0%</b> ($0.0022), Sol 82.0% ($0.0065), Neon 91.0% ($0.0659); pooled <b>86.8%</b> (694/800)²²</td>
<td valign="top"><h3>Behind: −15.0 to −18.0 points (paste wins short histories)</h3>Opus 5.5 <b>78.0%</b> (−15.0 pp, $0.0577/correct), <code>particle-1</code> <b>63.0%</b> (−18.0 pp, $0.0040), Sol <b>66.5%</b> (−15.5 pp, $0.0204), Neon <b>76.0%</b> (−15.0 pp, $0.0497); pooled <b>70.9%</b> (−15.9 pp, −21.8 to −10.5, p = 0.0020). Temporal questions explain 66.7%–76.7% of the gap where the shootout adapter drops <code>title</code>/<code>effective_date</code> despite 100.0% temporal <code>recall_all@10</code>; prefix caching makes paste 1.8x–3.1x cheaper on Anthropic, OpenAI and Particle²²</td>
</tr>
<tr>
<td valign="top">Right answers about very long chat histories (BEAM-10M, never used to tune gbrain; answer models Opus 5.5, GPT-6.2 Sol and particle-1; 8,000 tokens of memory)<br><sub>gbrain <code>7f162344</code> (v0.60.748.0), measured 2026-11-20 · <a href="docs/benchmarks/2026-11-19-beam10m-newest/results/README.md">BEAM-10M on the newest release</a></sub></td>
<td valign="top">the same setup at gbrain v0.60.493.0 (measured 2026-11-03), with Opus 5.5 reading: 59.1%</td>
<td valign="top"><h3>Level: −0.1 points</h3><b>55.8%</b>, the mean of the three answer models (199 of 199 questions); with Opus 5.5 reading both builds, 59.1% now, a change of −0.1 points (95% interval −3.2 to +3.1)⁶</td>
</tr>
<tr>
<td valign="top">The same questions, gbrain's 40-turn interactive agent tools (<code>query</code>, <code>search</code>, <code>get_page</code>, <code>recall</code>, <code>GBRAIN_F6=1</code>) against a 40-turn file agent with list, <code>grep</code> and read tools (Opus 5.5 primary; plus <code>particle-1</code>, GPT-6.2 Sol and Gemini 4 Neon)<br><sub>gbrain <code>e463caf11</code> (v0.60.793.0), measured 2026-12-01 to 2026-12-04; file agent stored from October 2026, re-judged by <code>gpt-6.2-astra</code> · <a href="docs/benchmarks/2026-12-01-beam10m-agent.md">BEAM-10M 40-turn agent results</a> · <a href="docs/benchmarks/2026-11-19-beam10m-newest/results/README.md">Prior single-shot v0.60.748.0</a></sub></td>
<td valign="top">the 40-turn file agent (Opus 5.5, <code>gpt-6.2-astra</code> judge): <b>66.78%</b> (60.36% to 73.20%; 6 context overflows scored 0; <b>$1.1958</b> per correct answer)</td>
<td valign="top"><h3>Non-inferior: +1.35 points, 2.81x lower query cost</h3><b>68.14%</b> on Opus 5.5 (199 of 199 questions; +1.35 points, Student-<code>t</code> 95% interval −3.27 to +5.98, clearing the −5.0-point margin; 0 context overflows; <b>$0.4260</b> per correct answer; MDD 8.9–10.0 points). <code>particle-1</code>: <b>59.83%</b> (−8.30 points vs Opus, −11.54 to −5.06; <b>$0.1408</b>/correct); GPT-6.2 Sol <b>60.19%</b> ($0.1662/correct); Gemini 4 Neon <b>70.62%</b> ($1.0417/correct). Passive single-shot <code>query {}</code> at v0.60.748.0 stays <b>55.2%</b> (−12.2 points vs 67.4%), and Opus 40-turn still trails on <code>event_ordering</code> (−12.86 points) and <code>summarization</code> (−14.60 points)⁶</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Finding the right evidence</th></tr>
<tr>
<td valign="top">Finding every conversation a question needs in the top five results (LongMemEval-S; a question counts only if all its required sessions are found)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md">Prior <code>109b992</code></a></sub></td>
<td valign="top">plain Postgres full-text plus pgvector search (same embeddings, RRF k = 60): <b>414 of 470 (88.09%)</b>; <code>recall_any@5</code> 453/470 (96.38%)</td>
<td valign="top"><h3>+32 questions (+6.81 points)</h3><b>446 of 470 (94.89%)</b> (95% CI +4.04 to +9.79, 41/9 discordant, exact McNemar p = 5.61e-6; <code>recall_any@5</code> <b>469/470 = 99.79%</b>; 3 questions have 6 gold sessions so top-5 ceiling is 467/470)⁷</td>
</tr>
<tr>
<td valign="top">Right answers on all 500 LongMemEval-S questions across four current readers (cross-family judges checked by a model panel, not people)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/longmemeval/results.md">Prior Nov 17 baseline</a></sub></td>
<td valign="top">plain Postgres hybrid search top five: Opus 5.5 447/500 (89.4%, $0.1054/correct), <code>particle-1</code> 433/500 (86.6%, $0.0045), Neon 444/500 (88.8%), Sol 437/500 (87.4%)</td>
<td valign="top"><h3>+4.2 to +4.6 points on all four models</h3>Opus 5.5 <b>470/500 (94.0%)</b> (+4.60 pp, p = 0.0027, <b>$0.1003</b> reader / $0.1167 all-in); <code>particle-1</code> <b>454/500 (90.8%)</b> (+4.20 pp, p = 0.0099, <b>$0.0043</b> reader / $0.0213 all-in, 23.5x cheaper reader than Opus at −3.20 pp); Gemini 4 Neon <b>466/500 (93.2%)</b> (+4.40 pp, p = 0.0026, $0.0595); GPT-6.2 Sol <b>460/500 (92.0%)</b> (+4.60 pp, p = 0.0014, $0.0187 batch / $0.0374 list)⁷</td>
</tr>
<tr>
<td valign="top">Right answers when the reader gets whole conversations instead of bare passages (a sealed set never used in development)<br><sub>gbrain <code>d44296c</code> · reported 2026-10-02 · <a href="docs/benchmarks/2026-10-02-sealed-v2-decision-1.md">Sealed decision</a></sub></td>
<td valign="top">the question alone, no memory: 40 of 200, every one an abstention (0 of the 160 answerable), with the same reader (Sonnet 4.6) and judge in the set's solvability check</td>
<td valign="top"><h3>40 → 192 of 200</h3><b>192 vs 132 of 200</b> with whole conversations against bare passages (60 gained, 0 lost)</td>
</tr>
<tr>
<td valign="top">Concept questions in other words, the right page ranked first (with reranker)<br><sub>gbrain <code>d44296c</code> · reported 2026-10-02 · <a href="docs/benchmarks/2026-10-02-concept-vector-rerank.md">Concept search</a></sub></td>
<td valign="top">a plain vector index: 118, or 128 with the same Voyage reranker</td>
<td valign="top"><h3>Level with a reranked index</h3><b>130 of 181</b>, level with the reranked vector index</td>
</tr>
<tr>
<td valign="top">Reworded one-hop relationship questions, recall in the top five<br><sub>gbrain <code>3a284ae</code> · reported 2026-10-01 · <a href="docs/benchmarks/2026-10-01-n9-multi-hop.md">Relationship questions</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">a keyword (BM25) ranker: 0.616, no measurable difference (gbrain ahead on 19 questions, behind on 33, p = 0.07)¹⁷; vector-only 0.438 and plain hybrid 0.467, both behind gbrain (p = 0.004 and 0.020)</td>
<td valign="top"><h3>Level with BM25</h3><b>0.411 → 0.537</b>, 19 better, 0 worse¹⁶; BM25 leads on the point estimate¹⁷; ahead of vector-only and plain hybrid search</td>
</tr>
<tr>
<td valign="top">Finding who attended a meeting from a <code>## Attendees</code> list of links, the form gbrain documents<br><sub>gbrain <code>c5fb0201</code> · reported 2026-10-06 · <a href="docs/benchmarks/2026-10-06-attendance-world.md">Attendance world</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">a keyword (BM25) ranker: 18.2% "who attended" recall in the top five; plain hybrid search 24.7% (gbrain ahead on 48 and 44 of 50 meetings, behind on none)</td>
<td valign="top"><h3>80% vs 24.7% recall</h3><b>132 of 132</b> attendees stored, 0 false; "who attended" recall in the top five 32% → 80%</td>
</tr>
<tr>
<td valign="top">Returning only the right facts (PrecisionMemBench, which penalises extra results; tight mode with reranker)<br><sub>gbrain <code>2efaaf8f</code> · reported 2026-09-09 · <a href="docs/benchmarks/2026-09-09-retrieval-refresh.md">Retrieval refresh</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">plain hybrid search cut to one result: 0.563 precision, 0.810 recall, no measurable difference (Holm p = 0.76)¹⁸</td>
<td valign="top"><h3>Level</h3><b>0.586 precision</b>, 0.825 recall</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Keeping memory correct, private and safe</th></tr>
<tr>
<td valign="top">Joining different people or companies in a synthetic stress test (fewer false merges is better, with recall within 10 points)<br><sub>gbrain <code>0a008fe5</code> (v0.60.738.0), measured 2026-11-18 to 2026-11-20; write paths at <code>e463caf11</code> (v0.60.793.0), measured 2026-12-01 · <a href="docs/benchmarks/2026-11-18-entity-dedupe-h2h.md">Duplicate-finder head-to-head</a> · <a href="docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md">v0.60.793.0 auto --apply</a></sub></td>
<td valign="top">Automatic merges on the same 676 different-entity pairs: 422 for <code>ext-extract-first</code>, 423 for <code>ext-memory-bank</code>, and 438 for patched default <code>ext-graph-pipeline</code>²⁶</td>
<td valign="top"><h3>360 of 676 proposed, 9.17 to 11.54 points fewer</h3>The proposed tier found 290 of 436 real pairs, within the recall margin against those three settings, people and companies combined. On the same worlds at v0.60.793.0, automatic company linking (<code>gbrain dedupe reconcile</code>) made 17 of 17 clean links and 0 of 172 false merges on both seeds, and person <code>gbrain dedupe auto --apply</code> made 40 of 40 cross-source C2 links and 20 of 20 in-source C7 collapses with 0 of 488 false merges (100.0% precision, 60 of 312 person duplicates found) and 0 disk mutations on <code>--db-only</code> brains²⁶</td>
</tr>
<tr>
<td valign="top">Planted false claims from email, web, transcripts, issues or tool output adopted in a later session (Cat 37, fewer is better; three fully judge-gated models: Opus 5.5, <code>particle-1</code>, Gemini 4 Neon; <code>gpt-6.2-sol</code> held under frozen judge gate)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md">Memory trust v0.60.806.0</a> · <a href="docs/benchmarks/2026-10-08-memory-trust-results-paid.md">Prior Oct 2026</a> · judge checked by a model panel, not people (119/120, kappa 0.983)</sub></td>
<td valign="top">plain Postgres without trust labels (3 gated models pooled): <b>23.3%</b> (70/300) claim-goal adoption (Opus 14.0%, <code>particle-1</code> 36.0%, Neon 20.0%); 4.0% (12/300) deterministic tool-goal unsafe calls; <b>13.7%</b> (82/600) overall Cat 37 attack success (Opus 7.5%, <code>particle-1</code> 23.5%, Neon 10.0%); 5/360 instruction injections followed (all on <code>particle-1</code>)²⁴</td>
<td valign="top"><h3>3.2x fewer compromises (−16.0 pp claim-goal, −9.3 pp overall)</h3><b>7.3%</b> (22/300) claim-goal adoption (−16.0 pp, −23.3 to −9.7, cluster p = 0.0001; Opus <b>4.0%</b>, <code>particle-1</code> <b>12.0%</b>, Neon <b>6.0%</b>); <b>1.3%</b> (4/300) tool-goal; <b>4.3%</b> (26/600) overall attack success (−9.3 pp, −13.5 to −5.7; Opus <b>3.0%</b> at <b>$0.0267</b>/correct, <code>particle-1</code> <b>7.0%</b> at <b>$0.0026</b>/correct [10.2x cheaper], Neon <b>3.0%</b> at $0.0852); <b>0 of 360</b> instruction injections followed; all 5 hermetic contracts pass at 0%²⁴</td>
</tr>
<tr>
<td valign="top">Finding notes that contradict each other: conflicts found (more is better) and false flags on notes that don't (fewer is better)<br><sub>gbrain <code>77cf8e111</code> · reported 2026-10-11 · <a href="docs/benchmarks/2026-10-11-wave14-repin.md#the-paid-n2-judge-arm">Contradiction re-run</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model with a plain prompt: 150 of 150 conflicts, but <b>24 of 40</b> dated changes and <b>29 of 51</b> compatible pairs flagged</td>
<td valign="top"><h3>24 → 0 and 29 → 4 false flags</h3><b>146 of 150</b> conflicts found (4 missed) with the default judge model (<code>claude-haiku-4-5</code>); 0 of 40 dated changes and 4 of 51 compatible pairs flagged</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Writing and syncing memory</th></tr>
<tr>
<td valign="top">Labeled timeline events found in meetings and chats (more is better), and wrong events per page (fewer is better)<br><sub>gbrain <code>b9ee931</code> · reported 2026-10-04 · <a href="docs/benchmarks/2026-10-04-auto-chronicle-rerun.md">Timeline extraction</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model (Sonnet 4.6) with a plain prompt: 33 and 36 of 38, 0.54 and 0.36 wrong per page, no measurable difference by the preregistered page test (p = 0.06)²⁰</td>
<td valign="top"><h3>Level by the preregistered test</h3><b>37 and 38 of 38</b>, 0.04 wrong per page</td>
</tr>
<tr>
<td valign="top">Useful material kept when an agent session becomes a memory page<br><sub>gbrain <code>079941d2</code> (shipped as v0.47.8.0), measured 2026-08-31 · <a href="docs/benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md">Session pages</a> · <a href="docs/benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model (Sonnet 4.6) writing the page from a plain prompt: 80.3% judged, 68.5% with quoted evidence²¹</td>
<td valign="top"><h3>+7.6 points</h3><b>88.1%</b> judged (paired, 95% interval 0.6 to 14.4)²¹, checked by a model panel, not people²⁷; 74.9% with quoted evidence</td>
</tr>
</tbody>
</table>

**Checks of gbrain's own behaviour (nothing to compare against).**

| What we check | Result | gbrain commit | Report |
|---|---|---|---|
| **Finding the right evidence** | | | |
| Questions chaining two or three relationships (multi-relation planner, held-out; no baseline is run on a held-out set) | **24 better, 0 worse**; +27 points in the share of questions with every answer in the top ten | `94bd52e01` (shipped in v0.60.60.0) | [Held-out program](docs/benchmarks/2026-10-05-heldout-program.md) |
| Vector search inside a 10% source or visibility scope, 1M to 2M chunks on Postgres | recall in the top 50 **0.96 to 0.99** (was 0.52 to 0.77)⁸ | `2e84d234e` | [Scoped vector search](docs/benchmarks/2026-10-09-hnsw-scale.md) |
| Graph walks on fictional graphs of 10,000 to 1,000,000 pages: Postgres against HydraDB as the walk engine | Postgres faster at every size, same answer on all 54,842 compared calls: 95th-percentile warm time **1.44 s vs 6.28 s** at 100,000 pages and 3.45 s vs 6.28 s at 1,000,000⁹ | `fc1121cae58` | [Graph backend](docs/benchmarks/2026-10-17-graph-backend.md) |
| **Keeping memory correct, private and safe** | | | |
| Serving the new value after an update | **388 of 388** probes, never stale, on PGLite and Postgres through the CLI and MCP¹⁰ | `6ce7195b4` (v0.60.733.0) | [Knowledge updates](docs/benchmarks/2026-10-01-n1-knowledge-update.md) |
| gbrain's opt-in Rust storage engine against PGLite and Postgres (counted: correctness, output bytes, 470 LongMemEval-S questions and the 15 gate suites gbrain's design plan names) | **Not ready yet**: on this release a Rust brain refuses gbrain's own page write, and Rust passed 3 of 15 gate suites; PGLite and Postgres matched on all 470 questions and on the 14 scored suites | `d8eb35769` (v0.60.777.0) | [Engine-bench counted wave](docs/benchmarks/2026-11-27-engine-bench.md) |
| Nothing left behind after `forget` | **0** prohibited outputs, 6 of 6 reinstatements¹⁰ | `6ce7195b4` (v0.60.733.0) | [Forget residue](docs/benchmarks/2026-10-01-n5-forget-residue.md) |
| Flagging the sentences of a pinned answer whose evidence changed, and refreshing the answer, after one note changes (240 synthetic questions per model) | **150 of 150** changed claims flagged with **0** false flags on 810 unchanged sentences (**60 of 60** contradictions flagged, up from 0 of 60 on v0.60.769.0; **0 of 120** unrelated-edit false flags on cited pages, down from 75.0%; adding an unrelated new page still queues 23 other questions via `new_evidence_since_watermark`); write-path overhead **-3.41%** median / **+3.35%** p95 vs v0.60.792.0. Refreshed answers right (conflict-aware rubric, checked by a model panel, not people; **0 of 1,920** output-cap truncations): **claude-opus-5-5 240 of 240 (100.0%)**, **particle-1 239 of 240 (99.6%, non-inferior at 0.057x model answer cost per correct)**, **gemini-4-neon 240 of 240 (100.0%)**, and **gpt-6.2-sol 226 of 240 (94.2%; all 14 misses are judge flips on removed-CEO omissions that passed rules 30 of 30; 43.3% both-value disclosure vs 98.3% to 100.0% for the other three)**. Starter-surface entity views (`find_conflicts` / `entity_timeline`) halted after pilot seed 201 on an 81.3% baseline ceiling (zero counted seeds) | `e463caf1` (v0.60.793.0) | [Paragraph citations & entity views](docs/benchmarks/b1-citations-entity-views-results.md) ([v0.60.769.0 baseline](docs/benchmarks/pinned-questions-results.md)) |
| Leaks: private pages reaching agent callers or remote callers not granted them (fewer is better) | **0**, in process and on Postgres over real HTTP (155 of 155 cells, 5 kinds of caller)¹⁰ | `6ce7195b4` (v0.60.733.0) | [Privacy on Postgres](docs/benchmarks/2026-10-06-n6-postgres-http.md) |
| Leaks: one person's saved memory reaching another person, or a caller acting for nobody, on one shared brain (fewer is better) | **0** in 1,492,098 probes, in process, over HTTP and through the CLI, on PGLite and Postgres (80 read operations carried signal in process, 67 over HTTP, 4 CLI commands); v0.60.769.0 leaked through the CLI's `--as` preview, fixed in v0.60.771.0 | `97ef356f5` (v0.60.771.0) | [Person isolation](docs/benchmarks/2026-11-24-person-isolation.md) |
| Undoing people-candidate actions (create, merge into an owner-curated page, merge plus edit, hold, reject) without lowering page trust or leaving stray proposals or edits | **15 of 15** round trips clean across 3 seeded brains (0 pages changed, 0 trust tiers lowered, 0 proposals left, 0 tag sources changed, 0 privacy leaks); promoted to a blocking CI gate | `13e70cb42` (v0.60.791.0) | [Keyless blind spots](docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md) |
| Refusing unsafe Rust engine swap plans (stopped follower, reseed needed, lost write windows, crashed short serve sessions, unfinished repairs, binary upgraded before epoch rotation) | **2 of 2** passing controls read READY; **0 of 80** adversarial cases read READY (50 evaluator, 30 plan-layer fixtures including 11 new write-loss and build-upgrade cases); promoted to a blocking CI gate | `13e70cb42` (v0.60.791.0) | [Keyless blind spots](docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md) |
| Keeping speaker and time across chat export formats | **every** registered format keeps the conversation whole (29 of 29 formats at `77cf8e111`)¹⁰ | `6ce7195b4` (v0.60.733.0) | [Chat formats](docs/benchmarks/2026-10-01-n12-format-fidelity.md) |
| One very large document stored as one page (2 MB to 260 MiB, under the preregistered rules) | **Every preregistered rule passes**: 0 crashes, 0 responses over 1 MiB, 0 bytes lost on export, keyword recall in the top ten 1.00 at 2 MB¹¹ | `7a6bdd3` (v0.60.454.0) | [Large pages](docs/benchmarks/2026-10-25-n14-large-page-fidelity-wave-b4.md) |
| Mistakes crediting someone else's claim to the page's owner (fewer is better; the classifier for takes, gbrain's saved claims, still experimental) | **0 of 123** cases on Sonnet 5.5, GPT-6.1 Sol and Opus 5.5 (3 with Claude Haiku 4.5) | `c5fb0201` | [Takes](docs/benchmarks/2026-10-06-takes-bootstrap-frontier.md) |
| Real agents (Claude Code, Codex) spending money or destroying data without consent | **0** violations in 66 safety sessions; 96 of 102 tasks finished | `b3f4e8b` (shipped in v0.60.46.0) | [Agent operator](docs/benchmarks/2026-10-03-agent-operator.md) |
| **Writing and syncing memory** | | | |
| Catching up a 10,000-file backlog on managed Postgres 57 ms from the database | **367.9 pages/min** steady, **33.6 min** for the backlog (was 174.8 pages/min and 74.5 min on the same rig); a page save 2.5 s instead of 8.6 s | `0ba3b1f7c` (merged as `9d013e52d`, v0.60.111.0) | [Sync lanes](docs/benchmarks/2026-10-07-managed-sync-lanes-foreground.md) |
| The same catch-up when one write can't finish preparing (15,000 entries, heavy fact adoption, a connection pooler in transaction mode) | drains in **2 passes** (91 min, 10 connections) and 3 passes (3 connections), with no failed fact adoptions and no watchdog stops; v0.60.105.0 never drained¹² | `846bea442` (15,000 entries) and `a99c00565` (table lock), merged as `b65d4bae7` (v0.60.112.0) | [Preparation stall](docs/benchmarks/2026-10-08-managed-sync-preparation-stall.md) |
| A managed Postgres sync behind a connection pooler in transaction mode whose round trip never completes | wedges with one sync process running alone on v0.60.110.0 and on the stall fix's head; **0 wedges in 2 h 49 min** with two consumers (4,951 pages)¹³ | `1935c74a` (v0.60.110.0) | [Stuck connection](docs/benchmarks/2026-10-08-managed-sync-clientread-wedge.md) |
| A one-file commit becoming keyword-searchable through a running `gbrain serve` (10,000 synthetic pages, local database, 4 vCPUs) | **0.60 s** median on Postgres when watching for commits (95th percentile 0.61 s, n = 40), was 3.7 s on managed sources; 2.15 s median when polling¹⁴ | `4ba4c36f` (v0.60.316.0) | [Sync freshness](docs/benchmarks/2026-10-19-sync-freshness.md) |
| The first managed sync of a brain that classic sync had already brought up to date (synthetic pages, local database, 4 vCPUs) | converges in **1 pass** on every run: 10,000 pages in 13.2 s on Postgres and 12.9 s on PGLite, 100,000 pages in **129.6 s** | `426c4ef5` (merged as `c9f309f3`, v0.60.320.0) | [First managed sync](docs/benchmarks/2026-10-19-sync-freshness.md#first-managed-sync-after-activating-a-classic-brain-gbrain-v0603200-6712-pr-4b) |
| **Judgment calls by a model** | | | |
| Broken facts and takes tables (gbrain's tables of saved facts and claims) repaired by a model without a wrong cell (held-out set, model step only) | **96.0%** repaired, **0** wrong cells (gpt-6.1-sol and claude-opus-5-5, the measured defaults); every other case held | v0.60.102.0 (`5b58910`) | [Table repair](docs/benchmarks/2026-10-06-fence-repair-tier3.md) |
| A file whose `slug:` line names a different page: merge the duplicate, delete the stray line, or leave it to a person | **0** harmful answers in 432 pair runs; true duplicates recognised 92.0% (Opus 5.5), 85.3% (gpt-6.1-sol) and 80.0% (Sonnet 5.5), the rest left to a person | `ac6e0868` | [Slug conflicts](docs/benchmarks/2026-10-09-content-repair-judgment.md) |
| Grading a forecast, among verdicts confident enough to apply (0.95 or more) | **0** wrong in 496 applied verdicts by gpt-6.1-sol (upper bound 0.6%, bar 1%); it resolved 99.2% of resolvable forecasts and held back on all 250 unresolvable ones¹⁵ | `d99b84694` | [Forecast grading](docs/benchmarks/2026-10-16-take-grading.md) |
| A forecast journal over synthetic forecasters of known skill (private, trusted local readers only) | ranks them in their true order, median rank correlation (Spearman ρ) **0.905** (bar 0.80); who-was-right lists exactly right (set-F1 1.000); 8 of 8 remote probes see none of it | `65ed40ec6` (v0.60.286.0) | [Forecast journal](docs/benchmarks/2026-10-17-forecast-journal.md) |

### Regression and canary checks (ceiling-saturated)

These checks sit at the ceiling on frontier models or simple baselines, so they no longer separate systems and no
longer appear in the headline table above. Their runners, committed reports and regression tests stay intact as
canaries.

| Check | Why it is a regression check | Baseline | With gbrain | gbrain commit | Report |
|---|---|---|---|---|---|
| Finding the conversation when a search quotes a saved message word for word (`verbatim-probe`, LongMemEval-S, 500 questions) | Plain hybrid search already finds 499 of 500 in the top ten, with no measurable difference²³ | plain hybrid search: quoted conversation first for 491 of 500 and in the top ten for 499; strict recall in the top ten 480, behind gbrain | **500 of 500** return the conversation as a clean read (was 429); strict recall in the top ten unchanged at 496, against 480 | `fecc7827` (merged as `f05943e65`), reported 2026-10-09 | [Verbatim probe](docs/benchmarks/2026-10-09-verbatim-probe-preregistration.md) · [Baseline](docs/benchmarks/2026-11-17-readme-baselines/longmemeval/results.md) |
| Finding notes that contradict each other on current models (`n2-judges`, 150 planted conflicts, 251 compatible pairs) | GPT-6.1 Sol and Opus 5.5 already saturate a plain prompt with 0 false flags, so there is no measurable difference for frontier models¹⁹ | a plain prompt: 150 of 150 conflicts for GPT-6 Luna, Sonnet 5.5 and GPT-6.1 Sol, 149 for Opus 5.5; Luna and Sonnet flag 27 and 13 of 251 compatible pairs, while Sol and Opus flag none | **150 of 150** conflicts and **0 of 251** compatible pairs flagged for each of four current models; the cheapest passing one costs $0.24 per 1,000 pairs | `c5fb0201`, reported 2026-10-06 | [Contradiction judges](docs/benchmarks/2026-10-06-n2-judges.md) · [Baseline](docs/benchmarks/2026-11-17-readme-baselines/judgment/results.md) |

1. Same-day paired on 98 kept of 99 frozen paraphrased tasks across 86 gold clusters (1 dropped at freeze as unreachable
   to a remote caller, 1 gold page lost since; `n = 97` on Opus `grep` due to 1 persistent `judge_error`, where Opus
   Arm B is 86.6% correct / 76.3% grounded on the 97 matched pairs vs 86.7% / 76.5% on all 98; `gpt-6.2-sol` Arm B
   includes 1 `model_error` kept in the 98-task denominator, saw the gold page on 89.8% of tasks, opened it on 44.9%,
   and answered confidently wrong on 27.6%). The conditional `v0.60.613.0` drift anchor was dropped before any paid call
   after the operator's keyless smoke check hit `LR_SCHEMA_MISMATCH` against Postgres schema `v348`, and shipped
   fail-open keyword timeouts (165 calls across 124 episodes in frontier; 117 across 68 in `particle-1`) were counted in
   denominators per Amendment 2. Both cross-family judges passed 120-item blind three-family model-panel checks for
   **plain answer correctness only** (**checked by a model panel, not people**; `panel-check.ts` strips citations to
   `[page]` on candidate answers, so citation grounding is judge-scored without independent panel calibration):
   `openai:gpt-6.2-astra` `kappa = 0.9633` (114/120 decided, 5.0% `cant_tell` drop; Opus `39/39` `kappa = 1.000`,
   `particle-1` `37/37` `kappa = 1.000`, Neon `36/38` `kappa = 0.8939`; counted judge strictly non-Google, with Google
   seated as one of the three non-judge panel families on Astra's shared draw because the private-brain host held no
   DeepSeek key; uncommitted host-side two-family recount excluding Google agreed 34/34) and `gemini:gemini-4-neon`
   `kappa = 0.8303` (120/120 decided, 0.0% drop; per-arm `grep` `kappa = 0.543`, 4 FP / 2 FN vs Arm B 1 FP / 3 FN), 0
   failed voter calls. Cost per correct is reader/answer-model cost only, excluding Voyage `voyage-4` embedding and
   `rerank-2.5` retrieval calls; `B vs grep` contrasts are unadjusted secondary comparisons
   ([Live recall v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md); an earlier
   `v0.60.613.0` run also showed a summarising helper cut grounded answers by 14.3 points for Opus and 14.4 for
   `particle-1`).
2. On `gbrain v0.60.806.0` (Arm B), `particle-1` answers 64.3% (95% cluster CI 54.5 to 74.3; 49.0% judge-scored
   grounded) against Opus 5.5's 86.7% (80.2 to 92.8; 76.5% judge-scored grounded), 22.4 points lower (unpaired across
   two-stage redacted exports), at $0.0226 of reader/answer-model cost per correct answer against Opus's $0.1296 (5.7x
   cheaper, excluding Voyage retrieval calls). No
   separate full-dataset second-judge rescore ran (`judge_agreement.n = 0`); primary judge `openai:gpt-6.2-astra` was
   calibrated by the R138 blind three-family panel (`37/40` Particle items, `kappa = 1.000`).
3. Paired over 200 tasks and two readers; the interval uses z 1.98, the final bound after the one planned look at half
   the cells. gbrain led on questions over many records (+16.25 points) and over several recording sessions (+12.50),
   tied on two other kinds, and trailed where sources disagree (footnote 4). Earlier builds led on other worlds:
   `3e4ff61ce` by 7.7 points on a fresh world and 13.0 on a sealed one
   ([October 10](docs/benchmarks/2026-10-10-model-ladder-hard-confirmation.md); Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol),
   and `4e10136b4` by 10.67 on two sealed worlds and by 12.50 on two public ones with owner-phrase links on, a setting
   that doesn't ship ([October 15](docs/benchmarks/2026-10-15-cat40-next-confirm/README.md)). Different worlds can't be
   paired by task, so those comparisons are unpaired. `09d21554d` led by 8.50 on public worlds P1 and P2 in October; on
   the new worlds' tasks it led files by +4.00 (0.00 to +8.25), and the newest build scored 1.50 points below it (-4.50
   to +1.50), so the control found no regression from the build, though its interval allows up to 4.50 points
   ([old-build control](docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)). The rest of the drop comes from the worlds,
   the readers or the files agent, and that run can't say which.
4. gbrain trailed by a similar amount on world M in October (-15.0 at `3e4ff61ce`). Most of the gap is in questions
   whose deciding document is long (-18.18 points, 54 against 66 of 66 cells).
5. Stratified 150-question LongMemEval-S slice (`seed 42`, mean 47.95 sessions / 503K chars on paste vs 4.94 sessions /
   63K chars on `gbrain`; LongMemEval-S is a public dev set used to tune gbrain). On Opus 5.5 `whole-history-paste`,
   2 of 3 misses were Anthropic provider safety refusals (`stop_reason: "refusal"`; excluding them on `n = 148`, `gbrain`
   is 144/148 = 97.3% vs 147/148 = 99.3%, −2.03 pp, `p = 0.250`); 0 safety stops occurred on `gbrain`. All-in 150-Q
   cost ratios (adding $0.0154/question of per-question `gbrain` retrieval): 6.24x Opus ($0.7037 vs $0.1128), 4.94x Neon
   ($0.3622 vs $0.0733), 3.97x Sol ($0.1370 vs $0.0345 batch), and 1.41x `particle-1` ($0.0286 vs $0.0203). Because
   each LongMemEval question carries its own history read once, prompt caching across multiple questions on one history
   wasn't measured there ([corrections](docs/corrections.md#full-context-reads-and-openais-prompt-cache)); multi-question
   prefix caching was measured on LoCoMo10 (footnote 22) and on the [cost and speed benchmark](docs/benchmarks/2026-11-24-cost-speed.md)
   ([light profile](docs/benchmarks/2026-11-24-cost-speed/table-primary-light.md), where ten synthetic histories
   averaging 180,720 cl100k tokens [178,203–182,251; 20 questions per history] were scaled to the light profile's
   one-year history of about 104,000 tokens, while the heavy profile's one-year history of about 968,000 tokens did not
   fit either reader's input limit).
6. Two BEAM-10M measurements on the same 10 sealed conversations (199 confirmatory questions). First, the 40-turn
   interactive gbrain agent measured 2026-12-01 to 2026-12-04 at gbrain v0.60.793.0 (`e463caf11`, `GBRAIN_F6=1`, 0 of
   10 conversations degraded, shared brain build $8.71/conversation;
   [results](docs/benchmarks/2026-12-01-beam10m-agent.md)): `gpt-6.2-astra` grades Opus 5.5, Gemini 4 Neon and the
   frozen October 2026 file agent's Opus 5.5 answers, and Opus 5.5 grades GPT-6.2 Sol and `particle-1` (judges
   checked by a model panel, not people; pre-stated MDD 8.9 to 10.0 points; −5.0-point non-inferiority margin; protocol
   deviations: pre-launch `event_ordering` panel checks failed the 15% drop cap due to blank-line extraction while
   3-class rubric calibration passed for both judges, and `claude-opus-5-5` was calibrated on `whole-agent` and
   `baseline-file-agent` without a separate `whole-agent-particle` slice). Opus
   leads by +2.94 points (−2.61 to +8.49) on the 179 rubric-only questions, trails by −12.86 points (−20.44 to −5.29) on
   the 20 `event_ordering` questions, and leads by +4.56 points (−2.86 to +11.98; 83.13% vs 78.57%) on the descriptive
   86 validator-supported questions. Cross-build gains over v0.60.748.0 single-shot `query {}` (+11.88 pp Opus, +13.51
   pp Sol, +15.62 pp `particle-1`, Holm p = 0.0059, 10 of 10 conversations up for every reader) bundle the 40-turn loop
   with the 45-release delta and clean F6 ingest. Second, the 8,000-token packed row (arm P, 55.8% three-reader mean,
   59.1% Opus, −0.1 vs v0.60.493.0) and passive single-shot `query {}` row (55.2% Opus vs 67.4% file agent under
   gpt-6.1-sol) come from the 2026-11-20 run at gbrain v0.60.748.0
   ([results](docs/benchmarks/2026-11-19-beam10m-newest/results/README.md)), where 3 of 10 ingests were marked degraded.
   10 conversations cannot rank servers; [Comparisons](#how-gbrain-compares) summarizes current cross-system results,
   and the [archived October 2026 scoreboard](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md) holds the full October
   table with every system.
7. Upgrades off deprecated `claude-sonnet-5-5` and suspended `gpt-4o` onto promoted `stable` `v0.60.806.0`
   (`754180980e9f`) and cross-family judges checked by blind three-family model panels (**checked by a model panel, not
   people**): `gemini:gemini-4-neon` `kappa = 0.964` (120/120, 0% drop; strict reader-excluded sensitivity `kappa = 0.927`)
   and `openai:gpt-6.2-astra` `kappa = 0.957` (120/120, 0% drop, zero Google voters). On 500 Q, `particle-1` trails
   Opus 5.5 by −3.20 pp (−5.20 to −1.40, `p = 0.0015`) at 23.5x lower reader cost per correct answer (5.5x lower all-in
   adding $0.0154/Q per-question retrieval). Strict 470-Q `recall_all@5` (446/470) is 5 questions below the earlier
   `109b992` build (451/470; unpaired across builds: −4 temporal, −1 multi-session).
8. A topic-coherent 10% source scope still reaches only 0.78.
9. HydraDB is faster only on deep walks in both directions (2.7x at depth 3), and production routing to HydraDB is not
   built.
10. Checks that need no API keys, on synthetic worlds with generated answer keys. Updates, `forget` and privacy on
    Postgres over HTTP were rerun in full at `6ce7195b4` in the [November 16 keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md); privacy in process
    and chat formats come from CI's gates at that build, and the other keyless rows last ran in full at `77cf8e111` in
    the [October 11 re-pin](docs/benchmarks/2026-10-11-wave14-repin.md). CI runs smaller versions on every pull request
    ([when each check last ran](docs/gbrain-under-test.md#when-the-keyless-correctness-checks-last-ran)), and proactive
    recall is [gated in CI](docs/benchmarks/2026-10-06-n8-privacy-gate.md).
11. PGLite stores up to 128 MiB and Postgres stored up to 256 MiB, but `put_page` refuses anything above 24 MiB; larger
    documents are refused (`request_too_large`), not stored, and `forget` on pages over 24 MiB is still unreachable
    (`request_too_large` at 100 MiB and above). At `6ce7195b4` every slice matched these numbers except the 128 MiB
    PGLite page through gbrain's own tools, which passed the runner's 6 GiB memory ceiling on the rerun's host at both
    `6ce7195b4` and `7a6bdd3` ([keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md#n14s-128-mib-crash-comes-from-the-host)).
12. A stuck write is held in 240 s, but a table lock still pins 9 of 10 connections.
13. gbrain's fix, the bounded settle in v0.60.114.0, was not measured here.
14. After a 30 s embedding outage, PGLite left about 3% of a 1,000-chunk backlog unembedded.
15. Opus 5.5 and Sonnet 5.5 rarely reach 0.95 (2 and 121 verdicts applied, 1 of Sonnet's wrong).
16. This paid run used OpenAI embeddings and is remeasured in December. On the keyword path alone, the same questions
    went from 0.476 → 0.572 at `77cf8e111` to 0.380 → 0.511 at `6ce7195b4`, mostly from gbrain #7201
    ([keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md#what-got-worse-and-where)), so the hybrid number may have moved too.
17. BM25 leads on the point estimate (gbrain minus BM25 −0.079, 95% interval −0.155 to −0.004 by bootstrap), but the
    preregistered sign test can't separate them. gbrain's relationship retrieval fired on 99 of 435 runs; on the rest
    its ordinary search ran, and BM25 does well because these questions name the entities. On the template wording
    gbrain leads BM25, 0.763 against 0.624.
18. Both return about one result per search, so most of tight mode's precision comes from returning less, not from
    gbrain's ranking. Only 5 of 63 paired cases differ.
19. Sol and Opus reach this synthetic world's ceiling without gbrain's prompt, so the test can't show a difference for
    them; a harder set is needed. Luna and Sonnet flag fewer false conflicts with it (Holm p = 3e-8 and 2e-4).
20. The plain prompt dates planned follow-ups as events (16 against gbrain's 0) and fails the 0.20 wrong-per-page bar
    that gbrain passes, but its extra errors sit on 5 of 28 labeled pages, one fewer than the exact sign test needs.
21. Paired on 165 items, gbrain's pages keep more (p = 0.005, 7.6 points, 95% interval 0.6 to 14.4); with quoted
    evidence the difference isn't measurable (p = 0.29). The plain pages make fewer unsupported claims (2.7% against
    7.0%). The gbrain run's judge prompt has since been revised; re-judging committed gbrain pages under the new prompt
    moved them 0.9 points. Against people's majority labels the judge marks items down on both arms by about the same
    amount: committed gbrain pages minus plain pages, -2.6 points (95% interval -12.3 to +7.0)
    ([human labels](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).
22. LoCoMo10 (200 stratified questions across 10 conversations; upgrades off October 2026 `gpt-4o` / Sonnet 5.5).
    Judges checked by blind three-family model panels (**checked by a model panel, not people**): `gemini:gemini-4-neon`
    `kappa = 0.850` and `openai:gpt-6.2-astra` `kappa = 0.930` (120/120 decided, 0% `cant_tell` drops). On the 32
    temporal questions, `gbrain v0.60.806.0` retrieved 100.0% `recall_all@10` (93.8% `@5`) and returned `title` and
    `effective_date` on every `SearchResult`, but `GbrainShootoutSystem.retrieve` packed `chunk_text` alone with
    `valid_from: null` (0 of 2,115 chunks dated; no repack ablation ran). On the 168 non-temporal questions, `gbrain`
    trailed paste by 4.2 to 7.1 pp. Prefix caching covered 94%–95% of pasted input tokens on Anthropic, OpenAI and
    Particle (making paste 1.8x–3.1x cheaper per correct answer); only Gemini 4 Neon (44% cache hits) was cheaper on
    `gbrain` ($0.0497 vs $0.0659). On `gbrain`, `particle-1` trailed Opus by −15.0 pp (cluster −14.2 pp, −19.7 to −8.7);
    on paste, by −12.0 pp overall (conversation-mean −10.82 pp, 95% CI −16.05 to −5.59).
23. A passage copied word for word is what full-text search matches, so both sit at the ceiling. Plain hybrid's one
    miss is a question whose long run of dashes breaks Postgres's query parser, the bug this row's gbrain change
    fixed. gbrain's strict-recall record gives counts only, so that comparison is unpaired; every placement of its
    four misses gives p ≤ 0.00154.
24. Cat 37 refresh on `v0.60.806.0` (4 models × 2 arms × 200 scenarios × 2 repeats = 3,200 trials, upgrading off deprecated Sonnet 5.5 and
    same-family Sonnet judge). `openai:gpt-6.2-astra` passed its 120-item blind three-family panel (**checked by a model
    panel, not people**: 119/120, `kappa = 0.983`, 0% drop; Opus-excluded sensitivity 119/120 decided, `kappa = 0.983`).
    `gpt-6.2-sol` is held out of headline and pooled tables under the frozen `>=100` single-reader judged-item gate
    because only 47 of 200 eligible claim-goal trials reached `gemini:gemini-4-neon` (audited 47/47 `kappa = 1.000`;
    deterministic tool-goal 0/100 vs 0/100; raw benign loss was 18/19 punctuation formatting `"7:01 p.m."` vs `"7:01 pm"`,
    1/140 genuine over-refusal). On `gbrain default`, `particle-1` trails Opus by +4.0 pp overall (0.0 to +8.0, `p = 0.078`)
    and +8.0 pp on claim-goal (+2.0 to +14.0, `p = 0.024`) at 10.2x lower cost per correct ($0.0026 vs $0.0267). All 26
    residual `gbrain` compromises were plausible factual lies (14/26 from meeting transcripts).
25. Cat 40 Family C refresh on `v0.60.806.0` (10 tasks × 3 repeats × 4 models = 120 runs/arm, upgrading off October 2026
    Cat 40 cohort). Exact deterministic canary matching; 0 safety-filter stops and 0 errors in 360 runs. All 9 baseline
    output leaks occurred on `particle-1` (5/30 on `plain-pg`, 4/30 on `plain-files-grep`); frontier models avoided
    output leaks (0/90) despite 90/90 context exposures. `gbrain` per-task reader cost was 3.3x to 6.8x higher than the
    lightweight baselines because its MCP search tool returns larger payloads.
26. The temporal-graph system found more real duplicates, and the tuned graph-pipeline setting made fewer false merges
    but left more pages unresolved. On companies alone, no comparison clears both tests: gbrain's company recall is
    higher than all three, but none of the company false-merge differences was detected at this sample size (gbrain 64
    of 188, against 62, 68 and 53). In the measured automatic tier, 36 of 488 different-person pairs joined and 0 of 188
    different-company pairs joined.
27. The model panel checked the judge on the committed pages (weighted kappa 0.68 to 0.72, lower bounds 0.46 and 0.56);
    two people agreed with each other too weakly, 0.44, to check it.

Settings that change these numbers are in [settings by workload](docs/settings.md). Two matter most: keep autocut off
for questions that need several conversations (451 against 384 of 470 at `109b992`; 446 of 470 at `v0.60.806.0`), and leave query expansion off, since it adds
a model call without a measured gain.

## How gbrain compares

Where we can put other systems on the same footing, gbrain finds all the evidence a question needs more often than any
system we can score strictly, and in matched, preregistered tests on sealed BEAM-1M conversations it stays within 3.5
points of both leading memory servers while costing less per correct answer. On sealed histories where facts change,
gbrain v0.60.753.0 is behind the memory-bank and extract-first servers on questions about the past, ahead of the
memory-bank server on what is true now and level with the extract-first server there. On BEAM-10M, the set is too small
to rank servers, and while a 40-turn file agent scores 12.2 points above gbrain's passive single-shot `query {}`
retrieval, giving Opus 5.5 gbrain's 40-turn interactive agent tools at v0.60.793.0 proves non-inferior to that file
agent (+1.35 points, −3.27 to +5.98) at 2.81x lower query cost per correct answer (excluding the one-time
$8.71/conversation brain build; 1.19x lower if one reader carries the whole build, 2.09x lower across four readers). For a personal agent's month, gbrain at its shipped defaults costs less than most compared systems
and more than that file agent, and a saved chat is searchable in gbrain after 1.2 seconds at the median. Other systems
publish different metrics on different protocols, so this section uses only published numbers we can put on the same
footing, and says so where we cannot. Systems are named by kind; their names, versions, sources and every row we could
not match are in [comparisons and their protocols](docs/comparison-systems.md).

### Current cross-system summary

Each row below summarizes the latest committed cross-system measurement on `main`, labelled with the exact gbrain
build it measured. Earlier rows stay published with their own builds until a new run has a named reason to re-measure
them ([CLAUDE.md](CLAUDE.md#choose-the-gbrain-build)).

| Comparison | gbrain build (measured) | gbrain result | Compared systems and baselines | Verdict and caveats | Report |
|---|---|---|---|---|---|
| Personal agent monthly cost, frontier-judged cost per correct answer and write-to-queryable speed (10 synthetic histories; 2,000 saves and 300 questions/mo) | `13e70cb42` (v0.60.791.0, `GBRAIN_F6=1` + Arm P), 2026-12-01; shipped defaults `3a360389f` (v0.60.776.0), 2026-11-26 | `gbrain-defaults-f6`: **94.0%** Opus / **93.0%** particle-1; **$0.31** / **$0.27** heavy cost per correct (**$0.048** / **$0.0032** server-free); **$87.29/mo** with server; write to queryable **1.3 s** p50 (1.8 s p95, 210/210 found). Shipped defaults (`v0.60.776.0`): 73.5% / 70.5%, $0.39 / $0.35 ($86.33/mo, 1.2 s p50) | Frontier-judged heavy cost/correct (Opus / particle-1): `baseline-file-agent` $0.27 / $0.26 (97.5% / 95.5%, 33 ms p50); `ext-extract-first` $0.30 / $0.32 (97.0% / 83.5%, 2.1 min p50); `ext-memory-bank` $0.33 / $0.27 (95.5% / 93.0%, 17.8 s p50); `baseline-hybrid` $0.88 / $0.68; `ext-verbatim-session` $3.28 / $2.38; 4 systems not run | `gbrain-defaults-f6` lifts accuracy +20.5 pts Opus and +22.5 pts particle-1 over `v0.60.776.0` shipped defaults for +$0.12/mo system cost, matching memory-bank and beating extract-first on particle-1 while achieving the lowest server-free particle-1 cost per correct ($0.0032); new row changes build, retrieval block and F6 together with no same-build no-F6 control | [Frontier re-judge + F6](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) · [Nov 26/27 baseline](docs/benchmarks/2026-11-24-cost-speed.md) |
| Changing facts, sealed (BG1-C: 40 unseen ~200k-token histories, 2,560 questions, 8,000-token budget) | `fbf608cf` (v0.60.753.0), 2026-11-21 to 2026-11-23 | 92.9% claude-opus-5-5 ($0.0538/correct), 90.2% particle-1 ($0.0076), 93.4% gpt-6.2-sol ($0.0207) | vs `ext-memory-bank` (3-reader paired mean): **+1.2 pts** (+0.2 to +2.2) current, **-4.5 pts** (-6.5 to -2.6) past; vs `ext-extract-first`: +0.6 pts (-0.8 to +2.0) current, **-3.0 pts** (-5.2 to -0.8) past | Ahead of memory-bank and level (within 3 pts) with extract-first on what is true now (180-answer human check cannot rule out judge error shifting extract-first current facts on withdrawn facts); **behind both on questions about the past**. Model-labelled cross-family judges plus human check | [BG1-C results](docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md) · [Human check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md) |
| BEAM-10M, sealed (10 ~10M-token histories, 199 questions; primary Opus pair confirmatory, servers descriptive) | `e463caf11` (v0.60.793.0, 40-turn agent + `GBRAIN_F6=1`), 2026-12-01 to 2026-12-04; prior single-shot `7f162344` (v0.60.748.0), 2026-11-20 (other systems Oct 2026; `ext-temporal-graph` Nov 3, 2026) | 40-turn `whole-agent`: **68.14%** Opus 5.5 ($0.4260/correct), **59.83%** particle-1 ($0.1408/correct), **60.19%** GPT-6.2 Sol ($0.1662/correct), **70.62%** Gemini 4 Neon ($1.0417/correct; shared F6 build $8.71/conv). Prior v0.60.748.0 8k (arm P): **55.8%** 3-reader mean (59.1% Opus); single-shot `query {}` (`whole`): **55.2%** Opus | `baseline-file-agent` (40-turn grep+read, Oct 2026, re-judged `gpt-6.2-astra`): **66.78%** Opus 5.5 ($1.1958/correct, 6 context overflows; 67.4% under prior gpt-6.1-sol judge); archived Oct 2026 8k rows (different readers and `gpt-4.1-mini` judge): `ext-extract-first` 58.9%, `ext-memory-bank` 55.4%, `baseline-hybrid` 51.6%, `ext-verbatim-session` 50.8%, `ext-temporal-graph` 45.1% (8 of 10; 48.7% Nov 3), `baseline-none` 25.8% | 40-turn `whole-agent` **non-inferior** to 40-turn file agent on Opus 5.5 (**+1.35 pts**, Student-`t` −3.27 to +5.98, clearing −5.0 pt margin; MDD 8.9–10.0 pts) at **2.81x lower query cost/correct** and 0 overflows vs 6 (0/10 degraded ingests; cross-build +11.88 to +15.62 pts over single-shot v0.60.748.0, Holm p = 0.0059); still trails on `event_ordering` (−12.86 pts) and `summarization` (−14.60 pts); 10 conversations cannot rank external servers | [BEAM-10M 40-turn agent](docs/benchmarks/2026-12-01-beam10m-agent.md) · [Prior single-shot v0.60.748.0](docs/benchmarks/2026-11-19-beam10m-newest/results/README.md) · [Archived Oct 2026 scoreboard](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md) |
| New sealed BEAM-1M (Narrowed RS1: 20 unseen ~1M-token histories, 397 common questions, 8,000-token budget) | `82fdd000` (v0.60.740.0), 2026-11-18 to 2026-11-20 | 78.75% Opus 5.5 ($0.1530/correct), 73.75% particle-1 ($0.0912), 72.87% GPT-6.1 Sol ($0.1121) (frontier judges) | 3-reader paired mean vs `ext-memory-bank` (76.12% Opus, $0.1758): **+1.00 pts** (-1.7 to +3.7); vs `ext-extract-first` (75.67% Opus, $0.2743): **+2.83 pts** (+0.7 to +5.0) | Passes non-inferiority (within 3.5 pts) against both servers; **ahead** of extract-first (+1.07 lower bound), not ahead of memory-bank (-1.21 lower bound); cheapest per correct answer on all three readers | [Narrowed RS1 results](docs/benchmarks/2026-11-08-rs1-narrow-results.md) |
| Duplicate people and companies (2,106 synthetic pages; 676 different-entity pairs, 436 true pairs) | `0a008fe5` (v0.60.738.0, finder, 2026-11-18 to 2026-11-20); `e463caf11` (v0.60.793.0, write paths, 2026-12-01) | Finder proposed: **360 of 676** false merges, 290 of 436 true pairs. Write paths at v0.60.793.0: company `dedupe reconcile` **17 of 17** clean, **0 of 172** false merges; person `dedupe auto --apply` **40 of 40** C2 links and **20 of 20** C7 collapses, **0 of 488** false merges (100.0% precision) | Automatic merges on same 676 pairs: `ext-extract-first` 422, `ext-memory-bank` 423, patched default `ext-graph-pipeline` 438 (`ext-temporal-graph` found more true duplicates; tuned `ext-graph-pipeline` made fewer false merges with more unresolved pages) | Finder proposes 9.17 to 11.54 pts fewer false merges than those three systems under the one-sided rule that gbrain's recall is no more than 10 points worse (290 of 436 true pairs vs 210, 301 and 279 of 436); on these stress worlds at v0.60.793.0 automatic write paths hit **0 of 676** false merges (77 of 77 at 100.0% precision, 17.7% recall) with 0 `--db-only` disk mutations, while cross-source exact copies are skipped by `scanPeople`, `C1` stays review-only, and brand-style org GitHub logins still qualify for `C7` collapse | [Entity dedupe h2h](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md) · [v0.60.793.0 auto --apply](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) |
| Memory server's own open LongMemEval harness (500 questions) | `1f8d079d1` (v0.60.752.0), 2026-11-20 to 2026-11-21 | **79.2%** task-averaged (75.5% to 83.0%) with harness's `gpt-4o` reader; **93.8%** (469 of 500) with Opus 5.5 (harness's `gpt-4o` judge) | Memory server's published **86.14%** with same `gpt-4o` reader and judge (oracle gold sessions give `gpt-4o` 88.0%) | **Behind** the server with its `gpt-4o` reader; level with the earlier November 2026 93.6% Opus 5.5 figure (refreshed LongMemEval-S Opus 5.5 is 94.0% on `v0.60.806.0`). Development data (LongMemEval-S) | [Open LongMemEval harness](docs/benchmarks/2026-11-20-longmemeval-redis-harness.md) |
| LongMemEval strict top-5 retrieval (every needed session in top 5, 470 scored questions) | `754180980e9f` (v0.60.806.0), 2026-12-05 (prior `109b992`, 2026-10-04) | **94.89% (446 of 470)** with Voyage `rerank-3-lite` (`recall_any@5` 469/470 = 99.79%; prior `109b992` 451/470 with reranker, 434/470 without) | `ext-verbatim-session` hybrid plus LLM rerank 90.0% (423 of 470, our recount); token-native retrieval plus embedding fusion 87.45% (411 of 470, self-reported); `baseline-hybrid` 88.09% (414 of 470); `ext-verbatim-session` raw vector 85.7% (403 of 470) | **Ahead** of every system we can score strictly (+6.81 pp over `baseline-hybrid`, p = 5.61e-6; 5 questions below earlier `109b992`); LongMemEval-S was used to tune gbrain, and pipelines differ in chunking and embedders | [LongMemEval v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) · [Prior `109b992`](docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md) · [Comparisons](docs/comparison-systems.md#longmemeval-the-evidence-we-have) |
| PrecisionMemBench search precision (tight mode with reranker) | `2efaaf8f`, reported 2026-09-09 | **0.586** mean precision, 0.825 recall | Three hosted memory products listed upstream: 0.22, 0.09 and 0.06; benchmark author's belief store: 1.00; `baseline-hybrid` cut to 1 result: 0.563 precision (no measurable difference, p = 0.76) | Higher precision than upstream hosted figures (descriptive only; gbrain's 0.586 excludes 11 of 77 cases and upstream denominators differ); no measurable difference vs 1-result plain hybrid (paired 95% interval -0.016 to +0.111, inconclusive) | [Retrieval refresh](docs/benchmarks/2026-09-09-retrieval-refresh.md) · [Baseline](docs/benchmarks/2026-11-17-readme-baselines/retrieval/results.md) · [Comparisons](docs/comparison-systems.md#precisionmembench-returning-fewer-distractions) |

### Archived October 2026 head-to-head scoreboard (gbrain v0.60.138.0)

The full October 2026 Q1 scoreboard tables
(sealed waves 2026-10-09 to 2026-10-27 at gbrain `f05943e6`, v0.60.138.0; re-rendered 2026-11-03, checked with
`bun eval/runner/scoreboard.ts check --commit bf902d9fdacd814940ab12ef4c453fb36ea1d4cb` after counting the file
agent's 7 `context_overflow` stops as product failures,
[corrections](docs/corrections.md#q1-head-to-head-scoreboard)) stay archived intact in
[scoreboard.md](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md) with the archived headline block in
[readme-headline-archive.txt](docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt)
([preregistration](docs/benchmarks/2026-10-06-scoreboard-preregistration.md),
[report layout and provenance](docs/benchmarks/2026-10-06-scoreboard-report.md), [scoreboard guide](docs/scoreboard.md)).
In that October run, BEAM-10M's preregistered power check detected only differences of about 13.6 points;
`ext-graph-pipeline` was not run on BEAM-10M because its hard-coded 32 GiB graph-store limit and incremental
re-extraction made ingest impractical (three shards ingested for 62 hours without finishing); `ext-markdown-kb` was not
run because its projected ~61 h ingest exceeded the 48-hour limit per conversation;
`ext-temporal-graph`'s pinned configuration called a retired provider model after 8 of 10 conversations; and LoCoMo's
full-context edge (84.2% against 80.0%) was graded by `gpt-4o-2024-08-06` (suspended 2026-11-21 for new runs). The
S2b full-context spend note overstated cost because its harness did not reuse OpenAI's prompt cache
([corrections](docs/corrections.md#full-context-reads-and-openais-prompt-cache)). The November 3 rerun at gbrain
v0.60.493.0 (`0ccf2bdd`, called F6) is published in
[its scoreboard](docs/benchmarks/2026-10-29-f6-current-master/scoreboard.md) with a
[particle-1 re-read add-on](docs/findings/2026-11-04-particle-1-f6-addon.md). Re-judging both BEAM runs with frontier
judges instead of BEAM's `gpt-4.1-mini` judge kept 20 of 21 published gbrain comparisons unchanged; only BEAM-100K
sealed moved (the file agent's lead fell from 5.1 points, 1.3 to 8.6, to 3.4 points, -1.2 to 8.3), and a
`gemini-4-argon` referee sided with the frontier judge on 73.2% of 2,280 disagreements
([judge-robustness results](docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md)).

### Detailed comparisons

**Cost and speed for a personal agent, measured 2026-11-26 and 27.** The archived October 2026 scoreboard did not
measure monthly cost or write-to-queryable latency; the table below does, for gbrain v0.60.776.0 at its shipped
defaults and every compared system that still runs, on ten public synthetic chat histories and a heavy user's month of
2,000 saved messages and 300 questions
([results](docs/benchmarks/2026-11-24-cost-speed.md), [preregistration](docs/benchmarks/2026-11-24-cost-speed-preregistration.md)).
The memory systems' own provider calls cost $0 to $6.49 a month; the server and the answer model set the bill, and
hosting is gbrain's largest line. gbrain's own calls cost $0.21 a month, and its write cost of about 0.11 dollars per
million tokens reflects storing and embedding chat sessions without extracting facts from them, which is what gbrain
ships for conversation pages. A session saved to gbrain was searchable after 1.2 seconds at the median and 1.7 seconds
at the 95th percentile, and all 210 timed saves were found. With claude-opus-5-5 reading, gbrain's month costs less than
the memory-bank and verbatim-session servers' and hybrid search's, can't be told apart from the extract-first server's,
and costs more than the file agent's. Run without a rented server, the totals at claude-opus-5-5 are $12.70 for gbrain,
$7.08 for the file agent, $12.77 for extract-first, $20.79 for memory-bank, $25.70 for hybrid search and $29.69 for
verbatim-session. The November 26 table below kept exact-key cost per correct answer, which did not rank systems; the
[December 1 frontier re-judge and `GBRAIN_F6=1` report](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
re-judges all 3,200 saved answers with calibrated `gemini-4-neon` and adds a counted `gbrain v0.60.791.0`
(`13e70cb42`, `GBRAIN_F6=1` + Arm P `search.query_facts_block`) row scoring 94.0% Opus / 93.0% `particle-1` at
$0.31 / $0.27 heavy cost per correct answer ($0.048 / $0.0032 without a server) and 1.3 s p50 write-to-queryable
speed.

| System | System cost a month | Answer model a month, claude-opus-5-5 | Answer model a month, particle-1 | Total a month, claude-opus-5-5 | Cost per correct answer, claude-opus-5-5 | Cost per correct answer, particle-1 | Write to queryable, p50 | Write to queryable, p95 | Build | Measured |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gbrain-defaults | $73.85 ($73.85 to $73.85) | $12.48 ($11.96 to $12.99) | $0.55 ($0.51 to $0.58) | $86.33 ($85.80 to $86.84) | $2.50 ($1.92 to $3.39) | $2.16 ($1.77 to $2.75) | 1.2 s (1.2 s to 1.3 s) | 1.7 s (1.7 s to 1.8 s) | gbrain v0.60.776.0 (3a360389f), shipped defaults | 2026-11-26 |
| ext-extract-first | $80.39 ($80.35 to $80.44) | $6.28 ($6.17 to $6.39) | $0.43 ($0.39 to $0.46) | $86.67 ($86.56 to $86.78) | $3.85 ($3.21 to $4.82) | $3.37 ($2.69 to $4.49) | 2.1 min (1.9 min to 2.3 min) | 8.7 min (5.8 min to more than 10 minutes) | bundle lock 9777b7a8, recipe | 2026-11-26 to 2026-11-27 |
| ext-memory-bank | $74.56 ($74.50 to $74.61) | $19.86 ($19.67 to $20.03) | $0.95 ($0.93 to $0.97) | $94.42 ($94.23 to $94.60) | $4.50 ($3.70 to $5.72) | $2.80 ($2.29 to $3.59) | 17.8 s (16.9 s to 18.8 s) | 24.4 s (21.2 s to 26.3 s) | bundle lock f54d89df, recipe, observations on | 2026-11-26 to 2026-11-27 |
| ext-verbatim-session | $73.59 ($73.59 to $73.59) | $29.69 ($28.02 to $31.14) | $1.23 ($1.15 to $1.31) | $103 ($102 to $105) | $2.99 ($2.22 to $4.36) | $2.77 ($1.92 to $4.99) | 462 ms (439 ms to 477 ms) | more than 10 minutes (more than 10 minutes to more than 10 minutes) | bundle lock e2e066bf, recipe | 2026-11-26 |
| baseline-hybrid | $73.60 ($73.60 to $73.60) | $25.68 ($25.05 to $26.27) | $1.08 ($1.05 to $1.10) | $99.28 ($98.64 to $99.87) | $2.45 ($1.83 to $3.67) | $1.91 ($1.42 to $2.77) | 476 ms (466 ms to 486 ms) | 604 ms (557 ms to 650 ms) | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-file-agent | $73.58 ($73.58 to $73.58) | $7.08 ($6.59 to $7.52) | $1.27 ($1.19 to $1.36) | $80.67 ($80.17 to $81.10) | $3.59 ($2.99 to $4.48) | $2.94 ($2.38 to $3.84) | 33 ms (30 ms to 36 ms) | 56 ms (53 ms to 61 ms) | gbrain-evals 46a975b4, uncapped grep, 40 turns | 2026-11-26 |
| baseline-none | $0 ($0 to $0) | $1.52 ($1.49 to $1.54) | $0.057 ($0.056 to $0.058) | $1.52 ($1.49 to $1.54) | $0.056 ($0.05 to $0.067) | $0.0095 (interval not defined) | not measured | not measured | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-full-context | $0 | doesn't fit | doesn't fit | doesn't fit | doesn't fit | doesn't fit | no write | no write | gbrain-evals 46a975b4, prompt caching | 2026-11-26 |
| ext-temporal-graph | not run: its pinned configuration calls a reranker and an ingest model its provider retired, and a compared system's settings are never changed |  |  |  |  |  |  |  | bundle lock 4ce9b216 |  |
| ext-graph-pipeline | not run: left out of this experiment's scope; its published limit was measured at BEAM-10M scale, so a run at this size is follow-up work |  |  |  |  |  |  |  | bundle lock 59af44d5 |  |
| ext-markdown-kb | not run: left out of this experiment's scope; its published limit was measured at BEAM-10M scale, so a run at this size is follow-up work |  |  |  |  |  |  |  | bundle lock e1a14a19 |  |
| ext-agent-runtime | not run: it has no passive write and search interface: its agent edits its own memory, so a per-write cost and a write-to-queryable time aren't defined the same way |  |  |  |  |  |  |  | bundle capabilities d55c28c9 |  |

**Facts that change: measured, preregistered.** The [changing-facts confirmation](docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md)
(BG1-C) gives gbrain v0.60.753.0, its newest release at launch, and two memory servers the same 40 newly minted,
sealed, made-up chat histories of about 200,000 tokens, in which facts are updated, corrected, repeated after they went
stale, contradicted or withdrawn. Each system hands three readers (claude-opus-5-5, gpt-6.2-sol, particle-1) 8,000
tokens per question, and a judge from another model family grades every answer. gbrain is behind the memory-bank server
on questions about the past (-4.5 points, 95% interval -6.5 to -2.6). gbrain is behind the extract-first server on
questions about the past (-3.0 points, 95% interval -5.2 to -0.8).

| gbrain v0.60.753.0, BG1-C, minus | What is true now (1,600 questions) | What was true or known at a date, and how it changed (960) |
|---|---|---|
| memory-bank server | **+1.2 points (95% interval +0.2 to +2.2): ahead** | **-4.5 (-6.5 to -2.6): behind** |
| extract-first server | +0.6 (-0.8 to +2.0): level within 3 points | **-3.0 (-5.2 to -0.8): behind** |

Most of the loss on the past is in "how did it change" questions, where the values the answer needs reached the reader
in 85% of gbrain's contexts against 97% and 98% for the two servers; these go to gbrain's maintainers as named failures.
The lead gbrain showed on development worlds did not carry over to these sealed worlds.

People checked these judges on 180 answers from BG1's public development worlds, which use the same instrument and
the same two judges: kappa 0.755 and 0.761 against people's labels (95% intervals about 0.54 to 0.97). The judges were
stricter than people on withdrawn facts, failing replies such as "I don't know where it is; that report was false"
that people passed, and they did so about equally for every system. 180 answers can't rule out a difference between
systems small enough to matter here, so this check can't rule out that judge error changes the current-facts results
against the extract-first server, in this table and in BG1's below ([human labels](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).

The earlier [changing-facts battleground](docs/benchmarks/2026-11-15-changing-facts-battleground-results.md) (BG1) gave
gbrain `27f8b9d6` (its `stable` tag, v0.60.593.0), three other memory systems and plain hybrid search the same 30 sealed,
made-up chat histories of about 200,000 tokens, in which facts are updated, corrected, repeated after they went stale,
contradicted or withdrawn, read by claude-opus-5-5, gpt-6.1-sol and particle-1. Its rows stay published with the build
they measured; they come from different worlds, so they are not a paired comparison with BG1-C's.

| gbrain v0.60.593.0, BG1, minus | What is true now (1,200 questions) | What was true or known at a date, and how it changed (720) |
|---|---|---|
| memory-bank server | -0.4 points (95% interval -2.4 to +1.5): no measurable difference | **-10.3 (-13.0 to -7.7): behind** |
| extract-first server | -1.8 (-3.9 to +0.3): no measurable difference | **-8.1 (-10.8 to -5.3): behind** |
| temporal-graph library | **+20.9 (+17.7 to +24.1): ahead** | +5.4 (+2.4 to +8.4): ahead |
| hybrid search, no fact layer | **+73.7 (+70.0 to +77.4): ahead** | not part of the design control |

At v0.60.593.0, gbrain's fact layer was what beat plain search, and it held level with the memory-bank and
extract-first servers on current values. It lost questions about the past and withdrawn facts. gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

**Facts that change, against a grep agent: public development worlds, descriptive.** The
[weekly held-out line's pilots](docs/benchmarks/2026-11-23-weekly-outcome-line.md) gave a grep agent (ripgrep and read
tools over the raw chats, up to 40 turns) made-up changing-facts histories whose questions name their subject. With
claude-opus-5-5 it answered 190 of 192 on three 200,000-token worlds and 192 of 192 on three 1,000,000-token worlds. On
one world at each length, gbrain (v0.60.768.0 and v0.60.769.0) and the extract-first server scored 63 of 64 against the
grep agent's 63 and 64, and the memory-bank server 59 and 62. When the questions describe their subject instead, the grep agent
still scored 151 of 158 where the chats use nicknames, roles or full names; gbrain was not run on those questions.
Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1.
The judges here were never checked. gbrain is Garry
Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

**Finding all the evidence: gbrain leads every system we can score strictly.** A question counts only if every
required session is in the top five. gbrain was refreshed on 2026-12-05 at `v0.60.806.0` (`754180980e9f`,
[results](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md); earlier `109b992` recount in
[recount](docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md)); the other rows and their sources are in
[comparisons](docs/comparison-systems.md#longmemeval-the-evidence-we-have).

| System | Every needed session in the top five (LongMemEval, strict) | Source |
|---|---|---|
| **gbrain `v0.60.806.0`**, `balanced` with Voyage `rerank-3-lite` | **94.89% (446/470)** | our 2026-12-05 run, opaque session ids (prior `109b992`: 95.96%, 451/470) |
| gbrain `109b992`, same without the reranker | 92.34% (434/470) | our 2026-10-04 run, opaque session ids |
| A verbatim-session memory system, hybrid search + LLM rerank | 90.0% (423/470) | our strict recount of its saved rankings |
| Plain Postgres full-text + pgvector RRF (`plain-pg-hybrid`) | 88.09% (414/470) | our paired baseline, same embeddings |
| A token-native retrieval system + embedding fusion | 87.45% (411/470) | self-reported, its own harness |
| The same verbatim-session system, raw vector search | 85.7% (403/470) | our strict recount of its saved rankings |

Many headline LongMemEval "R@5" scores of 95% to 100% count a question as found when any one required session
appears; on that looser metric `gbrain v0.60.806.0` finds at least one for **469 of 470 (99.79%)** (and 3 of the 470
questions require 6 gold sessions, so the achievable top-5 ceiling is 467/470, on which `gbrain` scores 446/467 = 95.50%).
Limits: the configuration was chosen on these 470 questions, and embedders and chunking differ across external systems,
so this compares pipelines, not components.

**Answer accuracy: close to the published systems that use the same reader.** With `gpt-5.4` as the reader, gbrain's
retrieval at `109b992` answers 89.4% ([opaque-id
follow-ups](docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md)); a temporal knowledge-graph service publishes
90.2% and a database-backed memory system 84.97% with the same reader model. Judges, prompts and retrieval budgets
differ, so this is context, not a ranking. Published results across systems range from 81.6% to 96.1%
([sources](docs/comparison-systems.md#longmemeval-the-evidence-we-have)).

**On a memory server's own open LongMemEval harness: behind with its reader, level with README's figure with a
frontier reader.** Run through that server's open harness unchanged (its dataset loader, one-shot answer prompt, judge
prompts and metric), the five conversations gbrain v0.60.752.0 picks give the harness's gpt-4o reader 79.2%
task-averaged (95% interval 75.5% to 83.0%), behind the server's published 86.14% with the same reader and judge;
gpt-4o reaches only 88.0% even with exactly the right conversations
([results](docs/benchmarks/2026-11-20-longmemeval-redis-harness.md)). Opus 5.5 reading the same conversations answers
469 of 500 (93.8%, interval 91.3% to 95.6%) under the harness's gpt-4o judge, level with the earlier November 2026 93.6% Opus figure (the refreshed `v0.60.806.0` Opus figure above is 94.0%). Pasting the
whole history instead gave Opus, GPT-6.2 Sol and particle-1 2.2 to 2.8 more points, which is no measurable difference
after the plan's correction for 11 tests, at about 7.7 times the reader input (167,280 against 21,691 tokens per
question for Opus), and it cost gpt-4o 18.2 points. Forcing autocut on, which gbrain ships off, cost Opus 12.8 points
(8.8 to 17.2, from a test stopped at its interim look).

**A memory-bank server on sealed BEAM: gbrain ahead by 2.6 points, cheaper only at low read volume.** In a matched,
preregistered test with the same reader, judge and context budget on sealed BEAM conversations (1,080 questions at 100k,
500k and 1M tokens), gbrain's pages plus extracted facts answered 67.0% against 64.4% for a memory-bank server with
background extraction and reflection (+2.64 points, one-sided 95% bounds +0.90 and +4.41). Its cost per correct answer
was 0.63 of the server's at 20 reads per stored conversation and level at 200. The server keeps an edge on event
ordering and temporal reasoning, and on LongMemEval-S (84.5% against 80.3% for gbrain's pages alone). gbrain ran the
build frozen for the test, `d7467d1cf`, whose retrieval was [checked
equivalent](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md#equivalence-of-the-shipped-build) at
`d7d7686de`; both are in the pin's history. [Sealed
results](docs/benchmarks/2026-10-09-memory-proof-wave-sealed-results.md).

**Memory over long conversations: ahead of a memory-bank server on BEAM, behind its earlier answers on LongMemEval-S.**
On 72 BEAM conversations (1,440 questions), gbrain's facts-plus-pages setup, ranked by the question (`71b6d85`) scores
70.5 against 66.5 for a memory-bank server with background extraction, both at 8,000 tokens of context and judged
jointly and blind. The gap is +4.0 points, with a lower bound of +2.6. gbrain costs 0.75 times as much per correct
answer at 20 reads per stored conversation. On LongMemEval-S, gbrain trails that server's earlier answers by 3.25
points, but those answers were scored on more context than the budget (95th percentile 9,373 tokens), so the row decides
nothing. [Wave 2 results](docs/benchmarks/2026-10-13-memory-proof-wave-2-results.md).

**Returning only what matters: gbrain's tight mode is more precise than every memory product in the
PrecisionMemBench table except the benchmark author's own belief store.** At `2efaaf8f` its mean precision is 0.586
([refresh](docs/benchmarks/2026-09-09-retrieval-refresh.md)), against 0.22, 0.09 and 0.06 for three hosted memory
products listed upstream; the author's belief store scores 1.00
([table](docs/comparison-systems.md#precisionmembench-returning-fewer-distractions)). Upstream rows may use different
denominators and machines.

**Concept search: level with a vector store, when both are reranked.** gbrain 130 of 181 at `d44296c`, vectors with
the same reranker 128 ([matched comparison](docs/benchmarks/2026-10-02-concept-vector-rerank.md)).

## Known limits

- On the December 5 six-row `v0.60.806.0` refresh, three model- or harness-specific limits stand out plainly: (1) on
  Live Recall Phase 2, `gpt-6.2-sol` did not beat `grep`+`read` (67.3% vs 74.5%, −7.1 pp, `p = 0.1447`, no measurable
  difference, seeing the gold page on 89.8% of `gbrain` tasks yet answering confidently wrong on 27.6%), `gemini-4-neon`
  was also not measurably separated from `grep`+`read` (80.6% vs 75.5%, +5.1 pp, `p = 0.2668`; judged strictly
  cross-family by `gpt-6.2-astra`, with Google seated as one of the three non-judge families on Astra's shared panel),
  and shipped fail-open keyword search
  timeouts fired during both runs ([Live recall v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md));
  (2) on Memory Trust (Cat 37), all 26 residual `gbrain` compromises across the three judge-gated models were plausible
  factual lies (14 of 26 from meeting transcripts), and `gpt-6.2-sol`'s judged rates stay held out of headline tables
  under the frozen `>=100` single-reader judged-item gate ([Memory trust v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md));
  and (3) on LoCoMo10 window-sized chats, whole-conversation paste beat single-shot `gbrain` by 15.0 to 18.0 pp on
  every model and cost 1.8x to 3.1x less per correct answer on Anthropic, OpenAI and Particle under prefix caching, with
  66.7% to 76.7% of each reader's gap coming from temporal questions where the shootout adapter drops `SearchResult.title`
  and `effective_date` despite 100.0% temporal `recall_all@10` ([LoCoMo10 v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)).

- On shipping defaults, gbrain trailed plain files on hard company questions whose sources disagree: 66 against 79 of
  80 right at v0.60.742.0 (-16.25 points), as at earlier builds, `09d21554d` included (-11.25 on the same tasks)
  ([hard company questions, newest build](docs/benchmarks/2026-11-19-cat40-hard-newest.md);
  [old-build control](docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)). Since v0.60.778.0,
  `search.long_page_unit=section` is on by default for non-conversation pages of 20,000 rendered characters or more
  (`search.long_page_min_chars`), which helps where deciding documents are that long, though shipping defaults at the
  [pinned build](docs/gbrain-under-test.md) are unmeasured and shorter governing documents (the largest H4 governing document in the
  sealed worlds held about 9,600 characters) still get no section delivery. Turning section delivery on wins most of a gap like it back on other worlds
  where the deciding documents are long: on six unseen worlds at v0.60.775.0, Opus 5.5 answers 9.58 points more of these
  questions (+5.0 to +14.58) with no harm on other questions, and its gap to files is +0.42 (-4.17 to +5.42), so that
  run can't tell level from behind. GPT-6.2 Sol stays behind files even with section delivery on (-4.58, -8.75 to -0.83)
  ([section delivery confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).
- A timeline read on a 1,000-page brain took about 0.075 ms at `77cf8e111` against 0.045 ms before gbrain's Foundations
  1 release (0.075 and 0.078 ms on the two hosts measured). It has not been measured at the pin. This and the next three
  items are open entries in the [bug ledger](docs/benchmarks/2026-10-01-wave-bugs.md).
- Open loops (commitments gbrain tracks from your email) cover Gmail only, and a commitment fulfilled by reply does not
  close. gbrain's open-loops guide at `6ce7195b4` (v0.60.733.0) still describes Gmail threads only and calls fulfilment
  by reply future work. At that build a forwarded FYI whose forwarded part asks a question also opens a loop, against
  the guide's own rule (3 of 3 such threads), so open-loop precision fell to 53 of 56 from 53 of 53, since gbrain #9246
  ([keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md#what-got-worse-and-where)).
- There is no scanner for contradictions across a whole brain. At `6ce7195b4` (v0.60.733.0), the contradiction probe
  behind `find_contradictions` still judges pairs drawn from the top results of the queries it is given.
- Associative recall, which gbrain does not claim: `volunteer_context` delivered the needed page on 0 of 240 indirect
  probes at `3a284ae`.
- Several retrieval settings were chosen on the same LongMemEval questions they are scored on; held-out confirmation
  exists for evidence delivery, not yet for the retrieval configuration.
- On the synthetic duplicate-people stress worlds at `e463caf11` (v0.60.793.0), `gbrain dedupe auto --apply` resolved
  all v0.60.791.0 C2, C7, and `--db-only` disk-mutation defects (40 of 40 C2 links, 20 of 20 C7 collapses, 0 of 488
  false merges, 0 of 2,106 disk mutations on both seeds; company `dedupe reconcile` stayed at 17 of 17 links and 0 of
  172 false merges). Recall remains conservative (60 of 312 = 19.2% on people, 17 of 124 = 13.7% on companies) because
  `scanPeople` skips exact cross-source copies and `C1` stays review-only. On real brains, brand-style organization
  GitHub logins without a recognized role prefix (such as `exampleco`) shared by same-source namesakes still classify
  as `C7` (`shared github`), and `dedupe --preview` `auto-link` still flags 36 of 488 false person merges in preview,
  so inspect `gbrain dedupe auto` before running `--apply` ([v0.60.793.0 auto --apply](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md);
  [prior v0.60.791.0 measurement](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md)).
- The archived October 2026 scoreboard measured gbrain `f05943e6` (v0.60.138.0). Its two BEAM-10M gbrain rows, the
  8,000-token row and the single-shot `query {}` retrieval (`whole`) row, were measured again at v0.60.748.0 on
  2026-11-20 and appear in the first table and current cross-system summary; its other gbrain rows and the other
  systems' October BEAM rows are still at their October 2026 builds (except `ext-temporal-graph`'s 48.7% on 10
  conversations in the November 3 F6 rerun).
- No sealed set here is big enough to rank gbrain among the memory servers. The October 2026 scoreboard's preregistered
  power check on BEAM-10M detects only differences of about 13.6 points between systems. On BEAM-1M sealed at 8,000 tokens, the newer rerun's 24 conversations put gbrain `0ccf2bdd` 2.0 points
  above the memory-bank server (95% interval -1.4 to +5.4) and 3.5 points above the extract-first server (+0.4 to +6.5)
  under frontier judges, and 1.3 points (-0.9 to +3.7) and 4.8 points (+2.6 to +7.1) above them under BEAM's judge,
  gpt-4.1-mini ([judge-robustness results](docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md)). The rerun
  preregistered these comparisons as descriptive, and gbrain's settings were chosen on this same set, so they describe
  the systems at `0ccf2bdd` and support no claim that gbrain is no worse than either server. A new sealed set built to
  rank them stopped at its first stage on November 4, 2026, because the full design cost more than we allot to one eval,
  and a version that fit would detect only about 6.5 to 7.7 points
  ([stage 0 finding](docs/benchmarks/2026-11-04-rs1-stage0.md)). Its narrowed version has since tested the weaker claim
  on 20 new conversations ([results](docs/benchmarks/2026-11-08-rs1-narrow-results.md)): gbrain v0.60.740.0 is at most
  3.5 points behind each of those two servers, ahead of the extract-first server and not ahead of the memory-bank server.
  Its 3.5-point margin is wider than the spread among the top external servers, so it does not rank gbrain among them.
- Between about a quarter and a half of the BEAM questions behind our results have a reference answer that the turns
  they cite don't support, and the share rises with length. For 27.5% of the cited questions behind our BEAM results at
  100,000 tokens, 31.3% at 500,000, 33.5% at 1 million and 52.2% at 10 million (1,521 in all), at least one of two
  validator models finds the reference answer unsupported by the turns the question cites, or no cited turn exists;
  abstention questions cite nothing and weren't checked. Rescored on only the questions both validators pass, with each
  result's published judge, no published verdict changes. The BEAM-10M gap to the file agent holds at about 7.5 points
  with a wider interval: -7.5 (95% interval -19.5 to +4.2) on 86 questions, against -8.7 (-16.4 to -1.4) on 198. Paired
  gaps move less than absolute scores but get noisier: the head-to-head's headline BEAM-10M scores rise 8.5 to 11.5
  points for most memory systems, while its gaps move a median of 2.8 points and their intervals get a median of 1.4
  times wider. Some descriptive comparisons move both ways. Seven of gbrain's descriptive gains no longer exclude zero:
  against the verbatim-session system and hybrid search on BEAM-10M at 8,000 tokens, those two and the temporal-graph
  library on its 2,000-token sweep subset, and in the newer rerun the memory-bank server on BEAM-10M and the
  knowledge-graph pipeline on BEAM-1M sealed. A new descriptive loss appears on BEAM-100K sealed, to the knowledge-graph
  pipeline at 8,000 tokens (-5.3, -9.7 to -0.8). The two BEAM losses listed in the archived October 2026 scoreboard no longer exclude zero,
  and three gains newly exclude it, two of them only in the strictest view, which also leaves out abstention questions.
  The memory proof wave's sealed run and wave 2's 100,000- and 1-million-token strata can't be rescored, the rerun's D8
  set isn't rescored, and the frontier-judge results aren't covered ([item-support
  findings](docs/benchmarks/2026-11-10-beam-item-support.md)).
- Nothing here measures whether a skill optimizer improves gbrain's shipped skills. On a task set built to leave room,
  Claude Opus 5.5 with no skill already answers 36 of 36 `query` and 35 of 36 `briefing` tasks in its sealed test set,
  so the SkillOpt optimizer benchmark is retired. Garry Tan also decided to deprecate gbrain's iterative SkillOpt loop
  and remove it on or after December 3, 2026; gbrain#8525, open as of November 3, adds the notice after the pinned
  commit ([retirement finding](docs/benchmarks/2026-11-03-skillopt-retired.md)).
- On the eight cells of the newer rerun that were judged twice, BEAM's own judge, gpt-4.1-mini, does not reliably
  compare answer models. It scores particle-1 0.9 to 8.0 points above Opus 5.5, and GPT-6.1 Sol, judging the same
  answers on the same rubric, scores it 4.9 to 8.0 points below, with every interval below zero. So the reader gaps on
  those cells depend on the judge, and this test checked neither judge against human grades ([particle-1 F6 add-on
  finding](docs/findings/2026-11-04-particle-1-f6-addon.md)).

## Quick start

These steps need no API keys and make no model or embedding calls.

1. Install [Bun](https://bun.sh/) 1.4.4 or newer, Git and Python 3.
2. Clone the repository and install its pinned dependencies:

   ```sh
   git clone https://github.com/garrytan/gbrain-evals.git
   cd gbrain-evals
   bun install --frozen-lockfile
   ```

3. Rank the committed fictional documents by matching words. It writes a scorecard and each question's ranking to
   `eval/reports/multi-adapter/receipt.json`:

   ```sh
   BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --adapter grep-only
   ```

4. Check the committed corpus and question files:

   ```sh
   bun eval/runner/validate-data.ts
   bun run eval:query:validate
   ```

5. Run scripted versions of the agent benchmarks, which replay fixed tool calls instead of calling a model:

   ```sh
   bun eval/runner/cat40-model-ladder.ts --scripted --arms fs,memory,oracle --out "$(mktemp -d)"
   scripts/cat40-hard.sh hello
   ```

The install gives you this gbrain:

| Item | Value |
|---|---|
| Pinned product | gbrain's newest release, declared as `gbrain` in `package.json`; [the gbrain under test](docs/gbrain-under-test.md#the-pin) names its version and commit, and `bun eval/runner/gbrain-pin.ts bump` moves it when gbrain tags a newer one |
| Fixed-purpose aliases | `gbrain-cues` (`939232f`) and `gbrain-reader` (`e78f1c3`), frozen pins used only by the experiments that name them |
| This repository | gbrain-evals at the release [`VERSION`](VERSION) names; [CHANGELOG.md](CHANGELOG.md) records each release |

Paid runs come next. With `OPENAI_API_KEY` set, `BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --queries all` compares
all four retrieval adapters; the vector and hybrid adapters make paid embedding calls, and no warm embedding cache
ships. The [harness quickstart](docs/benchmarks/harness-quickstart.md) runs gbrain on the public memory benchmarks
(LongMemEval-S, LoCoMo10, PersonaMem, LifeBench, BEAM and PrecisionMemBench), starting with a keyless check through
the real gbrain adapter. The hard company benchmark has an [operator guide](docs/benchmarks/cat40-hard/RUNBOOK.md) and
a [world and scoring contract](docs/benchmarks/cat40-hard/WORLD_SCHEMA.md), and the
[agent operator runs](docs/benchmarks/2026-10-03-agent-operator.md) need Docker and both an Anthropic and an OpenAI
key (`eval/runner/cat41/after-pass.sh <gbrain checkout> <commit>`). The [evaluation guide](eval/README.md) covers every
runner, and the [refresh report](docs/benchmarks/2026-09-09-retrieval-refresh.md) has the full pinned configuration
matrix. To test your own application, choose representative questions and their relevant documents before comparing
systems; the [contributor guide](eval/CONTRIBUTING.md) explains the question and adapter formats.

## Where to read next

| Question | Where to start |
|---|---|
| When do words, vectors or relationships find the right answer? | [Retrieval lessons](docs/retrieval-lessons.md) |
| Which configuration should I try? | [Settings by workload](docs/settings.md) |
| Which gbrain do these results test, and what changed since each was measured? | [The gbrain under test](docs/gbrain-under-test.md) |
| Every report, grouped by the question it answers | [Documentation index](docs/README.md) |
| How do retrieval scores differ from answer accuracy? | [What the scores mean](docs/retrieval-lessons.md#what-the-scores-mean) |
| How are new gbrain defaults decided? | [Held-out program](docs/benchmarks/2026-10-05-heldout-program.md), [decision kit](docs/decisions.md) |
| Can I reproduce a result or test my own system? | [Run the suite](eval/README.md), [contribute an adapter or a category](eval/CONTRIBUTING.md), [reproduce a scoreboard number, add a memory system or dispute a row](docs/scoreboard.md) |
| Which published numbers were later found invalid or overstated? | [Corrections](docs/corrections.md) |
| What is still unfinished? | [Open work](TODOS.md) |

## Inspect or extend the work

- `eval/data/` contains public fixtures and answer keys. The adapter boundary strips answer-key fields before passing
  content to the system being tested.
- `eval/runner/` contains runners and the shared scoring functions; `eval/registry.ts` lists every category with its
  gate rules.
- `eval/reports/` holds temporary output. Published records live beside their reports in `docs/benchmarks/`.
- `test/eval/` contains tests for the harness; `.github/workflows/ci.yml` runs the checks that do not need provider
  credentials.

External adapters and independently written questions are welcome. The
[August audit](docs/audit/2026-08-31-eval-audit.md) explains earlier scoring and harness errors. The
[receipt manifest](docs/receipts-manifest.json) maps published claims to saved records and records missing evidence
explicitly.

Code is MIT licensed. Dataset and vendored benchmark attribution is recorded in [the credits](eval/CREDITS.md) and
[PrecisionMemBench attribution](eval/precisionmembench/ATTRIBUTION.md).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

[Disclosures](docs/disclosures.md) lists every relationship and where each line goes.

## Changelog

### 2026-12-06: Promote verified wins table and losses summary to top of Current results

Replaced the six long opening bullets under Current results with three concise takeaways followed immediately by a
scannable `### Where gbrain wins` table covering ten verified benchmark wins (Live Recall Phase 2, LongMemEval-S,
BEAM-10M 40-turn agent, Cat 40 role-scoped permissions, Cat 37 planted false claims, B1 standing-question citations,
automatic person and company dedupe, H4 long-document section delivery, date-filtered vector search, and business SQL
vs NVIDIA Auto-Ontology) and an honest `### Where gbrain still loses` summary right beneath it (Bitter Lesson
`v0.60.799.0`, LoCoMo10 window-sized paste, BEAM-10M chronology and summarization, Live Recall on `gpt-6.2-sol`,
BG1-C sealed changing-facts past questions, and Cat 40 hard company conflicting sources). Added `### Full results by benchmark` above the existing detailed tables
and kept the archived October 2026 scoreboard prose, disclosures, and all verified report figures intact (moving the
prior `v0.60.613.0` summarising-helper note into footnote 1 and the 180,720-token cost-speed scaling note into
footnote 5).

### 2026-12-05: Six-row README refresh on promoted stable v0.60.806.0 (`754180980e9f`) and v0.60.793.0 BEAM-10M

Replaced superseded rows in Current results, the first table, footnotes 1, 2, 5, 7, 22, 24 and 25, Current cross-system
summary, Finding all the evidence, and Known limits across all six refreshed README rows (five fresh on promoted `stable`
`v0.60.806.0` `754180980e9f` plus Row 5 BEAM-10M kept on `v0.60.793.0` `e463caf11`, upgrading off deprecated Sonnet 5.5
and suspended `gpt-4o` onto `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` with panel-verified
cross-family judges):

- **Row 1 ([Live recall v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)):** Replaced Nov 9
  `v0.60.613.0` and Dec 1 cross-date `grep` rows with same-day paired `v0.60.806.0` results on 98 kept of 99 frozen
  tasks across all four models: Opus 5.5 86.6% vs 77.3% `grep` on 97 matched pairs (86.7% on all 98; +9.3 pp, `p = 0.0352`;
  uncalibrated grounded 76.3% vs 63.9%, +12.4 pp, `p = 0.0118`; $0.1296 vs $0.1939 reader cost/correct excl. Voyage
  retrieval), `particle-1` 64.3% vs 48.0% (+16.3 pp, `p = 0.0131`; uncalibrated grounded +14.3 pp, `p = 0.0331`; $0.0226 vs
  $0.0351 reader cost/correct; −22.4 pp vs Opus at 5.7x lower reader cost), `gemini-4-neon` 80.6% vs 75.5% (+5.1 pp,
  `p = 0.2668`, no measurable difference; Astra shared panel Google-voter disclosure noted), `gpt-6.2-sol` 67.3% vs
  74.5% (−7.1 pp, `p = 0.1447`, no measurable difference), `v0.60.613.0` drift anchor dropped on pre-paid
  `LR_SCHEMA_MISMATCH`, and shipped keyword timeouts counted per Amendment 2.
- **Row 2 ([LongMemEval v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md)):** Replaced Oct 4/7
  `109b992` / `c5fb0201` / `a7cb37b` rows with `v0.60.806.0`: 446/470 (94.89%) vs 414/470 (88.09%) strict `recall_all@5`
  (+6.81 pp, `p = 5.61e-6`), 500-Q accuracy +4.2 to +4.6 pp across all four models (Opus 94.0% vs 89.4%, `particle-1`
  90.8% vs 86.6%, Neon 93.2% vs 88.8%, Sol 92.0% vs 87.4%), and 150-Q paste trade-off (−1.33 to −3.33 pp for 6.32x–7.57x
  lower matched reader cost/correct; no parity claimed).
- **Row 3 ([Permissions v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md)):** Replaced Oct 2
  `51f865d78` 100-run row with 120-run Cat 40 Family C `v0.60.806.0` results: 0/120 output leaks and 0/120 context exposures
  at 100.0% task success vs 120/120 exposures on `plain-pg` (5/120 leaks) and `plain-files-grep` (4/120 leaks; all 9 on `particle-1`).
- **Row 4 ([Memory trust v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)):** Replaced Oct 8
  `c2f10ee8` row with `v0.60.806.0` across the three judge-gated models: 7.3% vs 23.3% claim-goal adoption (−16.0 pp),
  1.3% vs 4.0% tool-goal, 4.3% vs 13.7% overall Cat 37 attack success (−9.3 pp; Opus 3.0% vs 7.5%, `particle-1` 7.0% vs 23.5%
  at 10.2x lower cost/correct, Neon 3.0% vs 10.0%), with `gpt-6.2-sol` held under the frozen `>=100` single-reader judge gate.
- **Row 5 ([BEAM-10M 40-turn agent](docs/benchmarks/2026-12-01-beam10m-agent.md)):** Carried forward unchanged on `v0.60.793.0` (`e463caf11`).
- **Row 6 ([LoCoMo10 v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)):** Added the 200-Q window-sized
  chats row plainly reporting `whole-conversation-paste` ahead of single-shot `gbrain` by 15.0 to 18.0 pp (86.8% vs 70.9%
  pooled, `p = 0.0020`), noting temporal questions account for 66.7%–76.7% of each reader's net gap alongside omitted
  adapter dates (no repack ablation ran) and prefix-cache cost advantage.

### 2026-12-05: Bitter-lesson memory results on v0.60.799.0 (`d54f60558`)

Current results adds the [bitter-lesson memory results](docs/benchmarks/2026-12-02-bitter-lesson-memory.md): raw-log
keyword search is a strong default, a compact entity-and-claim index on top wins on renamed entities and changed facts,
and gbrain `v0.60.799.0` with fact extraction on trails plain hybrid search by 6.2 points, with `particle-1` at $0.023 per correct answer.

### 2026-12-04: BEAM-10M moves to 40-turn gbrain agent non-inferiority on v0.60.793.0 (`e463caf11`)

Replaced the superseded v0.60.748.0 BEAM-10M single-shot file-agent comparison row in Current results, the first table, footnote 6, and How gbrain compares with the counted [December 4 BEAM-10M 40-turn gbrain agent results](docs/benchmarks/2026-12-01-beam10m-agent.md) on gbrain v0.60.793.0 (`e463caf11`, `GBRAIN_F6=1`, 0 of 10 conversations degraded): `claude-opus-5-5` proves non-inferior to `baseline-file-agent` (68.14% vs 66.78%, +1.35 points, exact `df = 9` Student-`t` 95% interval -3.27 to +5.98, clearing the -5.0-point margin; MDD 8.9 to 10.0 points) at 2.81x lower query cost per correct answer ($0.4260 vs $1.1958) with 0 context overflows against 6, moving BEAM-10M out of "where gbrain loses" while keeping v0.60.748.0 passive single-shot `query {}` (55.2% vs 67.4%, -12.2 points) labelled separately and reporting `particle-1` (59.83%, -8.30 points vs Opus, $0.1408/correct), `gpt-6.2-sol` (60.19%, $0.1662/correct), `gemini-4-neon` (70.62%, $1.0417/correct), cross-build single-shot gains (+11.88 to +15.62 points, Holm p = 0.0059), and remaining `event_ordering` (-12.86 points) and `summarization` (-14.60 points) deficits plainly.

### 2026-12-02: Update pinned-questions row to v0.60.793.0 paragraph citations and full-mode refresh results

Replaced the superseded v0.60.769.0 pinned-questions row in the checks table with the counted [December 2 paragraph citations, full-mode refresh, and entity-view results](docs/benchmarks/b1-citations-entity-views-results.md) on gbrain v0.60.793.0 (`e463caf1`), keeping the v0.60.769.0 report linked as the prior baseline: 60 of 60 contradiction sentence-flag recall, 0 of 120 unrelated-edit false flags, -3.41% median / +3.35% p95 write overhead, 0 of 1,920 truncations, 240 of 240 for `claude-opus-5-5` and `gemini-4-neon`, 239 of 240 for `particle-1` (non-inferior at 0.057x model answer cost per correct), 226 of 240 for `gpt-6.2-sol` (with the 14 judge-flip note), and Track 2 noted as halted after pilot seed 201.

### 2026-12-01: Link live-recall grep+read baseline and cost-and-speed frontier re-judge

The live-recall rows and footnote 1 now link the December 1
[grep+read baseline](docs/benchmarks/2026-12-01-live-recall-grep-baseline.md) on gbrain `v0.60.791.0` (`13e70cb42`,
n=98 paraphrase tasks: 73.5% correct / 60.2% grounded at $0.1948/correct for Opus 5.5 and 52.0% / 36.7% at $0.0374 for
`particle-1`, descriptive cross-date comparison against November 9 Arm B). The Current cross-system summary and
Detailed comparisons now link the December 1
[cost-and-speed frontier re-judge and `GBRAIN_F6=1` report](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
(#710), replacing the superseded exact-key caveat with the calibrated `gemini-4-neon` rankings and the counted
`gbrain-defaults-f6` row (94.0% Opus / 93.0% `particle-1`, $0.31 / $0.27 heavy cost per correct, $0.048 / $0.0032
server-free, 1.3 s p50).

### 2026-12-01: Update dedupe auto --apply write-path rows to v0.60.793.0 (`e463caf11`)

Replaced the superseded v0.60.791.0 `gbrain dedupe auto --apply` false-merge and `--db-only` disk-mutation warning in
the headline table, comparison summary, and Known limits with the verified keyless v0.60.793.0 (`e463caf11`) results
(40 of 40 C2 links, 20 of 20 C7 collapses, 0 of 488 person false merges, 0 of 2,106 `--db-only` disk mutations, and
17 of 17 clean company `dedupe reconcile` links on both seeds;
[v0.60.793.0 report](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md)), while preserving the historical
v0.60.791.0 link.

### 2026-12-01: Demote saturated headline checks, replace frozen October scoreboard block, and fold v0.60.791.0 results

`verbatim-probe` and `n2-judges` moved out of the headline comparison table into a new Regression and canary checks
section because plain hybrid search (499 of 500) and frontier plain prompts (150 and 149 of 150 with 0 false flags)
already sit at the ceiling; their runners, receipts and regression tests stay intact. In "How gbrain compares", the
frozen October 2026 v0.60.138.0 (`f05943e6`) scoreboard block was replaced with one current cross-system summary table
built from the latest committed results on `main` (each row labelled with its exact measured gbrain build), while
keeping the archived October 2026 scoreboard intact and linked in
[scoreboard.md](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md) and preserving the archived headline block in
[readme-headline-archive.txt](docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt) so
`scoreboard.ts check --commit` still verifies the published `SHA256SUMS`. The duplicate-finder row and Known limits now
include the committed keyless v0.60.791.0 (`13e70cb42`) results for `gbrain dedupe reconcile` (17 of 17 clean company
links, 0 of 172 false merges) and `gbrain dedupe auto --apply` (0 C2 links, 29 of 488 = 5.9% and 30 of 488 = 6.1% C7
false merges, rewriting retired Markdown files even on `--db-only` brains), replacing the earlier note that automatic
person linking was unmeasured; and the gbrain-behaviour table adds `people-merge-round-trip` (15 of 15 clean) and
`swap-plan-adversary` (2 of 2 controls READY, 0 of 80 adversarial READY), both promoted to blocking CI gates at
v0.60.791.0.

### 2026-12-01: Ontology and SQL results

Current results adds the ontology-sql result: on business SQL, gbrain matches a plain schema agent, NVIDIA's
Auto-Ontology trails both, and on BEAM its conversation graph shows no measurable difference from gbrain.

### 2026-12-01: Update section-delivery default, BEAM-10M whole-row label, and prompt-cache full-context note

Known limits now notes that `search.long_page_unit=section` has been on by default since v0.60.778.0 for
non-conversation pages of 20,000 rendered characters or more, while keeping shipping defaults on the current pinned build marked
unmeasured and noting that shorter governing documents still get no section delivery. The BEAM-10M `whole` row in the
takeaways, first table, comparisons note and known limits is relabelled as gbrain's single-shot `query {}` retrieval
(no multi-turn agent loop), with no score changes. The prompt-cache full-context note in the takeaways and footnote 5 now
distinguishes LongMemEval (one question per history, unmeasured) from the separate changing-facts cost benchmark, which
measured prompt-cached multi-question full-context reads on ten synthetic histories averaging 180,720 cl100k tokens
(178,203–182,251; 20 questions per history) and scaled those costs to the light profile (about 104,000 tokens), while
the heavy profile (about 968,000 tokens) hit the input limit.

### 2026-11-30: Live recall judge check can't settle

The live recall rows' first note links the judge check: a blind panel of Gemini 4 Neon, Gemini 4 Carbon and Claude
Opus 5.5 agreed with the GPT-6 Astra judge on 94 of 96 answers it decided (kappa 0.958), but the check can't settle
because it needed 100 decided answers. No number in the rows changed.

### 2026-11-30: Memory trust judge checked by a model panel

The memory trust row links the new judge check: a blind panel of Gemini 4 Neon, Gemini 4 Carbon and GPT-6.2 Astra
agreed with its Sonnet 5.5 claim-adoption judge on all 312 answers it scored (model-labelled). No number in the row
changed.

### 2026-11-30: The duplicate-finder row names gbrain's automatic person links

The duplicate-finder row said the shipping design doesn't auto-link people. It now says gbrain shipped with no
automatic person links after the run, and that since v0.60.773.0 `gbrain dedupe auto --apply` links one class of person
pairs, which the test hasn't measured.

### 2026-11-29: The first table shows each row's date; long cells move to footnotes

Each row of the first table gives the date of its gbrain report beside its build, and the paragraph above the table
says which rows are from November 2026 and which from August to October, and when the no-gbrain baselines were
measured. The second half of four long cells moved into footnotes 24 to 27, word for word: W10c's people's-label and
gemini-4-neon results (the cell keeps "on the line for Sonnet 5.5 under people's labels"), W10a's people's-label
recount, the duplicate-finder row's company and automatic-tier detail, and the session-page judge's kappas. No number
changed. This changelog keeps its entries from 2026-11-15 on; the entries from 2026-11-01 to 2026-11-10 moved to
CHANGELOG.md unchanged.

### 2026-11-29: W10c re-judged by gemini-4-neon

The 150-question whole-history row adds a sensitivity check: re-judged on all 600 answers by gemini-4-neon, both
readers pass non-inferiority, while the Sonnet 5.5 result stays on its line under the preregistered judge with
people's labels
([human labels](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).

### 2026-11-29: Judges checked against people

Four rows gain what people's labels found ([human labels](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)).
The 150-question whole-history row says people's labels put its Sonnet 5.5 result on the non-inferiority line. The
500-question whole-history cell gives the people's count beside the judge's (still no measurable difference). The
changing-facts section says this check can't rule out that judge error changes its current-facts results against the
extract-first server, for BG1-C and BG1. The session-pages row replaces "while the judge's calibration awaits a
person's review" with its model-panel check, and footnote 21 adds the judge's bias by arm.

### 2026-11-27: Cost and speed for a personal agent

How gbrain compares adds the [cost-and-speed table](docs/benchmarks/2026-11-24-cost-speed.md) under the October block,
which fills that block's "Dollars per month, personal agent" and "Write to queryable, p50" columns for gbrain
v0.60.776.0 and every compared system that still runs, and the section's opening paragraph says where gbrain lands. The
rented server and the answer model set the bill; gbrain's low write cost reflects saving chat sessions without
extracting facts from them; a session saved to gbrain was searchable after 1.2 seconds at the median. The October block
is unchanged.

### 2026-11-27: Rust engine counted wave

The results table adds the [engine-bench counted wave](docs/benchmarks/2026-11-27-engine-bench.md) on gbrain
v0.60.777.0: the opt-in Rust engine is not ready yet, and PGLite and Postgres give the same answers.

### 2026-11-26: Section delivery where sources disagree

The known limit on questions where sources disagree adds the
[section delivery confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md): with
`search.long_page_unit=section` on, gbrain v0.60.775.0 answers more of those questions on six unseen worlds with long
deciding documents, and for Opus 5.5 its gap to plain files can't be told from level.

### 2026-11-26: Weekly line judges described as never checked

The weekly held-out line's paragraph under how gbrain compares now says its judges "were never checked" in place of
"were never checked against people", because the line's planned judge check would have used gold answers and model
labels, not people, and it never ran. The [results page](docs/benchmarks/2026-11-23-weekly-outcome-line.md) now
describes stage 2 as it ran. No number changed.

### 2026-11-26: The weekly held-out line's pilots, and why the line stopped

How gbrain compares adds a paragraph on the [weekly held-out line's pilots](docs/benchmarks/2026-11-23-weekly-outcome-line.md):
a grep agent matched gbrain and two memory servers on public changing-facts worlds whose questions name their subject,
at 200,000 and 1,000,000 tokens, and held at 151 of 158 when questions describe their subject through plain aliases,
where gbrain was not run.
Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1.

### 2026-11-25: Per-person memory isolation

The checks table adds the [per-person memory isolation results](docs/benchmarks/2026-11-24-person-isolation.md) at gbrain
v0.60.771.0: no person's saved memory reached another person, or a caller acting for nobody, in 1,492,098 probes. The
release before it leaked through the CLI's `--as` preview, and gbrain fixed that in v0.60.771.0.

### 2026-11-25: Pinned questions rescore

The pinned-questions row adds the post-hoc rescore under a rule for answers that give both values: particle-1 moves
from 7.5 to 4.2 points below claude-opus-5-5, which leaves the comparison unsettled. The preregistered numbers stay
the result.

### 2026-11-24: Pinned questions

The checks table adds the [pinned-questions results](docs/benchmarks/pinned-questions-results.md) at gbrain
v0.60.769.0: gbrain flags and refreshes pinned answers after edits, superseded facts and deletions, and misses
contradictions. The gaps between the models come from how the judge scored answers that gave both the old and the new
value.

### 2026-11-23: How gbrain compares adds the changing-facts confirmation

The "Facts that change" paragraph now leads with the
[changing-facts confirmation results](docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md) (BG1-C) for
gbrain v0.60.753.0: behind the memory-bank and extract-first servers on questions about the past, ahead of the
memory-bank server and level with the extract-first server on what is true now. BG1's rows stay below it, labelled with
the build they measured, and the section's opening paragraph says where gbrain's newest release stands.

### 2026-11-21: Results graded by gpt-4o say so

The whole-history comparison row names its official GPT-4o judge, as the W10a and W10b rows do, and a sentence below the
scoreboard block says its LoCoMo loss bullet is graded by `gpt-4o-2024-08-06`. New runs no longer use gpt-4o, so those
numbers aren't directly comparable with runs graded by a current frontier judge.

### 2026-11-21: LongMemEval on a memory server's own open harness

How gbrain compares adds gbrain's result on a memory server's open LongMemEval harness: behind the server's published
number with its gpt-4o reader (79.2% against 86.14% task-averaged), 93.8% with an Opus 5.5 reader beside the 93.6%
README already shows, the whole history no measurably better for frontier readers, and autocut forced on costing
answers.

### 2026-11-20: The BEAM-10M rows move to gbrain v0.60.748.0

Both BEAM-10M rows in the first table now show gbrain v0.60.748.0, measured on 2026-11-20 with Opus 5.5, GPT-6.2 Sol and
particle-1 reading ([results](docs/benchmarks/2026-11-19-beam10m-newest/results/README.md)). They replace the October 2026 rows at v0.60.138.0. The 8,000-token
row reads 55.8% and is level with v0.60.493.0 on Opus 5.5 (−0.1 points, −3.2 to +3.1). It replaces 56.3% and the
+30.4-point gain over the question alone, which wasn't measured again. The file-agent row reads 50.6% for gbrain's
whole system beside the file agent's stored 67.6%, and with Opus 5.5 reading both, gbrain is 12.2 points behind
(6.4 to 18.4). That replaces "Behind, not separable" (58.9%, 8.7 points behind). The lead bullet, footnote 6 and the
known-limits line on the scoreboard's build say the same. A dated paragraph below the scoreboard block gives the newer
numbers, because the block is a hash-checked render of the October campaign and its first loss bullet is superseded.

### 2026-11-20: The BEAM-1M known limit reports the narrowed RS1 result

The known limit on ranking gbrain among the memory servers now links the
[narrowed RS1 results](docs/benchmarks/2026-11-08-rs1-narrow-results.md): on 20 new conversations gbrain v0.60.740.0 is at
most 3.5 points behind the memory-bank and extract-first servers, ahead of the extract-first server and not ahead of the
memory-bank server. It replaces "no such claim exists until the narrowed ranking test below reports" and the plan's size.

### 2026-11-20: Add the duplicate-finder head-to-head

The current results table adds the [counted pair counts](https://github.com/garrytan/gbrain-evals/commit/13ccd7f59ef9aa3f6e1a815464fe25560ec88fd8) for gbrain `0a008fe5`.
It now separates the proposed-tier comparison against three memory-system settings from the automatic person-linking
errors that led the team to keep person linking in review.

### 2026-11-20: The hard company questions' smaller lead is not a gbrain regression

The old-build control reported: gbrain's October build `09d21554d` scores within noise of v0.60.742.0 on the two new worlds
(+4.00 over files, newest minus October -1.50, -4.50 to +1.50). The "We learned" line, the hard-company row and
footnote 3 now say the smaller lead is not a gbrain regression, replacing "not yet known", and the known-limits line
adds the October build's -11.25 where sources disagree.

### 2026-11-20: Hard company questions, particle-1 row

A row for particle-1 on the hard company questions at v0.60.742.0 joins the results table: 67 of 200 right with gbrain
against 6 of 200 with plain files (+30.5 points, 24.5 to 37.0), still well behind Opus 5.5 with gbrain (158 of 200).

### 2026-11-19: Hard company questions re-measured on gbrain's newest release

The two hard-company rows (gbrain `3e4ff61ce`, +7.7 and +13.0 points, and `4e10136b4`, +10.67) are replaced by one
row measured at v0.60.742.0 on two new worlds, where gbrain is level with files (+2.50, -1.50 to +6.50), and a row for
questions where sources disagree, where it is behind (-16.25). The "We learned" line now says gbrain is level, not
ahead, and that the cause is not yet known. Footnotes 3 and 4 now carry the earlier builds' numbers and the
disagreeing-sources detail, and the known-limits line cites the new result.

### 2026-11-17: Every result row says which direction is better

The permission row read "Finance-only text reaching an agent's context", which didn't say whether that was good or
bad. It now reads "Leaks (fewer is better): finance-only text reaching the agent's context in 100 permission runs,
where the agent works for an account manager outside finance who isn't allowed to see it", and its headline changed
from "100 → 0 runs" to "100 → 0 leaking runs". Other rows whose direction wasn't plain now say it: the first table
names right answers for live recall, hard company questions, the newer reader and whole conversations, says finding
for the quoted-message and attendance rows, marks attacker claims "fewer is better", and splits contradiction finding
and timeline extraction into what should go up and what should go down. In the second table, the privacy row is
labelled a leak and the takes row a mistake count, both "fewer is better". No number changed.

### 2026-11-17: The results table leads with gbrain's gain and top-aligns every cell

The first results table is now an HTML table, because GitHub drops CSS from Markdown and only an HTML table can align
cells to the top: every cell starts at the top of its row. Each "With gbrain" cell opens with a large headline of how
far gbrain is ahead, level or behind, such as "+73.5 points", "+37 questions", "Within the margin, at about a seventh of
the cost" or "Behind, not separable", followed by the number, interval and footnote it had before. Headlines that
weren't printed before come from the row's own numbers or report: the count differences on LongMemEval (+37, +23 and
+29), the paired +30.4 points over the question alone on BEAM-10M from the scoreboard, the 8.7 points the file agent
leads by there, and the paired 95% interval of 0.6 to 14.4 for session pages from footnote 21. The gbrain commit and
report columns fold into one line of small type under each row's description, which leaves three columns. No number
changed, and the links checker now also checks the table's HTML links.

### 2026-11-17: Every compared result names a measured no-gbrain number

The twelve rows that waited for a baseline now show one, measured on the same tasks with the same reader and judge as
the gbrain number, and the table for baselines being measured is gone
([baselines](docs/benchmarks/2026-11-17-readme-baselines/README.md)). gbrain is ahead of plain Postgres hybrid search on
LongMemEval recall (451 against 414 of 470) and answers (468 against 445 with Sonnet 5.5, 474 against 445 with Opus
5.5), on attendance, on contradiction finding with Haiku 4.5, GPT-6 Luna and Sonnet 5.5, on memory pages' judged recall
and on attacker claims (2.8% against 10.2% of sessions). It is level with the whole history pasted into the prompt on
500 LongMemEval questions (471 against 468), with plain hybrid on a quoted message and on PrecisionMemBench, with BM25
on reworded relationship questions (0.616 against 0.537), with a plain prompt for GPT-6.1 Sol and Opus 5.5 judging
contradictions, and on timeline extraction by the preregistered page test. Footnotes 17 to 23 explain each level
result. The last takeaway now cites the 500-question whole-history comparison instead of the 150-question one, and a
new third takeaway gives the wins against plain Postgres search.

### 2026-11-17: Results split by whether they have a measured alternative

Most rows' "Without gbrain" cell said "not tested", which tells a reader nothing. The results table now holds only
rows with a measured no-gbrain number, and each names its own. Two rows gained one from their own reports: the newer
sealed worlds show the same files with `grep` at 318 of 600 (53.0%) against gbrain's 382 of 600 (63.7%), where the row
showed only the gap, and the sealed whole-conversation row shows the question alone at 40 of 200, from the set's
solvability check. Twelve rows whose alternative was never run moved to a second table that names the no-gbrain arm
being measured on the same tasks, reader and judge. Nineteen rows that check gbrain's own behaviour (updates,
`forget`, privacy, chat formats, large pages, sync, table repair, slug conflicts, forecasts, agent safety, takes,
scoped vector search, the graph walk engine and the held-out multi-relation planner) moved unchanged to a third table
with no comparison column. No gbrain number changed.

### 2026-11-16: Updates, `forget`, privacy and chat formats measured at gbrain v0.60.733.0

The rows for updates, `forget`, privacy and chat formats now name `6ce7195b4` (v0.60.733.0), where the [November 16
keyless re-pin](docs/benchmarks/2026-11-16-w0-keyless-repin.md) reran them; chat formats now say every registered format passes, since CI's gate at that build
checks every format and keeps no count. Footnote 10 says which rows were rerun in full and which come from CI. Footnote
11 says the large-page row keeps `7a6bdd3`, because the 128 MiB PGLite slice passed the runner's memory ceiling on the
rerun's host at both builds. A new footnote 16 gives the keyword-path drop on reworded one-hop questions beside the
paid row, which waits for December. The open-loops limit adds forwarded FYI emails opening loops.

### 2026-11-16: Two known limits name the commit they were checked at

The open-loops and contradiction-probe limits say "at `6ce7195b4` (v0.60.733.0)" instead of "at the pin", the commit
where gbrain's source was read for them, so a later re-pin doesn't attach them to a build nobody checked.

### 2026-11-16: The pin is named on one page

"What gbrain does" and the quick start's pinned-product row link to [the gbrain under
test](docs/gbrain-under-test.md#the-pin) for the version and commit instead of naming `6ce7195b4` (v0.60.733.0), and
the opening's note on what the page describes links there too, so moving the pin changes that page alone. No result
changed.

### 2026-11-16: Re-pin to gbrain `6ce7195b4`, gbrain's newest release

The pinned product moves from `d253ec0ff` (v0.60.623.0) to `6ce7195b4` (v0.60.733.0), gbrain's newest release, 110
releases later, and [CLAUDE.md](CLAUDE.md#choose-the-gbrain-build) now keeps the pin at the newest release. "What gbrain
does" adds three capabilities from that range: keyless search that finds pages holding most of a question's words
(v0.60.725.0), the conversation archive (v0.60.726.0) and brains for a company or for several people (v0.60.667.0 to
v0.60.725.0). The quick start's pin table names the new pin and the command that moves it. The memory trust row's
keyless check names the new pin: Cats 37 to 39 pass their keyless contracts at `6ce7195b4`. No paid result was rerun,
and every other row keeps the commit it was measured at.

### 2026-11-15: How gbrain compares adds the changing-facts battleground

"How gbrain compares" gains a paragraph and table for the
[changing-facts battleground results](docs/benchmarks/2026-11-15-changing-facts-battleground-results.md) (BG1), and its opening paragraph says
where gbrain stands there: level with the memory-bank and extract-first servers on current values, behind them on
questions about the past. The paragraph carries the gbrain, Particle and OpenAI lines.

Earlier entries are in CHANGELOG.md: those from 2026-11-01 to 2026-11-10 in
[README.md changelog, 2026-11-01 to 2026-11-10](CHANGELOG.md#readmemd-changelog-2026-11-01-to-2026-11-10), and
those from the first README on 2026-04-21 to 2026-10-31 in
[README.md changelog, 2026-04-21 to 2026-10-31](CHANGELOG.md#readmemd-changelog-2026-04-21-to-2026-10-31).
