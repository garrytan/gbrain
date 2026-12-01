**Turning shadow mode off no longer loses a write that was picked for comparison and was still being read back.**

### Fixed
- Switching shadow mode off now waits, for at most two seconds, for the picked writes that are still in flight before the helper's input closes, the same wait a normal close uses. Before, a write picked just before the switch could end up in no tally.
- A picked write inside an open database transaction is waited for as well. If the transaction is still open at the two second bound, the write is recorded once as lost with the reason `readback_abandoned`, in batches of at most 10,000.
- While a switch-off waits, a write the recorder cannot record is still counted as owed, and sends stay refused.
- The shadow-follow Postgres lane now runs the shadow write-compare end-to-end file, which never ran in CI before.
