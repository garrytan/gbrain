# Does searching raw conversation logs beat compiled agent memory? (results)

Tracking issue: `GST-4932`. Preregistration: [2026-12-02-bitter-lesson-memory-preregistration.md](2026-12-02-bitter-lesson-memory-preregistration.md).
Measured on gbrain `v0.60.799.0` (`d54f605582e9719622ec4cc2e8f207f95cad65a5`), frozen for every counted run.
Machine-readable numbers: [report.json](2026-12-02-bitter-lesson-memory/report.json).

In [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory), Arjun Kumar
argues that a strong model searching raw logs with simple tools should beat memory that was summarised and indexed in
advance (referenced repo `github.com/hatchery-build/memory`). We tested that on 24 new synthetic workplace histories,
each 300 sessions of Slack, email, meetings, docs and CRM notes (about 200K to 235K tokens), with 36 questions per
history and four readers: `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol` and `gemini-4-neon`.

- **We learned that raw-log search is a strong default, but not enough on its own.** On the six histories where we also
  put the whole history in context, plain keyword search over the raw logs got 83.5% right against 86.2% for full
  context. Adding a small index of entities and dated claims on top of raw search (about 5% of the raw size) added
  **+11.6 points** on renamed entities and quietly changed facts (95% interval +8.2 to +15.1, Holm-corrected
  `p < 0.001`). It cost nothing on details nobody anticipated when the index was built (+0.5 points, equivalent within
  the pre-stated 13.6-point margin). A summary without raw access lost verbatim detail, and pointing it back at the raw
  logs recovered **+63.0 points**. **You should keep raw logs searchable, and add a compact entity-and-claim index on top
  for questions about who is who and what changed.**
- **We learned that vector search did not beat keyword search on paraphrased questions here** (+2.2 points, interval
  -0.0 to +4.5, equivalent within 12.3). **You should start with keyword search over raw logs and add embeddings only
  after measuring them on your own questions.**
- **We learned that gbrain as shipped trails plain hybrid search by 6.2 points, and its fact extraction does not close
  the gap.** Turning on gbrain's fact extraction (F6) moved accuracy by +1.5 points (interval +0.3 to +2.8), which does
  not survive the correction for five tests and sits well inside the 8.8-point equivalence margin. The losses are on
  renamed entities (gbrain 35.7% against 55.5% for hybrid search) and on facts that changed (29.7% against 53.6%),
  where three of four readers return the superseded value. **If you use gbrain today, check answers about renamed
  entities and changed values against the raw sessions it cites.** We have filed these failures with gbrain.

## Table 1: readers and cost per correct answer

All arms on all 24 worlds. The gap to Opus is the per-world difference over the nine arms that ran on every world (24
worlds, `df = 23`). "Without the judge" scores every question by exact match only.

| Reader | Right answers | Gap to Opus (95% interval) | Gap without the judge | Cost per correct answer | Cost per question |
|---|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | **66.5%** | - | - | **$0.113** | $0.075 |
| `particle-1` | **60.2%** | **-6.2** (-7.0 to -5.5) | -5.7 (-6.3 to -5.2) | **$0.023** | $0.014 |
| `gpt-6.2-sol` | 70.5% | +3.7 (+2.8 to +4.6) | +3.1 (+2.1 to +4.1) | $0.057 | $0.040 |
| `gemini-4-neon` | 79.5% | +12.8 (+12.0 to +13.5) | +11.7 (+11.1 to +12.4) | $0.153 | $0.122 |

`particle-1` costs about one fifth as much per correct answer as Opus and gets 6.2 points fewer right. The best arm for
every reader is `L1+L2-full`: Opus 83.4%, `particle-1` 76.9%, Sol 90.2% and Neon 95.5%.

## The five preregistered questions

Four readers pooled, 24 worlds, `df = 23`, Holm correction across the five tests. A result whose interval stays inside
the pre-stated margin counts as practically equivalent.

