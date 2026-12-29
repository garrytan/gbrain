# The right page is not enough: show the lines that answer

> **Status:** Measured belief (shipped as the default in [#14745](https://github.com/garrytan/gbrain/pull/14745)); no paid agent benchmark has measured it yet · **Date:** 2026-12-28

- **We learned that search often found the right page and then showed the wrong part of it.** Each page was represented by the one chunk whose whole text was nearest to the question, and the line that answers often stood in another chunk. Showing the page's paragraphs that match this question puts the answer in front of the agent more often, in half the characters for `recall`.

## Question

When the page with the answer is among the results, does the text an agent receives hold the answer, and can the same answer be given in fewer characters?

## Prior belief and confidence

Two earlier findings pointed elsewhere. Section delivery on long pages won back conflicting-source tasks ([entry](2026-12-15-finding-right-doc-wrong-answer.md)), so the section around the ranked chunk looked like the right unit. An earlier excerpt selector that worked by words alone lost answers, so choosing by words looked harmful. Confidence in both was moderate: neither had been tried on long chats, where one page covers several subjects.

## What would disprove it

A group of questions where the answer is in the delivered text less often than with the ranked chunk and the section default.

## Tested revision, method, and strongest baseline

- **Tested revision:** #14745 against `v0.60.892.0` (`d956dc38`), through the MCP server, as one client with a normal output limit.
- **Strongest baseline:** the release's own defaults, with section delivery on long pages.
- **Method and controls:** The text of every answer was searched for the literal gold answer; no model graded. Three brains of long made-up chats (about 280 pages each) with 293 questions written for this test and 90 that name their page. The settings were chosen on two brains; the third was held out and run once with them. Controls: 48 questions over two made-up company brains (120 and 5,000 pages), 60 that name their page, and 141 questions about conflicting sources from two fresh worlds of the public Hard generator, cut to about 1,500 pages each. The size of a `recall` (8 pages, or 9,700 bytes when pages are short) was set last, after a smaller one lost two answers in the 5,000-page brain.

## Observed result

| Questions | Tool | Answer in the text, before | after |
|---|---|---:|---:|
| Long chats (293) | `recall` | 176 | 238 |
| | `search` | 205 | 255 |
| of these, the held-out brain (97) | `recall` | 56 | 74 |
| | `search` | 62 | 81 |
| Chats, page named (90) | `recall` | 28 | 51 |
| | `search` | 38 | 71 |
| Company brains (48 + 48) | `recall` | 96 | 96 |
| | `search` | 88 | 90 |
| 5,000 pages, page named (60) | `recall` | 50 | 50 |
| | `search` | 49 | 54 |
| Conflicting sources, governing page of 20,000 characters or more (38) | `recall` | 0 | 3, then 24 |
| | `search` | 1 | 26 |
| Conflicting sources, short governing page (103) | `recall` | 32 | 23, then 67 |
| | `search` | 70 | 74 |

"Then" is the follow-up of the same day: `recall` also reads the pages that use another name of the subject asked about. Every other row stayed as it was.

Median characters of a `recall` over the long chats: 21,587 before, 10,606 after. `search` stays near 19,500 and holds about ten pages instead of five. Time per call did not change.

## Limitations

- "In the text" is not "answered": no agent was run on these questions, and the paid conflicting-source benchmark has not been repeated.
- **One group got worse at first, and a follow-up fixed it.** On short pages about conflicting sources `recall` fell from 32 to 23 of 103. The pages were shown whole; they ranked 16th to 30th, behind the first part's 15 pages. `search` found them near the top because it also searches the customer's other names (its code or nickname), which `recall` did not do. With the same step in `recall` it is 67 of 103, at a median of 10,800 characters. In 36 of 103 the governing page is still missing from the first part.
- Matching is by words. A question that shares no word with the line that answers gets the ranked chunk, as before.

## Resulting product decision

Shipped as the default. `gbrain config set search.long_page_unit section` restores the earlier default, `off` keeps every ranked chunk.

## Evidence that would reverse that decision

A repeat of the conflicting-source benchmark, or of an agent benchmark over long chats, in which the default answers fewer questions than `search.long_page_unit section`.

## Reproducer

[#14745](https://github.com/garrytan/gbrain/pull/14745), `bun test test/question-passages.test.ts`, and `bun eval/generators/model-ladder-gen.ts --mode hard --seed 881201` (and `881202`) in [garrytan/gbrain-evals](https://github.com/garrytan/gbrain-evals).
