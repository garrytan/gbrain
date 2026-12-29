---
important: data-loss
---
**Saving a page no longer merges two different facts because they sound alike, in any language.**

<!-- behavior-change: close_facts_stay_apart_13216 -->

### Fixed
- "Takes her pill before breakfast" and "takes her pill after breakfast" stay two facts when gbrain reads them from a page. Before, the second one was dropped, because the check behind it only knew English words and some patterns. Now only the same text counts as the same fact, apart from extra spaces and the capital at the start (#13216, #13167).
- `remember` saves a fact that differs from a saved one only in a minus sign, `<`, `>`, `$`, `%`, the mark between two digits, the plus or minus of a rating, or parentheses around an amount. "Margin was 12%" after "margin was -12%" was answered with "already knew this" and not saved. `recall` lists both.
- A promise read in an email no longer ends another one that sounds alike. "Pay Acme Example the invoice for April" ended the one for March. When a thread is read again and the same sentence comes out in other words, the new wording still replaces the old one if it keeps all its words.

### Good to know
- Some duplicates will stay: a fact said again in other words is kept beside the first. `gbrain config set facts.dedup_veto off` brings the old merging back, with its losses.
- `forget` still ignores signs, as before: forgetting "margin was -12%" also ends "margin was 12%", and that text can't be saved again. The same goes for a fact told in the same words for another date. The tool now says so to the agent before the call, and the reply lists what else it ended in `also_expired`. To correct a sign, use `remember` with `replaces`.
- A fact that a page save dropped was never stored. The next edit of that page reads it again.
