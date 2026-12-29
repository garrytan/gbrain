**Take grades now stick only to the claim that was judged, and four ways the dream cycle overspent are closed.**

### Fixed
- `grade_takes` no longer puts a verdict on a take whose claim, holder or date was edited, or that was superseded or graded by its owner, while the judge was replying. That verdict is dropped, and an edited take is judged again on the next run. The judge now reads a claim exactly as written, where `$$` used to reach it as `$` (#12738).
- Rewriting a take's claim in place clears the old claim's verdict and the grade `grade_takes` gave it, on every path that saves takes. The new claim gets judged, and `gbrain takes grades` and the forecast journal stop showing the old one beside it. A grade you gave yourself stays (#12739).
- `grade_takes` no longer pays to judge `fact` takes, which no scorecard, calibration report or forecast journal reads, so bets are no longer held up behind them (#12366).
- Dream cycle spend caps count Japanese, Chinese and Korean text at about one token per character instead of a quarter of one, in `synthesize`, `drift`, `edge_contradictions` and `grade_takes`. No cap changed, so a run on that text now stops at the cap you set (#12678).
- Dream synthesis splits a Japanese, Chinese or Korean transcript by its tokens, so a chunk no longer overflows the model. English transcripts split as before. A half-finished transcript keeps its finished chunks when you change the budget and the split stays the same (#12685).
- The people check stops buying an answer it cannot read. After three unreadable answers for the same notes it holds that candidate, and the step reports `warn` instead of `ok`. New notes, or turning the check on again, ask again (#12154).
- Removing a source also removes its pinned questions and their evidence. The `standing_questions` step skips questions left behind by an earlier removal and questions on an archived source (#12599).

### Known issues
- If you raise `dream.synthesize.max_prompt_tokens` while an English transcript is half finished, the text between the old and the new cut is not synthesized. This was already so before this release, and the transcript itself is untouched. To make up for it, add a blank line at the end of the transcript and run `gbrain dream --input <file>`, which synthesizes the whole transcript again at its normal cost.
- On a brain with managed writes, `gbrain calibration --undo-wave` is refused once a grade has been applied. This was already so before this release. To clear one grade, save the page without that take's row, then save it with the row again.
