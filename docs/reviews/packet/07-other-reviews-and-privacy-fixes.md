# Other review files and the privacy fixes

Read 2026-12-06 ~6:10 PM PST. This file is updated as the review files land.

## Per-fix cross-model review files

| Branch | File | Status at packet time |
|---|---|---|
| `vorflux/gemini-review-findings` | docs/reviews/gemini-cross-model-review.md | **branch not on origin.** The run that was meant to write it (scheduled with model key `gemini-4-carbon`) started a session that self-reports harness `builtin-opus` / model `claude-opus-5-5`. Vorflux schedules silently fall back when a model key has no provider route. **Its output is not a Gemini review and does not count as one.** |
| `vorflux/fable-review-findings` | docs/reviews/fable-cross-model-review.md | **branch not on origin.** A Fable-key schedule run reported only "an Anthropic Claude model, version unverified", so schedules cannot prove Fable. Fable now runs only in an interactive session on the "Fable code + GPT review" harness, and counts only if it self-reports `claude-fable-5-2`. |
| `vorflux/gemini-review-findings-latest` | same file name | **branch not on origin.** |

Reviewers: fetch origin and read these files if they exist when you start. Check the first line of each for the model ID the run reports about itself; ignore any review whose self-reported model does not match its family.

## Privacy fixes on `vorflux/m8-m9-extract-stubs` past `4ff8cc2cc1`

Branch head `d7947ebc45`. 5 commits, 10 files, +487/-26 (`git diff --shortstat 4ff8cc2cc1 d7947ebc45`). These are the multi-user lane-4 privacy gaps. The privacy/access PR needs same-day owner review when it opens.

| Commit (UTC Dec 7) | Change |
|---|---|
| [af9fdab4d7](https://github.com/garrytan/gbrain/commit/af9fdab4d7) 01:02 | name extraction checks its text for secrets before it saves an excerpt |
| [3b2d83bf30](https://github.com/garrytan/gbrain/commit/3b2d83bf30) 01:06 | a member's new page is refused if its source's sharing changes during the save |
| [09584b337b](https://github.com/garrytan/gbrain/commit/09584b337b) 01:20 | name extraction checks an existing page again before it adds a timeline entry or backlink |
| [90796fe023](https://github.com/garrytan/gbrain/commit/90796fe023) 01:22 | name extraction never reports a backlink to a source page the caller cannot read |
| [d7947ebc45](https://github.com/garrytan/gbrain/commit/d7947ebc45) 01:22 | name extraction checks its source page name for secrets too |

Compare: https://github.com/garrytan/gbrain/compare/4ff8cc2cc1...d7947ebc45

Review questions for this range: does each re-check happen inside the same transaction as the write (no check-then-write race)? Does every refusal path leave no partial row (timeline, backlink, excerpt)? Is there a test per fix that fails on `4ff8cc2cc1`?
