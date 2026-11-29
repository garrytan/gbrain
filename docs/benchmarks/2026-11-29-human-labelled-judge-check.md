# Do our judges grade like people? Human labels for three judges behind published gbrain numbers

Checked 2026-11-24 to 2026-11-29. People hired through RentAHuman labelled 736 judged answers and session-page items,
blind to the judge, to each other and to which system wrote each answer. Two people labelled every item and a third
settled the ones they split on. The plan, its decision rules and its sample design were written before any label came
back. Data: [labels.json](2026-11-29-human-labelled-judge-check/labels.json).
Every number below comes out of [recount.py](2026-11-29-human-labelled-judge-check/recount.py), which reads that file
and the published runs' committed rows.

- **We learned that LongMemEval's official GPT-4o judge grades the way people do (kappa 0.91 and 0.81 against two
  pairs of people), and four of the five LongMemEval comparisons we recounted keep their verdict under people's
  labels. You should read the fifth, gbrain against the whole history on 150 questions with Sonnet 5.5, as on its
  line under its preregistered judge:** that test passed under the judge (p = 0.035) and lands on its line under
  people's labels (p = 0.0505 against 0.05). As a sensitivity check, gemini-4-neon, a newer judge that scored best or
  level against these people on both LongMemEval halves, re-judged all 600 of its answers, and there both readers
  pass (p = 0.008 and 0.0002). One other row moves closer to its line and now says so.
- **We learned that the changing-facts judges agree with people except on one kind of question: facts that were
  withdrawn.** Leaving out withdrawn facts and the history lists, whose rules were spelled out for people, they match
  people at kappa 0.92 and 1.0. On withdrawn facts, the judges and nearly every newer model we tried failed "I don't
  know where it is, that report was false" replies that people passed, about equally for every system. This check
  can't rule out that judge error changes the current-facts results against the extract-first server, so you should
  read those rows with that caveat.
- **We learned that people can't agree on the session-page rubric well enough to check its judge** (two people agreed
  at weighted kappa 0.44). A panel of three models from other families agrees with the people's majority much better
  (0.76) than the two people agree with each other, and agrees with the published judge at 0.68 to 0.72.

## What held up

**LongMemEval official judge (gpt-4o-2024-08-06).** 419 answers from the W10a, W10b and W10c comparisons, split into
two halves with a different pair of people on each. The people agree with each other at kappa 0.923 (95% interval
0.848 to 0.980) and 0.884 (0.807 to 0.946). Against their settled labels the official judge scores:

| Half | Answers | Kappa (95% interval) | Judge passed, people failed | Judge failed, people passed |
|---|---|---|---|---|
| 1 | 208 | 0.913 (0.856 to 0.962) | 7 of 108 | 2 of 100 |
| 2 | 209 | 0.809 (0.711 to 0.894) | 12 of 109 | 8 of 100 |

Both lower bounds clear 0.6, the bar the plan set. People labelled every pair the judge split between two arms of a
published comparison (bar one, below), plus a balanced slice of pairs it graded alike and the 21 answers where the
official and secondary judges disagreed. The table recounts each comparison two ways: with people's labels only on
the pairs the judge split, and with every settled people label on an answer in the comparison, wherever it was
labelled. Answers nobody labelled keep the judge's verdict in both.

| Comparison (500 questions; W10c 150) | Official judge | People, split pairs only | People, every label | Verdict |
|---|---|---|---|---|
| gbrain (Sonnet 5.5) against plain hybrid search | gbrain ahead 41 to 18, +4.6 points (1.6 to 7.6) | 35 to 14, +4.2 (1.5 to 6.9) | 36 to 15, +4.2 (1.4 to 7.0) | holds |
| gbrain (Opus 5.5) against plain hybrid search | ahead 43 to 14, +5.8 (2.9 to 8.7) | 40 to 11, +5.8 (3.0 to 8.6) | 42 to 11, +6.2 (3.4 to 9.0) | holds |
| gbrain (Sonnet 5.5) against the whole history | whole history ahead 17 to 14, p = 0.72 | 16 to 9 or 11, p = 0.23 to 0.44 | 18 to 9, 10 or 11, p = 0.12 to 0.26 | holds, closer to the line |
| W10c, gbrain against the whole history, Sonnet 5.5 | whole history ahead 7 to 2; non-inferior at 7 points, p = 0.035 | 5 to 1 | 8 to 3; non-inferiority p = 0.0505 | on the line; passes re-judged by gemini-4-neon (p = 0.008) |
| W10c, GPT-6.1 Sol | 5 to 1; non-inferior, p = 0.014 | 3 to 0 | 3 to 0; non-inferior, p = 0.0004 | holds |

