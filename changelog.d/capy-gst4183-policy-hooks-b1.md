**With enforcement on, gbrain now gates the outside actions your agent runs through Claude Code, Codex and OpenClaw's own tools, not only gbrain's own.**

### Added
- Pre-tool and post-tool policy hooks (`gbrain hook pre-tool` and `gbrain hook post-tool`) for Claude Code and Codex, and a `before_tool_call` gate in gbrain's OpenClaw plugin. In `enforced` mode a mapped call (a send, spend or publish MCP tool from another server, or `gbrain delete --purge` run in a shell) is refused on deny and asks on an ask rule; Codex, which cannot ask, blocks with a reason that starts with `policy_ask`. A shell prefilter keeps ordinary tool calls from starting gbrain. The hook never says allow, and stays silent in `advisory` and `host` mode.
- A spend the hook lets through is held in the budget before it runs and settled after, so it counts once whether it succeeds, fails or the agent also logs it: `log_action` takes `tool_use_id` and replaces the hook's record.
- `served.json`, the policy snapshot the hooks read when `gbrain serve` is not running, published after every policy change, at serve startup and every five minutes; `gbrain policy show` publishes it too. A hook that cannot trust it asks.
- Doctor check `policy_served_mismatch`: `served.json` against the approved policy.

### Fixed
- Purge approvals bind the soft-delete time to the microsecond; an approval made before this change matches nothing and must be made again.
- An empty enforcement record no longer reads as advisory, a failed budget read asks instead of failing, a malformed approval time never reads as still valid, and an owner's approval is given back when its purge job fails to enqueue.
- A settle retried after its write went pending no longer leaves a stale open-hold key, and the open-hold index is bounded and pruned.

<!-- behavior-change: policy_harness_hooks_gst4183 -->
<!-- behavior-change: purge_approval_microseconds_gst4183 -->
