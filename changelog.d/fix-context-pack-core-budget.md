**`context_pack` keeps the core memory block inside `budget_tokens`.**

### Fixed
- With core memory on, `context_pack` put the whole core block in `text` and only subtracted it from what the cards could use: a 3,100-character core gave `budget_used` 854 for `budget_tokens` 100, 300 and 600, while the docs say `text` fits the budget. With a budget, the core block in `text` is now cut to what the budget holds after the pack's envelope, as the session-start hook cuts it: whole core pages in priority order and a line naming how many were left out. The `core` field keeps the whole block.
