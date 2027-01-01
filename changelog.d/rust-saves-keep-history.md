---
important: data-loss
---
**On the opt-in Rust engine, a page keeps its dated entries when it's saved again without them, and facts no longer get lost beside each other.**

### Fixed
All of these are on the opt-in Rust engine.
- Saving a whole page without its timeline took the dated entries away and said nothing. Now the page keeps them, and the answer says so (`timeline_kept`). To take them away, save the page with a heading `## Timeline` and only the entries that should stay. Replacing a section above the timeline leaves the timeline as it is.
- A fact with a time limit of minutes or hours (`ttl: 5m`) ended at the beginning of that day, so nobody was told it. Now it counts until its time.
- A fact that was over couldn't be saved again with the same words: the answer was that GBrain knew it already.
- An agent's own conclusion, or the text of a tool, could end what you had said, with `replaces`. Now both stay, and the answer says how to end the old one. If a fact about another page was replaced, the answer names that page.
- When two people each saved a fact and merged the page in Git, two rows could have the same number. Then one of the two facts was never told, and nothing more could be remembered on that page. Now both are told, and the later one gets a number of its own.

Reported by @DaCal90.
