**Ask `recall` about a customer and it also reads the pages that only use the customer's code or nickname.**

<!-- behavior-change: recall_reads_other_names -->

### Changed
- `recall` now finds pages that use another name of the subject you ask about (its code or nickname), as `search` and `query` already did. Those rows say which name found them (`matched_alias`). On 141 questions about sources that contradict each other, `recall`'s answer held the text of the page that governs 91 times instead of 26. `search.alias_fanout_max` sets how many names are tried, and `0` turns it off.

### Fixed
- `get_page` with `grep` returns the timeline entries that match, each with the detail lines under it. A timeline has no blank lines, so one match used to return the whole timeline, and on a long one the match itself could be cut off. Contributed by @ydobon88 (Fixes #14736).
- With `min_trust` (or `trust.read_policy: filter`), the other names that `search`, `query` and `recall` try no longer come from a page below that level.
