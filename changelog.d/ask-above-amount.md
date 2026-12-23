**GBrain asks before it embeds only when it costs more than an amount you choose, $0.50 by default.**

### Changed
- **`gbrain embed --stale` and `features --auto-fix` start without a question** when the estimate is at or below `sync.cost_gate_min_usd`, the setting `gbrain sync` already used. So a scheduled `gbrain embed --stale` now runs without `--yes` when little is waiting. Above the amount, or without a known price, they ask as before. If the run finds more text than it first counted, it asks before it sends anything. `embed --all`, `embed --held` and queued embedding jobs always ask.
- **`doctor --remediate` and `onboard --auto` no longer ask when every step is free.**
- **The question offers "yes, and don't ask again".** That saves `sync.cost_gate_min_usd off`. `0` asks every time. `gbrain onboard --auto` now asks at a terminal instead of refusing.
- **With nobody there to answer, the message names the setting.** `gbrain sync` no longer waits forever at an unattended terminal: after five minutes it stops and changes nothing. In CI or under an agent it saves the pages and leaves the embedding for later.
- `gbrain doctor` no longer warns that a paid run stopped to ask.

### Fixed
- **The estimate for `gbrain embed --stale` counts what it really embeds.** After a change of embedding model it left out everything that has to be embedded again and showed about $0. It also counts saved takes that have no vector yet, and leaves out large pages on hold, which that command skips.
- `gbrain embed` refuses options after `--`. It used to follow some of them without showing what they cost.
- `gbrain onboard --auto` on a brain without a background worker runs its jobs itself instead of waiting for one.

See [when GBrain asks first](docs/operations/spend-controls.md#when-gbrain-asks-first).

<!-- behavior-change: ask_above_amount -->
