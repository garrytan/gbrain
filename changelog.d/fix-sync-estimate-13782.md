**`gbrain sync` no longer says $0.00 before it embeds new notes.**

### Fixed
- The cost estimate left out changed notes in two cases: when the source is a folder inside a repository, and when the notes arrive with the run's own pull. So a big sync went ahead without asking. Now it counts them, and a sync above `sync.cost_gate_min_usd` ($0.50 by default) asks first. Without a terminal it imports the notes and leaves the embedding for later. `gbrain sync --dry-run` shows the corrected estimate too (#13782).
- A note whose new text isn't on disk yet is estimated from its size, at 4 bytes a token.

<!-- behavior-change: sync_estimate_13782 -->
