# Ontology and SQL results: NVIDIA's Auto-Ontology lowers frontier agents' SQL accuracy, and gbrain matches a plain schema agent

- **We learned that an agent that sees the schema and can run SQL answers more business questions than the same model
  behind NVIDIA's Auto-Ontology. You should test a plain agent with SQL before you build an ontology layer.** On 686
  paired questions from NVIDIA's own evaluation datasets (BIRD Mini-Dev, FDABench-Lite and WWI), claude-opus-5-5 as the
  agent control (C2) answered 78.9% correctly and as Auto-Ontology (AO) 73.5%: 5.4 points lower (Holm-adjusted interval
  8.0 to 2.9 lower). The same holds on BIRD without its evidence field (3.8 lower) and for gpt-6.2-sol (4.8 lower),
  though Sol had less room to reason inside Auto-Ontology than Opus did (see the note under the descriptive rows).
  Against NVIDIA's own single-call control (C1), Auto-Ontology was 2.3 points lower (4.7 lower to 0.0), so NVIDIA's
  advantage over its control did not reproduce with matched models.
- **We learned that gbrain over its exported schema pages does as well as the plain agent, and better than
  Auto-Ontology, but on BIRD and in GB+ its tools were seldom used, so those gains don't come from what gbrain
  returned.** gbrain (GB) beat Auto-Ontology by 6.7 points (3.8 to 9.6), and gbrain's tools added to the agent control
  (GB+) beat the control by 2.3 points (0.6 to 4.1). But Opus called gbrain in 12 of 500 BIRD questions in GB and found
  the schema through SQL in the rest (it did call gbrain in 99 of 169 FDABench-Lite and 40 of 41 WWI questions), and in
  GB+ it called gbrain in 3 of 710 questions, all on WWI. You should read GB as "matches a schema agent" and GB+'s gain
  as an effect of the tool list or of run-to-run variation, which this design can't separate.
- **We learned that particle-1 is far behind Opus on business SQL at a small fraction of the cost.** On gbrain's arm,
  particle-1 answered 55.2% to Opus's 80.2% (24.9 points lower, 28.4 to 21.4 lower) at about a twelfth of Opus's cost
  per correct answer, so we don't recommend it for structured-data development loops.

Settled call: GBRA-108 adds no SQL features from Auto-Ontology, and Auto-Ontology's memory-graph ideas move down its
roadmap, because its conversation graph showed no measurable difference from gbrain on BEAM.

This is the results file of the [ontology-sql preregistration](2026-11-29-ontology-sql-preregistration.md), including
its amendments. Every SQL number is execution match on public datasets, one sample per question, scored offline by
NVIDIA's `exec_match.py` rules. gbrain is v0.60.787.0 (`3174db8e`) and Auto-Ontology is NVIDIA's code at `871bb924`.
The questions and cells were frozen in the [manifest](2026-11-29-ontology-sql/manifest.json) (sha256 `64350bfd...`)
before the first counted cell, and every planned question and arm has a row.

## SQL lane

Correct answers over every scored question (BIRD Mini-Dev 500, FDABench-Lite 169 and WWI's full 41, less 13 whose gold
query failed), with cost per correct answer relative to claude-opus-5-5 on the agent control:

| Model | Arm | Correct | Accuracy | Cost per correct answer, Opus C2 = 1 |
|---|---|---:|---:|---:|
| claude-opus-5-5 | C1, NVIDIA's single-call control | 524 of 697 | 75.2% | 0.50 |
| claude-opus-5-5 | C2, agent with schema and SQL | 551 of 697 | 79.1% | 1.00 |
| claude-opus-5-5 | AO, Auto-Ontology | 511 of 697 | 73.3% | 1.70 |
| claude-opus-5-5 | GB, gbrain over exported pages, SQL | 558 of 697 | 80.1% | 1.22 |
| claude-opus-5-5 | GB+, C2 plus gbrain's tools | 566 of 697 | 81.2% | 1.36 |
| particle-1 | C1 | 375 of 697 | 53.8% | 0.044 |
| particle-1 | C2 | 376 of 697 | 53.9% | 0.055 |
| particle-1 | AO (Opus-built ontology) | 395 of 697 | 56.7% | 0.25 |
| particle-1 | GB | 390 of 697 | 56.0% | 0.10 |
| gpt-6.2-sol | C1 | 367 of 697 | 52.7% | 0.22 |
| gpt-6.2-sol | C2 | 426 of 697 | 61.1% | 0.25 |
| gpt-6.2-sol | AO (Opus-built ontology) | 391 of 697 | 56.1% | 0.73 |
| gpt-6.2-sol | GB | 432 of 697 | 62.0% | 0.26 |

