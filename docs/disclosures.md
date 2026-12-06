# Disclosures

This page lists every relationship between Garry Tan, who directs gbrain-evals, and a company or project whose model or
product these evals test, compare or feature. A finding file or long-form post that tests, compares or features the
subject carries the line only in a closing Disclosures section at the end, never in front matter, which GitHub shows as
a table above the body. An X post and its images carry no disclosure line. A report or summary in this repository that
gives the subject's results carries the line up front, directly under its title or beside the result. README, which
gathers results from many reports, carries its lines once, in a closing Disclosures section. Use the words below
exactly.

## Garry Tan's words

- 2026-11-01: "YC is an investor in Particle."
- 2026-11-01 23:46 UTC, about the particle-1 W10b post: "Put the disclosures at the end of the post and not at all in the X
  post."
- 2026-11-02: "Also Y Combinator is an investor in Hermes, and it was also the origin of OpenAI through YC Research,
  which was started by Sam Altman, the prior president of Y Combinator. And OpenAI is now the key benefactor of
  OpenClaw, and the creator of OpenClaw, Peter Steinberger, works for OpenAI. These are all disclosures you should add.
  QM is a project of Y Combinator as well."

## Lines

| Subject | Line |
|---|---|
| Particle (particle-1) | Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. |
| gstack | gstack is Garry Tan's own project. |
| gbrain | gbrain is Garry Tan's own project. |
| ggstack | ggstack is Garry Tan's own project. |
| QM | Disclosure: QM is a project of Y Combinator, which Garry Tan runs. |
| Hermes | Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes. |
| OpenAI (any OpenAI model, such as GPT-6.1 Sol) | Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. |
| OpenClaw | Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator. |

Notes:
- If a file carries both the OpenAI and the OpenClaw lines, the OpenClaw line can drop its last two sentences, because
  the OpenAI line already says them.
- For a result that favors particle-1, the headline also gives the gap to the frontier model, with its interval. A
  second judge sensitivity is required too.
- A model used only as a reviewer or judge, with no result reported for it, doesn't trigger a line.

## No line

