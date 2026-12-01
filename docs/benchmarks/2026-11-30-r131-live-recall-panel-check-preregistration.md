# Preregistration: R131 panel check of live recall phase 2's Astra judge

Registered 2026-11-30. Tracking issue: GST-4259. Registry entry: [preregistrations.d/r131-live-recall-panel-check.json](preregistrations.d/r131-live-recall-panel-check.json).

## Question

[Live recall phase 2](2026-11-09-live-recall-phase2.md) counts an answer as correct when its judge says the answer
states every required fact of the gold answer. GPT-6 Astra judged every claude-opus-5-5 and particle-1 answer. Its
only check was against labels it helped make (the page's limit "The judges check themselves"). Does it agree with a
blind model panel it is not part of well enough (kappa of at least 0.6, R78 as amended by R131) for the Opus 5.5 and
particle-1 correctness numbers to keep standing as published?

## Public lesson

If it passes: "We learned the judge behind our live recall numbers agrees with a blind three-model panel it isn't part
of (kappa K). You should check a judge against labellers other than itself." If it fails or can't settle: "We learned
our live recall judge disagrees with a blind panel, so its correctness rates were not safe to quote. You should check a
judge against outside labellers before you publish what it counted."

## Evidence class

Label validation of an existing judge on already-published outputs. No new agent run, no gbrain call.

## Build and data

- No gbrain build is involved: the run reads stored answers and judgements from phase 2's counted run directory and
  calls only the panel.
- gbrain-evals commit: the commit that holds this file, attested by `attestPreregistration` and written into the run's
  report.
- Data: phase 2's counted run directory, on the machine that ran it. Its questions, gold answers and answers come from
  Garry Tan's notes, so the run happens there, and no item leaves that machine except in the requests to the panel's
  providers (Google and Anthropic).
- Population: every episode whose answer has status `answered`, whose model is claude-opus-5-5 or particle-1, and whose
  counted judgement is GPT-6 Astra's with status `ok`, recorded after the answer. Both forms and all four arms count.
- Draw: 50 episodes per model, seeded (seed 4259): each model's population sorted by episode key, shuffled with the
  seed, first 50 taken. 100 items in all. A model with fewer than 50 eligible episodes stops the run before any request.
- The judge's verdict on an item is its stored `derived.correct`: true when every required fact is present.
- Runner: `eval/runner/live-recall/panel-check.ts`; label run `eval/runner/stats/panel-run.ts`; panel module
  `eval/runner/stats/panel.ts`; kappa `eval/runner/stats/agreement.ts`.

## Arms

One arm, `live-recall-panel`: the R131 panel less the judge's family. The judge is `gpt-6-astra`, so GPT-6.2 Astra sits
out and the voters are:

| Voter | Route | Reasoning effort | Output limit |
|---|---|---|---|
| `gemini-4-neon` | Gemini OpenAI-compatible chat completions | low | 4,096 |
| `gemini-4-carbon` | Gemini OpenAI-compatible chat completions | low | 4,096 |
| `claude-opus-5-5` | Anthropic messages | provider default (no extended thinking) | 4,096 |

No OpenAI model votes, because an OpenAI model graded the published rows, and particle-1 has no role. Temperature is
each provider's default. Each voter sees only the panel prompt: the task instructions (sha256 prefix
`d7e68631126fb8ea`), the question in the episode's form, a reference answer made of the gold answer, its required
facts and any acceptable variants, and the answer with every bracketed citation that names a page (any bracket holding
a `/` or a slug) and every page slug the episode saw or cited, as a whole word, replaced by `[page]`. It never sees page
text, a slug the episode saw or cited, the judge's verdict, the answering model, the arm or the other voters. Labels are `correct`, `not_correct` and `cant_tell`. Each voter takes the items in its own order
from seed 4259. A failed call is retried up to three times on HTTP 429 or 5xx only.

claude-opus-5-5 answered half the items and also votes. It isn't the judge under check, and R131 leaves out only the
judge's own family, so it stays; the report gives kappa per answering model so its rows can be read apart.

## Metric and denominator

- Panel label: the label more than half of the three seated voters gave (2 of 3), with failed votes in the
  denominator; anything else is `cant_tell` and doesn't count.
- Primary metric: Cohen's kappa between the judge's verdict and the panel label over the counted items, from
  `cohenKappa` with classes `correct` and `not_correct` and a per-class minimum of 10 panel labels; its 95% interval
  is Cohen's large-sample interval.
- The unit is the episode. Episodes on one task across forms and arms are not independent, so the interval is
  reported as computed and read as approximate.
- Reported beside it: counted items, `cant_tell` items, failed votes per voter, the confusion counts, and kappa per
  answering model as a descriptive read with no bar.

## Decision rule