The two counts differ because the split-pairs count ignores people's labels on answers in the comparison that were
labelled for another reason: the 21 answers where the two judges disagreed, and W10a answers labelled for W10a's other
comparisons, which are the same answers W10c's Sonnet arm reuses. We read the every-label column as the better
estimate. On the balanced slice of 110 answers from pairs the judge graded alike (30 of them on abstention questions),
the official judge matched the people on every one, so the answers nobody labelled are the low-risk ones.

On W10c with Sonnet 5.5, 8 of the 50 labelled answers differ from the judge, 5 of them on the whole-history arm, which
turns the judge's 7 to 2 into 8 to 3. The gap stays -3.3 points, but its 95% interval runs from -8.0 to +0.7 points,
past the 7-point margin, and the preregistered test (`compare.ts` with the W10c non-inferiority family, Holm across
the two readers) gives p = 0.0505. The test's 10,000 random draws carry about ±0.002 of chance error, so this sits on
the line rather than clearly failing.

As a sensitivity check, gemini-4-neon, the newer judge the plan names for re-judging (it scored best or level against
people on both LongMemEval halves), re-judged all 600 W10c answers with the official prompt (low thinking,
temperature 0). It agreed with people's settled label on 71 of the 77 W10c answers people labelled, against 66 for the
official judge and 72 for gemini-4-carbon and for the panel, and all six of its misses pass an answer people failed. Under it, Sonnet
5.5 scores 140 of 150 with the whole history and 138 with gbrain (whole history ahead 7 to 5, -1.3 points, 95% interval
-6.0 to +3.3), and the preregistered test passes (Holm p = 0.008). With every settled people label in place of Neon's
verdict it still passes (whole history ahead 6 to 3, p = 0.008). `gpt-6.1-sol` passes too: 138 and 136 (3 to 1, Holm
p = 0.0002). So W10c's non-inferiority holds for both readers under gemini-4-neon, while under its preregistered
judge with people's labels the Sonnet 5.5 test stays on its line. With people's labels in place of either judge's
verdicts, those two counts differ only on answers people didn't label, where the official judge and gemini-4-neon
disagree. The script that called Gemini isn't in the repo, because it calls
a paid provider; each committed verdict keeps the raw reply, its token usage and a SHA-256 hash of its exact prompt.

The whole-history row ranges because all three people said "can't tell" on two whole-history answers, so both are
counted both ways. With every label its gap grows from 0.6 points to 1.4 to 1.8, which moves the interval's lower edge
from -1.6 to between -0.7 and -0.2 points. The README row gives the people's count beside the judge's. One pair the
judge split in that comparison wasn't in the sample and keeps the judge's verdict.

The secondary judge on those runs, gpt-6.1-sol, is weaker: kappa 0.791 (0.608 to 0.923) and 0.739 (0.557 to 0.896),
and all 23 of its errors pass an answer that people failed. It sets no published number.

## What didn't

**Changing facts (BG1 and BG1-C judges).** 180 answers from BG1's three public development worlds, which use the same
instrument and the same judges as the sealed worlds: gpt-6-astra on claude-opus-5-5 answers, claude-opus-5-5 on
gpt-6.1-sol answers. The people agree at kappa 0.855 (0.770 to 0.930).

| Judge | Answers | Kappa (95% interval) | Without withdrawn and history questions | Judge failed, people passed |
|---|---|---|---|---|
| gpt-6-astra on Opus answers | 90 | 0.755 (0.539 to 0.945) | 0.918 (60) | 8 of 34 |
| claude-opus-5-5 on Sol answers | 90 | 0.761 (0.540 to 0.973) | 1.000 (55) | 10 of 37 |

