**`remember` no longer answers "already knew this" when you told it something new.**

### Fixed
- The same sentence with another month, start date or number is now its own fact. Before, "Acme Example MRR is $40k" for February was thrown away when January's was saved with the same words, and the reply said it was already known.
- A start date or a figure that the saved fact lacked, or a later end date (`ttl`), is now added to it. Before, it was dropped. What the saved fact already said stays. An end date for a fact that had none is saved as its own fact, because it may be about something else.
- Linking a fact that was saved without an entity keeps its dates and figures.
- A monthly, weekly, quarterly or annual figure told without a date is saved with the day it was told, so it stays in its month when the page is rebuilt, linked or corrected.
- Metric names in other scripts, such as `売上` and `利益`, stay two metrics. They used to lose their letters when a page's facts were rebuilt.
- A corrected spelling, date or number sent with `replaces` is saved, and the rest of the old fact is kept.
- Recall, rebuilding a page's facts, relinking facts, merging duplicate pages and `gbrain repair duplicate-facts` no longer fold two facts with the same text into one when their dates or figures differ. A rebuild also no longer overwrites a page row that states another date or figure than the fact it adds.
- `forget` still withdraws the sentence, so it ends every figure saved with that text (letter case and punctuation aside), and the same sentence can't be saved again. The reply now lists the others in `also_expired`. To correct one month and keep the rest, use `replaces`.

A true repeat is still a repeat. GBrain compares only what the agent states in the call and reads no date or number from the text. A figure lost this way in an earlier version was never stored, so it has to be told again.

<!-- behavior-change: remember_saves_what_is_new -->