The paired contrasts below use the 686 planned questions, which leave out WWI's 11 questions whose gold query nearly
copies a saved analysis. Auto-Ontology's ontology build, made once per database with Opus, is spread evenly over the AO
rows of every reader. gbrain's cost includes its Voyage embedding and rerank requests.

### Preregistered contrasts (claude-opus-5-5, with evidence; Holm across four, final alpha 0.0477)

| Contrast | Treatment | Control | Difference | Holm-adjusted interval | Fixed / broke | Holm p | Verdict |
|---|---:|---:|---:|---|---:|---:|---|
| P1 AO − C1 | 73.5% | 75.8% | −2.3 | −4.7 to 0.0 | 25 / 41 | 0.064 | matches |
| P2 AO − C2 | 73.5% | 78.9% | −5.4 | −8.0 to −2.9 | 9 / 46 | <0.0001 | hurts |
| P3a GB+ − C2 | 81.2% | 78.9% | +2.3 | +0.6 to +4.1 | 22 / 6 | 0.0074 | helps, but not from gbrain's answers: GB+ called gbrain on 3 of 710 questions (below) |
| P3b GB − AO | 80.2% | 73.5% | +6.7 | +3.8 to +9.6 | 56 / 10 | <0.0001 | helps |

n = 686 paired questions. Intervals are 10,000-resample bootstraps stratified by dataset; p values are exact McNemar
with Holm's step-down. "Matches" means the whole interval lies inside ±5 points.

### How often gbrain was called

GB has no schema in its prompt and reaches the database's documentation only through gbrain or by probing with SQL.
GB+ has C2's full prompt and gbrain's tools beside `run_sql`. Units with at least one gbrain call, and gbrain calls:

| Model | Evidence | Dataset | GB units with a call | GB calls | GB+ units with a call | GB+ calls |
|---|---|---|---:|---:|---:|---:|
| claude-opus-5-5 | with | WWI (41) | 40 | 62 | 3 | 5 |
| claude-opus-5-5 | with | BIRD Mini-Dev (500) | 12 | 13 | 0 | 0 |
| claude-opus-5-5 | with | FDABench-Lite (169) | 99 | 120 | 0 | 0 |
| claude-opus-5-5 | without | BIRD Mini-Dev (500) | 106 | 118 | 0 | 0 |
| gpt-6.2-sol | with | all three (710) | 710 | 1,036 | not run | |
| particle-1 | with | all three (710) | 710 | 2,330 | not run | |

Opus used gbrain's `search` for all but two calls; Sol and particle-1 also used `get_page`, `query` and the link tools.
On BIRD, Opus GB made no gbrain call in 488 of 500 questions and read the schema through `run_sql` instead, so GB's lead
over Auto-Ontology on BIRD is not a gain from gbrain's reads. GB+ made no gbrain call on BIRD or FDABench, so its
receipts there fail the pilot's "gbrain called" check; under the ruling recorded during the run, those cells are
results, not harness failures, and they are reported with their call counts. GB+ also never passed its own pilot gate:
the preregistration's amendment counts an arm's wiring as shown once a pilot dataset's trace has gbrain calls returning
pages, and GB+'s pilot datasets made no gbrain call. GB+ differs from C2 only by gbrain's tool definitions in its tool
list, so its 2.3-point lead comes from that difference or from sampling variation between two runs of the same prompt.

### Descriptive rows (unadjusted 95% intervals)

| Model | Evidence | Contrast | Difference | Interval | Verdict |
|---|---|---|---:|---|---|
| claude-opus-5-5 | with | GB − C2 | +1.3 | −0.7 to +3.4 | matches |
| claude-opus-5-5 | without (BIRD) | AO − C2 | −3.8 | −6.0 to −1.6 | hurts |
| claude-opus-5-5 | without (BIRD) | GB+ − C2 | +1.8 | −0.2 to +3.8 | matches |
| claude-opus-5-5 | without (BIRD) | GB − AO | +5.6 | +3.4 to +8.0 | helps |
| particle-1 | with | AO − C1 | +2.3 | −0.4 to +5.1 | no measurable difference |
| particle-1 | with | AO − C2 | +3.1 | +0.4 to +5.7 | helps |
| particle-1 | with | GB − AO | −1.3 | −3.6 to +1.0 | matches |
| particle-1 | with | GB − Opus GB | −24.9 | −28.4 to −21.4 | hurts |
| gpt-6.2-sol | with | AO − C1 | +3.1 | +0.7 to +5.4 | helps |
| gpt-6.2-sol | with | AO − C2 | −4.8 | −7.0 to −2.8 | hurts |
| gpt-6.2-sol | with | GB − AO | +5.5 | +3.2 to +7.9 | helps |

