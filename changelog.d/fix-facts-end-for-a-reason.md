---
important: data-loss
---
**Adding a code block to a page no longer ends the facts below it, and a corrected fact's old value stays gone.**

<!-- behavior-change: facts_end_for_a_reason_13053 -->

### Fixed
- An agent that read a page, added a code block above its facts and saved the page lost that code block's closing line, and every shared fact below it ended without a word. The page text agents get is now marked with a longer line of backticks, so the block they add stays whole and so do the facts. (#13053)
- A save that puts a page's facts table inside a code block now keeps the facts, and `gbrain doctor` asks what to do with them, also when the block is opened in one save and closed in a later one. Before, shared facts in such a table ended at once. (#13053)
- A fact saved before its page existed was stored a second time when the page was written, so correcting it on the page left the old value current, and a later run wrote the old value back into the page. The page now takes over the saved fact, with its history. A fact you confirmed yourself is never taken over by an agent's page; it stays as you saved it. (#14735)

### Finding facts that already went wrong
- Facts that ended this way in the last 30 days: `gbrain repair generations --kind fact_fence --mode restore --source <id> --since 30d` lists them and changes nothing until you confirm. Take the facts table out of the code block first, or the page shows it twice. Read the list before you confirm: it can also hold facts you took off a page on purpose. `--since 60d` finds older ones.
- Facts stored twice and not yet corrected: `gbrain repair duplicate-facts` lists them. After a correction the two no longer match, so end the old value with `gbrain forget <id>`.

Contributed by @DaCal90 (#13053) and @ydobon88 (#14735).