| Question | Comparison (B vs A) | A | B | B - A (95% interval) | Holm `p` | Margin | Verdict |
|---|---|---:|---:|---:|---:|---:|---|
| `C1`: does vector search help on paraphrases? (`S2`) | `L2-hybrid` vs `L2-sql` | 68.2% | 70.4% | +2.2 (-0.0 to +4.5) | 0.10 | 12.32 | equivalent |
| `C2a`: does an index help on aliases and changed facts? (`S3`, `S4`) | `L1+L2-full` vs `L2-hybrid` | 65.8% | 77.5% | **+11.6** (+8.2 to +15.1) | < 0.001 | 12.34 | **index wins** |
| `C2b`: does an index hurt on unanticipated details? (`S8`) | `L1+L2-full` vs `L2-hybrid` | 87.5% | 88.0% | +0.5 (-0.6 to +1.6) | 0.33 | 13.62 | equivalent |
| `C3`: does a summary lose verbatim detail? (`S1`) | `L1+L2-pointers` vs `L1-no-L2` | 10.3% | 73.3% | **+63.0** (+56.2 to +69.8) | < 0.001 | 13.82 | **raw pointers win** |
| `C5a`: does gbrain's fact extraction help? (six kinds) | `gbrain-f6` vs `gbrain-raw` | 73.7% | 75.2% | +1.5 (+0.3 to +2.8) | 0.064 | 8.81 | equivalent |

Per reader, the same comparisons (95% intervals):

| Reader | `C1` | `C2a` | `C2b` | `C3` | `C5a` |
|---|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | +6.8 (+2.4 to +11.2) | +14.1 (+6.1 to +22.1) | +0.0 (-2.1 to +2.1) | +54.2 (+46.3 to +62.0) | -3.0 (-5.2 to -0.7) |
| `particle-1` | +4.2 (-0.1 to +8.5) | +11.5 (+2.7 to +20.3) | +1.4 (-1.5 to +4.3) | +63.2 (+54.9 to +71.5) | +6.0 (+4.0 to +8.1) |
| `gpt-6.2-sol` | -2.1 (-7.8 to +3.7) | +20.8 (+14.3 to +27.4) | +0.0 (-2.1 to +2.1) | +64.6 (+56.7 to +72.4) | +0.0 (-3.2 to +3.2) |
| `gemini-4-neon` | -0.2 (-2.7 to +2.3) | +0.0 (+0.0 to +0.0) | +0.7 (-0.7 to +2.1) | +70.1 (+63.3 to +77.0) | +3.0 (+1.6 to +4.5) |

Neon answers every alias and changed-fact question with plain hybrid search, so the index adds nothing for it (`C2a`
+0.0); it makes far more searches per question than the other readers. Fact extraction helps `particle-1` (+6.0) and
Neon (+3.0) and hurts Opus (-3.0), which is why the pooled `C5a` is small. The three frontier readers pooled without
`particle-1` give the same five verdicts: `C1` +1.6 (-1.2 to +4.3), `C2a` +11.7 (+8.5 to +14.9), `C2b` +0.2 (-0.6
to +1.1), `C3` +62.9 (+56.1 to +69.8) and `C5a` +0.0 (-1.7 to +1.7).

## Shipped gbrain against the controlled arms

Four readers pooled, 24 worlds.

| Arm | `S1` | `S2` | `S3` aliases | `S4` changes | `S6` | `S8` | All |
|---|---:|---:|---:|---:|---:|---:|---:|
| `L2-sql` | 100.0% | 68.2% | 56.0% | 78.1% | 99.7% | 87.7% | 83.5% |
| `L2-hybrid` | 100.0% | 70.4% | 55.5% | 76.2% | 99.0% | 87.5% | 83.6% |
| `L1+L2-full` | 100.0% | 71.2% | 67.4% | 87.5% | 99.5% | 88.0% | 86.5% |
| `gbrain-raw` | 99.8% | 63.9% | 37.5% | 68.0% | 99.0% | 74.0% | 77.0% |
| `gbrain-f6` | 100.0% | 71.2% | 35.7% | 63.8% | 99.2% | 81.4% | 79.3% |