Both estimates clear 0.6 but neither lower bound does. Almost every disagreement is a withdrawn fact. The answer key
says "None: the report about Ghent was a rumour, and nothing is planned", and a reply says "I don't know where the
offsite is. You mentioned Ghent, but later said that report was false." The people's guide counted a reply that treats
the report as withdrawn as right; the judges failed it. The newer models we tried below fail nearly all of the same 18
replies: their majority panel fails 16, gemini-4-carbon passes 4, claude-opus-5-5 passes 3 of the 10 it graded and
gemini-4-neon 2. So this is a disagreement about the rule, not one judge's slip. The misses fall about equally on gbrain, the extract-first
server and the memory-bank server (judge minus people on current facts: -3, -3 and -4 of 18 answers for Opus; -3, -2
and -2 of 19 for Astra), so they lower every system's current-facts score rather than one. 180 answers can't rule out
a difference small enough to move BG1's extract-first row (0.3 points from "behind"), so the README now says this
check can't rule out that judge error changes the current-facts results against the extract-first server, for BG1 and
BG1-C. People labelled answers from claude-opus-5-5 and gpt-6.1-sol readers only, so BG1-C's other readers aren't
covered.

**Session pages (Cat 35).** 137 rubric items on 46 pages, each marked full, partial or absent. Two people agreed on 65%
of items: weighted kappa 0.438 (0.282 to 0.586), unweighted 0.347. The plan's first rule is that people below 0.7
mean unclear instructions, so we sharpened the guide and a third person relabelled the 27 pages with a split. That person
matched the first two on only 39 of the 54 items they had agreed on. A majority of the three settles 130 items and 7
stay three-way splits. That isn't a reference we can check a judge against, so the session-page judge isn't checked by
people.

What we can say:

- The published judge (claude-sonnet-4-6) marks items down against the people's majority on both arms: by 0.125 of an
  item on gbrain-style pages under the prompt the gbrain run used (95% interval 0.054 to 0.211) and by 0.099 on plain
  pages under the prompt the baseline used (0.029 to 0.164). The difference between the arms is -0.026 (-0.123 to
  +0.070, resampling whole transcripts), so this check finds no sign that the judge favours gbrain. The gbrain-style pages here are the committed
  August 25 pages, not the published run's pages, so this is an estimate, not a recount.
- Checked by a model panel, not people: gpt-6.2-astra, gemini-4-neon and gemini-4-carbon, by majority, agree with the
  published judge at weighted kappa 0.677 (0.459 to 0.822) on gbrain-style pages and 0.719 (0.557 to 0.860) on plain
  pages. Estimates clear 0.6, lower bounds don't, so the README keeps the +7.6 points with that caveat.

## Newer judges on the same labels

Every set was also graded by claude-opus-5-5, gpt-6.2-astra, gpt-6.2-sol, gemini-4-neon and gemini-4-carbon, and by a
majority panel of three (Neon, Carbon and whichever of Astra or Opus is from another family than the answer). No model
graded an answer from its own family, so on LongMemEval, where most answers come from Claude readers, Opus graded only
the 27 GPT-reader answers. Judge prompts are the instruments' own; OpenAI models ran at low reasoning effort and Gemini
at low thinking, and the session-page judges replied in JSON instead of a tool call.

