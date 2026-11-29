**A clean `gbrain serve` restart no longer hands its writes to autopilot or another resident process, a paused autopilot never takes them over, and a consumer that collides with an upgrade's schema migration waits instead of reporting deadlocks.**

### Fixed
- When the host's `serve` stops cleanly (an upgrade or a supervisor restart), the other resident processes on the host (autopilot, the jobs worker, sync, the MCP server) keep deferring for 30 s and hand over to the restarted `serve` with no promotion. Before, the first probe after the stop promoted one of them to a full consumer, which then drained back once the new `serve` came up. A crashed owner is handled as before.
- While the operator's autopilot pause is on (`gbrain autopilot pause`, or the migration hold), autopilot and the jobs worker never promote themselves to the host's write consumer; they claim nothing until the pause clears.
- A consumer statement that waits on another process's schema migration (the first process of a new version replays the schema under the schema migration lock) is no longer reported as a consumer error. Its idle probe used to miss its deadline or lose a Postgres deadlock (`40P01`), and the forced full pass that followed queued `expired_claims` behind the same locks. Now it logs `reason=schema_migration` once and backs off until the migration commits; the same deadlock against a session that is not migrating is still reported.

<!-- behavior-change: consumer_restart_grace_gst4230 -->
