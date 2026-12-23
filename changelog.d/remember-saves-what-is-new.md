**`remember` no longer answers "already knew this" when you told it something new.**

### Fixed
- The same sentence with another month, start date or number is now its own fact. Before, "Acme Example MRR is $40k" for February was thrown away when January's was saved with the same words, and the reply said it was already known.
- A date, an end date (`ttl`) or a figure that the saved fact lacked is now added to it. Before, it was dropped. What the saved fact already said stays.
- Linking a fact that was saved without an entity keeps its dates and figures.
- A corrected spelling, date or number sent with `replaces` is saved, and the rest of the old fact is kept.
- Rebuilding a page's facts, relinking facts and `gbrain repair duplicate-facts` no longer fold two facts with the same text into one when their dates or figures differ.
- `forget` still withdraws the sentence, so it ends every figure saved with exactly that text. The reply now lists the others in `also_expired`.

A true repeat is still a repeat. GBrain compares only what the agent states in the call and reads no date or number from the text. A figure lost this way in an earlier version was never stored, so it has to be told again.

<!-- behavior-change: remember_saves_what_is_new -->