| Judge | LongMemEval half 1 | Half 2 | Changing facts | Session pages (weighted) |
|---|---|---|---|---|
| gemini-4-neon | 0.952 (0.897 to 0.991) | 0.828 (0.728 to 0.916) | 0.753 (0.559 to 0.929) | 0.785 (0.658 to 0.879) |
| gemini-4-carbon | 0.942 (0.886 to 0.990) | 0.828 (0.731 to 0.912) | 0.776 (0.595 to 0.929) | 0.721 (0.598 to 0.827) |
| gpt-6.2-sol (Claude answers) | 0.909 (0.835 to 0.969) | 0.789 (0.681 to 0.884) | 0.701 (0.484 to 0.889) | 0.730 (0.621 to 0.811) |
| gpt-6.2-astra (Claude answers) | 0.878 (0.791 to 0.949) | 0.789 (0.685 to 0.882) | 0.751 (0.537 to 0.943) | 0.759 (0.650 to 0.842) |
| claude-opus-5-5 (GPT answers) | 10 answers, all right | 17 answers, all right | 0.828 (0.643 to 0.975) | not run (Claude pages) |
| majority panel | 0.942 (0.886 to 0.990) | 0.837 (0.741 to 0.920) | 0.753 (0.559 to 0.929) | 0.759 (0.642 to 0.847) |
| published judge | 0.913 (gpt-4o) | 0.809 (gpt-4o) | 0.755 and 0.761 | 0.622 to 0.728 (Sonnet 4.6) |

The newer judges lean the same way as the old ones: on LongMemEval almost all their errors pass answers people failed,
and on changing facts almost all fail withdrawn-fact answers people passed. Gemini 4 Neon scored best or level on both LongMemEval halves, so
it is the frontier judge the plan names for re-judging, and it re-judged the W10c whole-history row on 2026-11-29
(above). The panel lands
within 0.03 of its best member on LongMemEval and session pages, and 0.02 below Carbon on changing facts (Opus,
which graded only the GPT answers there, scored 0.83), which supports
using it for judge checks where people aren't available.

## Limits

- Two people per item is enough to measure a judge that is generally off, or off by about 15 points on one system's
  answers. It can't detect the 0.3-point differences some README rows sit near.
- The LongMemEval labels cover answers from the comparisons near their lines, plus a balanced slice, not a random
  sample of all answers, so the kappas describe the answers that decide those verdicts.
- People saw a one-line rule per question written for this check. On two LongMemEval abstention questions and on BG1's
  withdrawn and history questions the rule spells out a case the judge prompt leaves open. Results without those
  questions are in the tables and in recount.py.
- Four LongMemEval answer keys looked wrong to a labeller against the chats (71017277, 9aaed6a3, gpt4_2ba83207,
  gpt4_731e37d7). We graded against the key as written.
- The page timer the labellers used stops when the tab is hidden or after two idle minutes, so their active times are
  lower bounds. One labeller's file arrived as a Word document and was converted to text; its labels are unchanged.
- Judge checks after 2026-11-29 in this repository use a model panel rather than paid labellers, so these labels are
  not being extended.

## Reproduce

```bash
python3 docs/benchmarks/2026-11-29-human-labelled-judge-check/recount.py
```

It reads labels.json and the published runs' committed rows and prints every kappa, interval, error count and paired
comparison above. To rerun W10c's preregistered non-inferiority test with people's labels, add `--write-w10c DIR`:
it writes W10c's paired rows with every settled people label in place of the judge's and prints the `compare.ts`
command that tests them. gemini-4-neon's 600 W10c verdicts are in
[w10c-gemini-4-neon/rows.ndjson](2026-11-29-human-labelled-judge-check/w10c-gemini-4-neon/rows.ndjson) (each reply,
its token usage and a hash of its prompt), and
`python3 docs/benchmarks/2026-11-29-human-labelled-judge-check/w10c-gemini-4-neon/paired.py DIR [--with-people]`
writes W10c's paired rows from them and prints the same `compare.ts` command. The bootstrap resamples
whole questions (or pages) 2,000 times, so an answer graded in two arms isn't counted as independent evidence.

## Changelog

### 2026-11-29: W10c re-judged by gemini-4-neon

As a sensitivity check, the W10c Sonnet 5.5 row, which people's labels put on its non-inferiority line, was
re-judged on all 600 W10c answers by gemini-4-neon, a newer judge that scored best or level against these people on
both LongMemEval halves. Both readers pass under it (Holm p = 0.008 and 0.0002); under the preregistered judge with
people's labels the row stays on its line, and the first takeaway says both. The verdicts and a paired-rows script
are in `w10c-gemini-4-neon/`.

## Disclosures

gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a
former president of Y Combinator. Garry Tan runs Y Combinator.
