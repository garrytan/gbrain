**`context_pack` applies `since` to each card's own open threads.**

### Fixed
- `since` filtered the top-level `open_threads`, `text` and the threads' cost in the budget, but each card's `open_threads` came back unfiltered: with `since` the 12th, a card still listed threads of the 1st and the 10th. Each card's threads now pass the same filter.