BIRD without evidence has n = 498, and every other row n = 686. particle-1 is the one reader that Auto-Ontology helped
over the agent control, by 3.1 points, still 22 points below Opus's agent control. Auto-Ontology as NVIDIA ships it
(Sonnet 5.5 for its helper calls; WWI and BIRD only, outside every contrast) answered 423 of 537 (78.8%).

gpt-6.2-sol had less room to reason inside Auto-Ontology than the other readers. Auto-Ontology's policy call asks for at
most 1,024 output tokens; the harness raised that to 4,096 for Opus and 16,000 for particle-1 so their thinking fits,
but sent 1,024 to Sol unchanged, and Sol's reasoning counts inside that limit. 21 of Sol's FDABench-Lite policy calls
stopped at exactly 1,024 tokens (none on BIRD or WWI), against none for Opus or particle-1. That touches at most 21 of
the 686 questions, so it could move Sol's AO rows by at most 3.1 points. Sol's AO rows aren't comparable with the other
readers' and likely understate it. Sol's C1 rows have the opposite caveat: 22 of its 169 FDABench-Lite C1 replies (and 2
on WWI) gave no SQL that NVIDIA's extractor could parse, which Opus and particle-1 never hit, so Sol's AO − C1 lead may
partly reflect the extractor.

On WWI's full 41 questions, including the 11 whose gold query nearly copies a saved analysis, Opus answered 13 (C1), 18
(C2), 14 (AO), 17 (GB) and 18 (GB+) of 39 scored.

Every arm passed the health gate (at most 5% no output). The largest no-output rate was gpt-6.2-sol on C1, 25 of 710
(3.5%), 22 of them on FDABench-Lite (13% of that dataset). There were no provider refusals, transport errors or harness
errors in any counted SQL row.

## BEAM lane (long-conversation memory, 100K tier)

The protocol judge's score over 400 questions in 20 conversations, with a bootstrap that resamples whole conversations:

| Reader | gbrain | AO-graph | AO-vector | AO-graph − gbrain (95% interval) | AO-vector − gbrain (95% interval) |
|---|---:|---:|---:|---|---|
| claude-opus-5-5 | 67.3% | 63.9% | 66.6% | −3.4 (−7.6 to +0.9), no measurable difference | −0.7 (−4.2 to +3.0), matches |
| gpt-6.2-sol | 72.5% | 70.5% | 70.5% | −2.0 (−5.0 to +1.0), no measurable difference | −2.0 (−4.9 to +1.2), matches |
| particle-1 | 65.7% | 67.6% | 65.9% | +2.0 (−1.0 to +5.0), matches | +0.3 (−2.1 to +2.6), matches |

Auto-Ontology's graph did not beat gbrain for any reader. By ability (40 questions each, descriptive), the graph led
gbrain on knowledge updates for every reader (+8.1 points on Opus, +14.4 on Sol, +17.5 on particle-1) and trailed it on
contradiction resolution for Opus (−12.5), on multi-session reasoning for Sol (−14.2, with summarization next at −13.2)
and on summarization for particle-1 (−10.4). Those single abilities are leads for GBRA-108's statement-revision work,
not results.

Five particle-1 replies came back without a usable structured answer (HTTP 200, finish reason stop) and are scored
wrong over all 400, as ruled before the scores were read: `8_knowledge_update_0`, `11_knowledge_update_1`,
`13_multi_session_reasoning_1` and `14_event_ordering_1` on gbrain, and `13_summarization_0` on AO-vector.

### Judge check (model-labelled)

Each BEAM judge was checked by a model panel, not people. The panel labelled 130 rubric items drawn from that judge's own grades (seed 20261201, at least 15 per score class), seeing
the question, the criterion and the answer but no grade, system, cell or model name. Each family carries one vote
(Gemini 4 Neon and Carbon half each), and an item's label needs more than half the seated weight.

| Judge | Grades | Panel (three families each) | Decided | Can't tell | Kappa (95% interval) | Panel without Grok (two families, sensitivity) |
|---|---|---|---:|---:|---|---|
| gemini-3.5-flash (protocol judge) | every row | Neon, Carbon, GPT-6.2 Astra, Claude Opus 5.5 | 129 of 130 | 1 (0.8%) | 0.751 (0.647 to 0.854) | not needed |
| gpt-6.2-sol (co-judge) | claude-opus-5-5 rows | Neon, Carbon, Claude Opus 5.5, Grok 4.7 | 124 of 130 | 6 (4.6%) | 0.811 (0.718 to 0.904) | 0.822 on 117 decided |
| claude-opus-5-5 (co-judge) | gpt-6.2-sol and particle-1 rows | Neon, Carbon, GPT-6.2 Astra, Grok 4.7 | 126 of 130 | 4 (3.1%) | 0.794 (0.696 to 0.892) | 0.881 on 120 decided |