Garry Tan decided on 2026-11-02 that Anthropic, Nous Research beyond the Hermes line, Ubicloud, Capy, and Pi's
maintainer (QM's agent loop) get no line. DeepSeek and Google have none either.

## New companies

Before a public post or finding file features a company that isn't listed above, Garry Tan is asked about that company
first.

## In this repository

- The [particle-1 W10b finding](findings/2026-11-01-particle-1-longmemeval-w10b.md) carries the Particle, gbrain and
  OpenAI lines only in its closing Disclosures section. Its X post draft and infographic carry none.
- The [README](../README.md) carries the gbrain, Particle and OpenAI lines in its closing Disclosures section, because
  its results and comparisons report gbrain, particle-1 and GPT-6.1 Sol results.
- The [particle-1 replay report](benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md) and the
  [corrections page](corrections.md)'s GPT-6.1 Sol entry carry the Particle, gbrain and OpenAI lines.
- The [docs index](README.md)'s particle-1 replay row carries the Particle and gbrain lines. It reports no OpenAI
  model's result.
- The [particle-1 tokenizer calibration](benchmarks/2026-11-01-particle-1-calibration/README.md) and its docs index
  entry carry the Particle line. They report neither gbrain's result nor an OpenAI model's.
- The [SkillOpt retirement finding](benchmarks/2026-11-03-skillopt-retired.md) carries the gbrain, OpenAI and Particle
  lines in its closing Disclosures section. It reports gbrain's result and GPT-6.1 Sol's calibration result, and says
  particle-1 was not run.
- The [RS1 stage 0 finding](benchmarks/2026-11-04-rs1-stage0.md) carries the gbrain line in its closing Disclosures
  section. It reports no particle-1 or OpenAI model result.
- The [particle-1 F6 add-on finding](findings/2026-11-04-particle-1-f6-addon.md) carries the Particle, gbrain and OpenAI
  lines in its closing Disclosures section, and its [report](findings/2026-11-04-particle-1-f6-addon/report.md) carries
  them up front. The docs index row carries all three.
- The [GST-1365 judge-robustness preregistration](benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md)
  reports no result. Its judges are OpenAI, Anthropic and Google models (gpt-6.1-sol, claude-opus-5-5 and
  gemini-4-argon, with gpt-4.1-mini on the known-answer controls), and judges trigger no line. Its
  [results file](benchmarks/2026-11-05-gst-1365-judge-robustness.md) carries the gbrain and OpenAI lines in its closing
  Disclosures section, because it reports gbrain's comparisons and gpt-6.1-sol's reader rows. Its docs index row
  carries the same two lines, since its three-reader comparisons include gpt-6.1-sol's reader rows.
- The [November 9 OpenAI cache-write audit](audit/2026-11-09-openai-cache-writes.md) carries the gbrain, OpenAI and
  Particle lines up front. The [corrections page](corrections.md#openai-cache-writes)'s cache-write entries carry the
  OpenAI line, and its F6 add-on entry the Particle line too. Each report they correct carries the OpenAI line beside
  its first corrected figure; the F6 add-on finding already carries it in its closing Disclosures section.
- The [December 4 BEAM-10M 40-turn gbrain agent results](benchmarks/2026-12-01-beam10m-agent.md) carries the gbrain,
  Particle and OpenAI lines in its closing Disclosures section, and its [docs index](README.md) row carries all three,
  because it reports gbrain, `particle-1` and `gpt-6.2-sol` results.
- The [bitter-lesson memory results](benchmarks/2026-12-02-bitter-lesson-memory.md) carry the Particle, gbrain and
  OpenAI lines in their closing Disclosures section, and their docs index row carries all three, because they report
  gbrain, `particle-1` and OpenAI model results. README's bullet relies on README's closing Disclosures section.
- The [December 5 role-scoped permissions results (Row 3)](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md)
  and [December 5 LoCoMo10 window-sized chats results (Row 6)](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)
  carry the gbrain, Particle and OpenAI lines in their closing Disclosures sections, and their [docs index](README.md)
  rows carry all three, because both report gbrain, `particle-1` and `gpt-6.2-sol` results.
- The [December 5 live recall phase 2 results (Row 1)](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md),
  [December 5 LongMemEval-S refresh results (Row 2)](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md), and
  [December 5 memory-trust Cat 37 refresh results (Row 4)](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)
  carry the gbrain, Particle and OpenAI lines in their closing Disclosures sections, and their [docs index](README.md)
  rows carry all three, because all three report gbrain, `particle-1` and `gpt-6.2-sol` results. README's refreshed
  six-row results rely on README's closing Disclosures section.

## Changelog

### 2026-12-05: Stable v0.60.806.0 live recall (Row 1), LongMemEval-S (Row 2), and memory trust (Row 4) results

"In this repository" lists the [December 5 live recall phase 2 results](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md),
[December 5 LongMemEval-S refresh results](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md), and
[December 5 memory-trust Cat 37 refresh results](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md), and their
docs index rows, which carry the gbrain, Particle and OpenAI lines because all three report gbrain, `particle-1` and
`gpt-6.2-sol` results.

### 2026-12-05: Stable v0.60.806.0 permissions (Row 3) and LoCoMo10 (Row 6) results

"In this repository" lists the [December 5 role-scoped permissions results](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md),
the [December 5 LoCoMo10 window-sized chats results](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md), and their
docs index rows, which carry the gbrain, Particle and OpenAI lines because both report gbrain, `particle-1` and
`gpt-6.2-sol` results.

### 2026-12-05: Bitter-lesson memory results

"In this repository" lists the [bitter-lesson memory results](benchmarks/2026-12-02-bitter-lesson-memory.md) and its
docs index row, which carry the Particle, gbrain and OpenAI lines because they report gbrain, `particle-1` and OpenAI
model results.

### 2026-12-04: BEAM-10M 40-turn gbrain agent results

"In this repository" lists the [December 4 BEAM-10M 40-turn gbrain agent results](benchmarks/2026-12-01-beam10m-agent.md) and its docs index row, which carry the gbrain, Particle and OpenAI lines because they report gbrain, `particle-1` and `gpt-6.2-sol` results.

### 2026-11-09: README's lines move to one closing section

README now carries the gbrain, Particle and OpenAI lines once, in a closing Disclosures section, instead of beside its
full-context paragraph, its known-limits entry on BEAM's judge and its paragraph on the judge-robustness results. The
opening says so, "In this repository" gains a README entry, and the three entries that described README's inline lines
drop those sentences. Why: README became a scorecard that gathers many reports' results, and a single closing section
keeps the lines in one place, as a finding file does.

### 2026-11-09: The OpenAI cache-write corrections

"In this repository" lists the [November 9 OpenAI cache-write audit](audit/2026-11-09-openai-cache-writes.md), the
corrections page's cache-write entries and the reports they correct, which carry the OpenAI line beside the corrected
figures.

### 2026-11-05: The GST-1365 judge-robustness results

"In this repository" says the [GST-1365 results file](benchmarks/2026-11-05-gst-1365-judge-robustness.md) carries the
gbrain and OpenAI lines in its closing Disclosures section (it said the file will), and that README's paragraph on it
and its docs index row carry the same two lines.

### 2026-11-04: The GST-1365 judge-robustness preregistration

"In this repository" lists the [GST-1365 preregistration](benchmarks/2026-11-04-gst-1365-judge-robustness-preregistration.md),
which names its judges' vendors and carries no line, since judges trigger none.

### 2026-11-04: The particle-1 F6 add-on finding

"In this repository" lists the [particle-1 F6 add-on finding](findings/2026-11-04-particle-1-f6-addon.md), its report,
its docs index row and README's known-limits entry on BEAM's judge, with the lines each carries.

### 2026-11-04: The RS1 stage 0 finding

"In this repository" lists the [RS1 stage 0 finding](benchmarks/2026-11-04-rs1-stage0.md), which carries the gbrain
line in its closing Disclosures section.

### 2026-11-03: The SkillOpt retirement finding

"In this repository" lists the [SkillOpt retirement finding](benchmarks/2026-11-03-skillopt-retired.md), which carries
the gbrain, OpenAI and Particle lines in its closing Disclosures section.

### 2026-11-02: Disclosures close a finding, and X posts carry none

Garry Tan asked that the disclosures go at the end of the post and not in the X post. A finding file or long-form post
now carries its lines in a closing Disclosures section, not under its title, and an X post and its images carry none.
Front matter never carries them, because GitHub shows front matter as a table above the body. His words join the list.
The W10b finding moves its three lines to the end, drops its front matter, and its X post draft drops the lines. Reports
and summaries keep their lines up front.

### 2026-11-02: The standing list

The page mirrors the organization's standing list: Garry Tan's dated words, the exact line for each subject (gstack,
gbrain, ggstack, QM, Hermes, OpenAI and OpenClaw join Particle), its notes, the subjects with no line and the rule for new
companies. A section lists which pages in this repository carry which lines. The gbrain and OpenAI lines join the
Particle line in the W10b finding, the particle-1 replay report, README's full-context paragraph and the corrections
page, and the gbrain line joins the docs index's replay row.

### 2026-11-01: Page created

Created with the Particle line, Garry Tan's answer to decision H of the research plan. The
[particle-1 W10b finding](findings/2026-11-01-particle-1-longmemeval-w10b.md), the
[particle-1 replay report](benchmarks/2026-11-01-longmemeval-particle-replay/REPORT.md), the
[particle-1 tokenizer calibration](benchmarks/2026-11-01-particle-1-calibration/README.md), README's full-context
paragraph, the docs index and the corrections page link or carry it.
