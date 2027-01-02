---
important: data-loss
---
**Saving a page without part of its Timeline no longer deletes that part, on all three engines and by one rule.**

<!-- behavior-change: timeline_parts_left_out_gbra2484 -->

### Fixed
- A whole-page save could still delete a Timeline when the new text held only the History, one copied entry or a code example, or when the Timeline had dated headings, months, a sentence above its entries, or text without a date. An agent is now refused (`timeline_rows_would_be_removed`), and a local save keeps the missing part below `<!-- timeline -->`. An empty `## Timeline`, a `<!-- timeline -->` line of its own with the entries that should stay, and `drop_timeline: true` still delete. Found and tested by @DaCal90.
- `gbrain repair failed-writes` deleted the Timeline when it repeated a local save that had left it out. It now keeps it, as that save would have.
- A capture to `POST /ingest` that replaces a page keeps the Timeline it leaves out.
- On the Rust engine, one entry copied into another section no longer counts as the whole Timeline, and the notice `timeline_kept` says how to take one part away.
- The Rust engine also keeps dated entries under any other heading, or above the first one, when a save leaves them out.
- What a broken facts, takes or links table hides from other readers is never put back in the open: a save that leaves it out is refused.
- Saves that send the whole Timeline below a code block that isn't closed properly are no longer refused.

Contributed by @DaCal90.
