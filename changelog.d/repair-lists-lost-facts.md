---
important: data-loss
---
**The restore for lost facts finds the ones a later change hid and leaves alone what you removed; a note sent again on another day is kept.**

### Fixed
- `gbrain repair generations --since`, the command doctor prints, missed a page that had lost its facts to a code block when its facts table changed again afterwards. Those facts are listed and come back now. If an earlier preview was empty, run it once more.
- The same command brought back rows that somebody had taken off a table on purpose, a fact whose double was struck out, and a quoted example. It now lists them as `ambiguous`, with when and how they ended, and restores them only with `--include-ambiguous`. Doctor says how many there are.
- `POST /ingest` without a page name answered 202 to the same words sent on a later day and stored nothing, because the first day's job answered for them. Each day's note gets its own page now; a retry on the same day still writes one (#13983).
- A held Life Chronicle result of an older version of a page stayed for good when the page was judged again and had no events, and gbrain advised a re-run that did nothing. The next Chronicle run drops it now; the page's events stay (#14756).
- `gbrain extract links --ner` wrote none of up to 500 typed links when one of them was refused, for example because its page was deleted meanwhile, and said nothing. The others are written now. A link that still can't be written is reported, and the command and its job fail (#13596).

Thanks to @thebergerking91 for the report on held Chronicle results.
Contributed by @DaCal90.

<!-- behavior-change: generations_restore_lost_to_code_14750 -->
