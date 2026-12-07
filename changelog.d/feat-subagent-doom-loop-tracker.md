**Added a crash-persistent 10-call sliding-window doom-loop breaker for background subagent jobs across both the direct Anthropic and gateway tool loops.**

### Added
- Added `DoomLoopTracker` in `src/core/minions/doom-loop.ts` with default thresholds of 3 identical repeats to warn and 5 identical repeats to stop inside a 10-call sliding window (repeating errors, exhausted read-budget summaries, and unchanged reads hard-stop at 5; identical successful writes nudge at 3 without hard-stopping; any changed outcome resets that target's counter while preserving the 10-call clock).
- Added operator configuration keys `agent.doom_loop.enabled`, `agent.doom_loop.window`, `agent.doom_loop.warn`, and `agent.doom_loop.stop` with strict integer bounds validation, a remote authority clamp preventing `submit_agent` jobs from disabling or loosening operator thresholds, and a frozen config snapshot in the seed message so mid-job config edits never change replay outcomes.
- Added durable crash-replay recovery across both the direct Anthropic and gateway paths using an ordered replay reducer over persisted `subagent_messages` and `subagent_tool_executions` plus a server-owned `gbrain_doom_loop_stop` terminal marker written atomically with the closing user turn, preventing skipped suffix calls from running after a crash and preventing extra provider calls after a stop.
- Added wire-surviving loop warnings inside triggering `tool_result` blocks on both Anthropic Direct and gateway `toModelMessages()` payloads while keeping `subagent_tool_executions` rows raw, and added non-identifying `doom_loop_warn` and `doom_loop_stop` heartbeat audit events with unregistered tool names sanitized to `unknown`.

<!-- behavior-change: subagent_doom_loop_tracker_gst5462 -->