All three pass (kappa of at least 0.6, at least 100 decided, can't-tell at most 15%, no voter failing more than 1% of
its votes), so the BEAM numbers above count. The protocol judge is a Gemini model checked by a panel that includes two
Gemini models; without them, GPT-6.2 Astra and Claude Opus 5.5 agreed with each other on 117 of 130 items (90%).
Dropping a judge's own family left the two co-judges' panels with two families, so Grok 4.7 was seated as the third. It
ran as eight blind Capy subagents, each labelling one file of 31 to 33 prompts with no other files, and all 260 of its
replies kept the reply format. Claude Opus 5.5 wrote a sentence before its JSON object on 5 of its 258 votes (3 on the
protocol judge's items, 2 on Sol's); as the dated amendment records, each was asked once more with the same blind prompt
plus "Output ONLY the single JSON object with no leading text.", and all 5 came back valid, each with the label the
object at the end of its first reply had given. Three Gemini 4 Carbon requests timed out, one on each judge's items, and
each counts as a failed vote (1 of 130 per judge, within the 1% gate).

## How the run went

- **Interim look.** Taken as preregistered at 341 questions, on Opus with evidence. P2 and P3b crossed the efficacy
  bound of |z| 2.80 (3.27 and 3.89) but P1 and P3a did not (1.26 and 2.67), and the preregistered stop needs all four;
  futility needed conditional power under 10% on every contrast (P1's was 31.7%). So the run continued. After the look
  the final alpha is 0.0477.
- **Reruns.** All six C1 and AO interim cells on Opus ran a second time: the first attempt stopped before its ontology
  build because the BEAM lane's database held the port Auto-Ontology's catalog needs, and no model request was sent.
  Auto-Ontology runs then took a lock and ran one at a time. The reruns are in the interim look and the analysis.
- **particle-1 on Auto-Ontology** read the Opus-built ontologies from a byte copy of the catalog volume on a second
  machine (every catalog table's row hash matched); only the first line of the three ontology markers changed, to the
  copy's creation time.
- **The judge check ran after the counted cells**, not before as the preregistration first said, from the saved judge
  receipts; no grade changed. Grok 4.7 joined the panel and each format-broken panel vote got one re-ask, both under the
  2026-12-01 amendment.
- **Left out:** BEAVER, decided before any paid request (the preregistration's first amendment).

## What changes

- P2 hurts: GBRA-108 adds no SQL features from Auto-Ontology.
- P1 does not help: NVIDIA's advantage over its own control did not reproduce with matched models and our proxy (every
  deviation is listed in the preregistration: Voyage in place of NVIDIA's Nemotron embedder and reranker, BIRD-specific
  prompts off, every model role set to the model under test).
- P3b shows gbrain ahead of Auto-Ontology: no SQL roadmap items for gbrain. GB matches a schema agent (80.1% to C2's
  79.1%), and most of its lead over Auto-Ontology is Auto-Ontology's own loss.
- P3a helps by the preregistered wording, but GB+ almost never called gbrain, so we don't read it as gbrain adding
  value on top of a schema agent; the preregistered verdict stands with that caveat beside it.
- BEAM: Auto-Ontology's graph shows no measurable difference from gbrain, so its memory-graph ideas move down GBRA-108's
  roadmap.
- particle-1 on GB costs about a twelfth of Opus per correct answer but is 24.9 points behind, outside the ±5-point
  bar, so we don't recommend it for structured-data development loops.

## Reproduce

The scored rows and the proxy's spend records of every counted SQL cell are in
[2026-11-29-ontology-sql/runs](2026-11-29-ontology-sql/runs), and every SQL number above comes from the command below,
except two descriptive rows that compare across arms or models outside stats.ts's families: Opus GB − C2 and
particle-1 GB − Opus GB. Each is a paired bootstrap over the same 686 questions from the same scored rows, 10,000
resamples stratified by dataset (seed 20261201), with the 2.5th and 97.5th percentiles as its interval.

```
bun eval/runner/ontology-sql/stats.ts --scored docs/benchmarks/2026-11-29-ontology-sql/runs \
  --manifest docs/benchmarks/2026-11-29-ontology-sql/manifest.json --after-interim
```

The BEAM per-question scores behind each contrast are in [2026-11-29-ontology-sql/beam](2026-11-29-ontology-sql/beam)
(add `--beam <file>` to the command above), the gbrain call counts in
[gbrain-calls.tsv](2026-11-29-ontology-sql/gbrain-calls.tsv), and the judge check's report in
[beam-judge-check.json](2026-11-29-ontology-sql/beam-judge-check.json), from
`eval/runner/ontology-sql/beam-judge-check.ts`. The BEAM conversations, answers and panel prompts stay out of the
repository because the BEAM lane is sealed.

## Disclosures

gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which
makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of
Y Combinator. Garry Tan runs Y Combinator.
