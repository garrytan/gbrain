# Does the live recall judge grade like an independent model panel? It agreed on 94 of 96 answers, but the check can't settle

Checked 2026-11-30. The [live recall phase 2 results](2026-11-09-live-recall-phase2.md) count an answer as correct when a GPT-6 Astra judge finds every required fact in it. Three models outside the judge's family (Gemini 4 Neon, Gemini 4 Carbon and Claude Opus 5.5) labelled 100 of those judged answers, 50 by Opus 5.5 and 50 by particle-1, blind to the judge, to each other and to which model wrote the answer. The plan, its bar and what each outcome would change were committed before any label came back: [preregistration](2026-11-30-r131-live-recall-panel-check-preregistration.md). Data: [summary.json](2026-11-30-r131-live-recall-panel-check/summary.json).

- **We learned that the judge behind the live recall correctness numbers agrees with a blind three-model panel on 94 of the 96 answers the panel decided (kappa 0.958, 95% interval 0.901 to 1.016).** That is far above the 0.6 bar, for both answering models. You should take it as strong evidence that the judge grades like outside labellers, but not as a check that counts: these labels come from models, and the check below did not settle.
- **We learned that the check still can't settle, because the panel couldn't decide 4 of the 100 answers.** No two of the three voters gave the same `correct` or `not_correct` label on those 4, so they count as `cant_tell`, which leaves 96 counted answers. The preregistered bar needs 100 counted answers, and the plan says that fewer can't settle. You should keep reading the phase 2 correctness numbers as the plan says for this outcome: checked only against labels the judge helped make, with this panel's agreement as supporting evidence, not a passed check.
- **What this check can't show:** labels from people; answers the judge didn't score; and anything about the 4 undecided answers, which may be the hard cases. The plan's prewritten lesson for "can't settle" says the judge disagrees with the panel; that wording doesn't fit what happened, so this page states what was found instead.

Settled call: the check can't settle (96 counted answers, 100 needed). The phase 2 correctness numbers stay as published, marked as checked only against labels the judge helped make.

## What was checked

Live recall asks an agent questions about one person's own notes (Garry Tan's brain), in other words than the notes use, and a judge decides whether the answer has every required fact. The check drew 50 judged answers per model from phase 2's counted run, seeded (seed 4259), from 785 eligible Opus 5.5 answers and 766 eligible particle-1 answers. Each voter saw one answer at a time with the question, a reference answer (the gold answer, its required facts and any accepted variants) and the instruction to label it `correct`, `not_correct` or `cant_tell`. Page citations and page names in the answer were replaced by `[page]`, and no voter saw page text, the judge's verdict, the answering model, the arm or the other voters. An answer's panel label is the label at least two of the three voters gave.

Claude Opus 5.5 both answered half the items and voted. It isn't the judge under check, and our rule leaves out only the judge's own family, so it stayed; kappa per answering model below lets those rows be read apart.

## Results

| Answering model | Counted | Panel: correct | Judge: correct | Disagreements | Kappa (95% interval) |
|---|---|---|---|---|---|
| Opus 5.5 | 47 | 27 | 26 | 1 (panel correct, judge not) | 0.957 (0.873 to 1.041) |
| particle-1 | 49 | 24 | 25 | 1 (judge correct, panel not) | 0.959 (0.880 to 1.038) |
| All | 96 | 51 | 51 | 2 | 0.958 (0.901 to 1.016) |

Four answers were `cant_tell` (3 of the Opus 5.5 answers and 1 of the particle-1 answers, from 50 drawn each). No voter failed a vote: 300 votes, 100 per voter, with the pilot's 30 votes counted in the full run as the plan says. The interval is Cohen's large-sample interval as preregistered; it can pass 1, and the episodes are not fully independent (several share a task across question forms and arms), so read it as approximate.

The preregistered bar was kappa of at least 0.6 on at least 100 counted answers. The kappa clears it with room to spare; the count misses it by four.

## What it doesn't cover

- People: these labels come from models. A check against people's labels would be stronger.
- The 4 undecided answers. Nothing here says how the judge did on them.
- Answers the judge never scored (errored or unanswered episodes), and the other phase 2 judge.

## How it ran

The answers come from Garry Tan's notes, so the run happened on the machine that holds phase 2's run directory, and only the counts and kappa in this folder left it: no question, answer, gold text, item id, page name or vote reason is published. A 10-answer pilot ran first and had no failed vote; the draw loads the judge's verdicts, but the pilot neither compares labels with them nor reports them, and no voter sees them; the full run then labelled the other 90 answers. The first launch of the full run was refused before any request because its run budget was larger than what the paid window had left after the pilot; it was relaunched with a smaller run budget at the same commit. Both runs are at runner commit `98d18c649`, attested in each report.

Runner [eval/runner/live-recall/panel-check.ts](../../eval/runner/live-recall/panel-check.ts); label run [eval/runner/stats/panel-run.ts](../../eval/runner/stats/panel-run.ts); panel module [eval/runner/stats/panel.ts](../../eval/runner/stats/panel.ts); kappa [eval/runner/stats/agreement.ts](../../eval/runner/stats/agreement.ts). Without keys, `bun test test/eval/live-recall-panel-check.test.ts` runs it end to end against a local fake. Tracking issue GST-4259.

Files in [2026-11-30-r131-live-recall-panel-check/](2026-11-30-r131-live-recall-panel-check/):

- `summary.json`: the full run's report: the check, the agreement table, kappa per answering model, failed votes and token usage per voter.
- `pilot-summary.json`: the pilot's report, which compares nothing with the judge's verdicts.

Both are the reports the runner wrote on that machine, with three things removed before publishing: the paid window's spending limit, the ledger's spend totals, and the check's `disclosure` line, which the runner writes on every report and which states a passed check's wording. Nothing else changed.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