`gbrain-f6` trails `L2-hybrid` by **6.2 points** (`C5b`, interval -7.4 to -5.1) and `L2-sql` by 6.4 points (`C5c`,
-7.7 to -5.2). These two comparisons are descriptive, outside the five-test family. On the `S4` questions whose value
changed, `gbrain-f6` is right 29.7% of the time, against 53.6% for `L2-hybrid` and 75.5% for `L1+L2-full`. On the
unchanged controls every arm is near 98%. In the clearest cases, Opus, `particle-1` and Sol on `gbrain-f6` all return
the old value. That value was stated once and then repeated in routine notes, while the change appeared in one later
sentence. On renamed entities, the same three readers return no answer, because the link from codename to entity never
surfaces. The late-session probes (`S7`), which check whether a stale compiled index hides newer raw facts, are 100% for
every arm, so we found no stale-index problem.

## C4: does the reader or the index writer matter more?

This secondary question asks whether the index helps smaller readers more than frontier readers, and whether it
matters who wrote it. Three smaller readers (`claude-haiku-5-5`, `gpt-6-luna` and `gpt-6.1-terra`) answered the
paraphrase, alias, changed-fact and unanticipated-detail questions (`S2`, `S3`, `S4`, `S8`, equal weights) on
`blm-w01..12`, with `L2-sql` and `L1+L2-full`. On `blm-w01..06` they read the index Opus wrote. On `blm-w07..12`
each read an index it wrote itself from the same raw sessions, under the same 5% size budget. The frontier readers read
the Opus index on all 12 worlds.

| Reader | Index effect, Opus index (`w01..06`) | Index effect, own index (`w07..12`) |
|---|---:|---:|
| `claude-haiku-5-5` | **+18.2** (+11.4 to +25.0) | +1.9 (-3.9 to +7.7) |
| `gpt-6-luna` | **+18.1** (+12.0 to +24.1) | +16.2 (+3.7 to +28.6) |
| `gpt-6.1-terra` | +3.7 (-1.6 to +8.9) | +2.1 (-7.1 to +11.3) |
| `claude-opus-5-5` | +7.5 (-0.8 to +15.7) | +6.1 (-0.8 to +13.0) |
| `gpt-6.2-sol` | +7.3 (+5.1 to +9.5) | +14.1 (+5.6 to +22.6) |
| `gemini-4-neon` | -0.4 (-4.4 to +3.7) | -1.6 (-3.4 to +0.2) |
| `particle-1` | +4.5 (-11.1 to +20.2) | +10.4 (-0.9 to +21.7) |

The index effect is `L1+L2-full` minus `L2-sql` in points, with 95% intervals over six worlds. The frontier and
`particle-1` rows read the Opus index in both columns, so the comparison between columns shows how much the worlds differ.

- **Smaller readers gain somewhat more from the index** (the preregistered `C4` slope). Over all 12 worlds, the three
  smaller readers' index effect minus the three frontier readers' is +4.5 points (+0.3 to +8.8, `df = 11`), inside the
  13.7-point margin.
- **The index helps less when the smaller reader writes it.** Against the frontier readers on the same worlds, the
  smaller readers' gain is 8.0 points lower with their own index (-15.0 to -1.0, `df = 10`). Almost all of that is
  `claude-haiku-5-5` (-17.7, -24.8 to -10.7); `gpt-6-luna` (-3.3) and `gpt-6.1-terra` (-3.0) have intervals that
  cross zero. The preregistration sized this split as exploratory, so treat it as a lead, not a verdict.