The check passes when `panelJudgeCheck` passes: at least 100 counted items, kappa of at least 0.6, the seated voters
exactly the eligible panel, the judge giving a verdict on at least 99% of decided items, and no voter failing more than
1% of its votes. Anything else fails or can't settle, and the report names which. A `cant_tell` item leaves fewer than
100 counted, which can't settle. Planning precision, not a bar: with 100 items and about 22 not correct, Cohen's
interval runs roughly ±0.12 around a kappa of 0.88 and ±0.18 around 0.73 (computed with `cohenKappa` on constructed
label sets). A kappa whose interval straddles 0.6 is reported on its point estimate, as R78 sets the bar, with the
interval beside it.

## What each outcome changes

| If it passes | If it fails | If it can't settle |
|---|---|---|
| The phase 2 page's limit "The judges check themselves" and the README's two live recall rows say the Astra judge was checked by a model panel, not people (model-labelled), with kappa and interval; the Opus 5.5 and particle-1 correctness numbers keep standing. | The phase 2 page and README rows get a dated note that the Opus 5.5 and particle-1 correctness numbers rest on a judge that failed its panel check, and those numbers are marked unchecked until the stored answers are re-judged by a judge that passes one. | The page says the check couldn't settle and why; the numbers stay marked as checked only against labels the judge helped make. |

## Pilot per arm

`label --pilot 10` labels 10 of the drawn items, spread evenly, before the full run, under the same ledger and window.
It shows on the arm's own outputs that the part under test ran (every voter returns a reply that parses under the
contract on every pilot item, each call through the paid-request guard with a ledger record) and that the items can be
supplied (no rate-limit stop). It reads none of the judge's verdicts. Its spend per vote sizes the full run's ledger
cap. The pilot's votes stay in the vote log and count in the full run. A voter that fails a pilot item is fixed (route,
output limit or contract) and the pilot reruns once; if it still fails, the check doesn't run and the report says so.

## Judge check

This run is the judge check: it checks `gpt-6-astra` with the R131 panel. No model judge scores anything new, and the
panel's labels are the measurement; the registry entry records `model_judge: false`. Out of scope: claude-opus-5-5's
judgements of gpt-6.1-sol rows, which the phase 2 page reports as descriptive, and the second judge.

## Interim look

None. The run is under $500 paid and labels a fixed draw with no stopping decision.

## Budget

The runner opens budget run `r131-live-recall-panel` on a ledger outside the repository, with the run's budget as
the ledger's program cap, and installs the paid-request guard, which reserves each request's worst case before it is
sent and settles it from the response's usage fields. Neither the run's budget nor the ledger's program cap may exceed
the granted paid window's cap; the runner refuses otherwise, and refuses to run with real keys without
`--paid-window` and `--window-cap-usd`. Reaching the cap pauses the run; rerunning the same command with the cap
extended replays every vote already received. Dollar amounts are in GST-4259.

## Outputs

Only aggregates leave the machine that ran it, published under `docs/benchmarks/2026-11-30-r131-live-recall-panel-check/`:
`pilot-summary.json` and `summary.json` (counts per class and voter, failed votes, token usage per voter, kappa and
interval overall and per answering model, the confusion counts). The items, the vote log and the item-level report stay
there, readable only by their owner. The results page is `docs/benchmarks/2026-11-30-r131-live-recall-panel-check.md`.

## Amendment (2026-12-01)

The 2026-11-30 run drew 50 episodes per model (100 items total) under the original 2-of-3 rule, reported kappa 0.958
(95% CI 0.90 to 1.02) on 96 counted items, and could not settle because 4 `cant_tell` items left it below the 100-item
floor; its published `summary.json` stands as that run's record.

Before any follow-up paid run under this registration:

- **Draw (post-look extension note):** oversampled to 60 episodes per model (120 items total, seed 4259; stopping if
  either model has fewer than 60 eligible episodes) so `cant_tell` ties still leave at least 100 counted items.
  Because the seed is unchanged and the 96-item kappa (0.958) was already seen, this 120-item draw is a post-look
  extension whose first 100 items repeat the 2026-11-30 draw alongside 20 new items (10 per model); an independent
  fresh draw requires selecting a new seed before opening its paid window.
- **Panel label and drop-rate bar (R138):** each active provider family holds total weight 1.0 (`gemini-4-neon` and
  `gemini-4-carbon` split Google's 1.0 vote at 0.5 each; `claude-opus-5-5` holds 1.0), requiring a strict majority
  (`> 50%` of active family weight) with ties counted as `cant_tell`, and calibration fails if `cant_tell / items`
  exceeds 15%.
- **Run isolation and third-family refusal:** any follow-up paid run uses a fresh output directory, verifies `--run`
  against the counted phase 2 scorecard timestamps and per-cell counts, and requires a new granted paid window.
  `labelRun` now refuses live paid runs seating fewer than 3 distinct provider families; opening the follow-up paid
  window requires wiring an authorized 4th-family route, ledger pricing, and private-notes authorization
  (`panelFor(..., { minFamilies: 3 })`) first.