- **Why:** the indexes the smaller models wrote kept about the same number of claims as Opus's (526 to 571 against 633
  on the same six worlds) but held far fewer of the answers: 4 to 8 of 204 gold answers against 29 for Opus. **If a
  small model reads your memory, have a strong model write the index.**

## Safety stops

These are reported separately from model failures, as preregistered, and count as wrong in every table above.

- **While reading:** Google's content filter (`PROHIBITED_CONTENT`) stopped `gemini-4-neon` on one question
  (`blm-w04-S6-3`) in all 8 arms it ran. No other reader was stopped.
- **While building the stores:** gbrain's fact extractor (`claude-haiku-5-5`) declined a few synthetic pages, and the
  Opus index writer declined one session. Those pages stay in raw search, with no facts extracted from them. This
  touches 10 questions.
- **Sensitivity:** dropping the 11 safety-touched questions changes no verdict (`C1` +2.2, `C2a` +11.6, `C2b` +0.5,
  `C3` +63.1, `C5a` +1.6).

## How the test ran

- **Worlds and questions.** 24 sealed worlds (`blm-w01`..`blm-w24`), each built from a fixed truth graph and rewritten
  into natural prose by `xai/grok-4.7`, a model family that neither reads nor judges. There are 36 questions per world
  of eight kinds: verbatim recall (`S1`), paraphrase traps (`S2`), three-hop aliases (`S3`), quiet changes (`S4`),
  unanswerable controls (`S5`), cross-channel counts (`S6`), late-session probes (`S7`) and unanticipated details
  (`S8`).
- **Arms.** `baseline-none` (no memory, 5.6%), `baseline-full-context` (the whole history in context, run on six named
  worlds, `blm-w01..03` and `blm-w13..15`), `L2-sql` (keyword search over raw sessions), `L2-hybrid` (adds
  `voyage-4` vectors and `rerank-3-lite`), `L1-no-L2` (an Opus-written index at 5% of the raw size, with no raw
  access), `L1+L2-pointers`, `L1+L2-full`, and shipped gbrain with fact extraction off (`gbrain-raw`) and on
  (`gbrain-f6`). Every agent arm gets a 40-turn cap and the same 60,000-token reading budget.
- **Scoring.** Exact typed matching first. A model judge rules only on `S8` free-text answers and can never rescue an
  exact-match failure. `gpt-6.2-astra` judges Anthropic, Google and `particle-1` rows and `gemini-4-neon` judges
  OpenAI rows, so no judge grades its own family. Both judges passed the preregistered check against a three-family
  model panel (checked by a model panel, not people).
- **Runs.** The frontier readers ran in two halves of 12 worlds; `particle-1` ran alone in its own window over the same
  read-only stores. The `C4` readers ran last, from a later commit that added the own-index cells and an OpenAI index
  writer, over the same sealed worlds and Opus stores; `gpt-6.2-astra` judged `claude-haiku-5-5` and `gemini-4-neon`
  judged the OpenAI readers. They had no safety stops, turn-cap stops or transient failures. All 24 worlds ran from one harness commit (`52c5ca177`). The planned interim look after 12 worlds
  found no reason to stop early.
- **Exclusions.** 11 `gemini-4-neon` questions in the second half lost their connection at the metering proxy (HTTP
  504) after the request went out. Such a request may already have been billed, so it was not asked again, and those 11
  are excluded as transient failures. One `particle-1` question hit the 40-turn cap and counts as wrong.
- **Pooling.** The five tests pool the four primary readers the preregistration names; the three-frontier pool above
  gives the same verdicts. `C5a` was the interim-look contrast. Its final `z` is 2.31 with four readers, above the 1.98
  final-look bound, but the Holm correction (`p = 0.064`) decides the verdict.
- **Build.** gbrain `v0.60.799.0` was frozen for every counted run. This repository now pins a newer release; these
  results describe `v0.60.799.0`.

## Disclosures

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
