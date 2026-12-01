**`gbrain policy setup --harness claude-code|codex|openclaw` turns on enforcement for one harness in one command, and Codex can now run a call the policy asks about once you approve it.**

### Added
- `gbrain policy setup --harness <h>` keeps or applies the owner policy, installs the Claude Code or Codex policy hooks (for OpenClaw, checks the plugin), turns enforcement on with one code and publishes `served.json`. A rerun keeps what is done and finishes the rest, and it exits 1 until the harness is protected.
- `gbrain policy test <tool> --input <json>` prints what the hook would answer for one call, with `gbrain serve` and from `served.json`, without holding or approving anything.
- Codex approvals: a call the policy asks about is blocked with a one-time approval request. After `gbrain policy approve <id>`, the same call retried once in the same session runs; a second retry asks again.
- Doctor check `policy_hook_missing`: with enforcement on, it warns when Claude Code or Codex on this machine has no policy hook (`policy_hook_missing`) or has not run it for 7 days (`policy_hook_silent`). `gbrain policy status` lists the hooks in `enforced_by`.
- Thin clients keep their policy copy current. The new `policy_snapshot` op returns the snapshot limited to the scopes the caller may read, and the hooks fetch it in the background at most every 15 minutes.

### Fixed
- `GBRAIN_HOOKS=0` turns off gbrain's memory hooks but no longer the policy hook.
- A `served.json` copy more than a day old now makes the hook ask in every mode, so a machine whose copy said "not enforced" no longer stays silent after enforcement was turned on elsewhere.
- A tool input over 64 KB is sent to serve cut and marked truncated instead of being refused, so padding a call no longer keeps it out of the budget. A cut spend whose amount was dropped, or a cut call that more than one tool-map entry covers, asks.
- A post-tool hook that cannot reach `gbrain serve` is kept on disk and settled when serve is back, so a spend is no longer dropped after its hold expires.
- A spend the hook asks about is held for 15 minutes while the prompt waits, so parallel calls cannot pass the budget.
- The purge matcher sees a purge split by a line continuation, inside `$( )`, backticks, braces or parentheses, or with a separator inside a quoted argument.
- Request ids that start with `hook` are now the policy hook's alone; `log_action` refuses them from anyone else.
- OpenClaw: a dispatched `server:tool` call is checked as `mcp__server__tool`, so the shipped MCP rules see it.
- One-time approval records older than 7 days are pruned, and finding the latest request for a call reads one index entry instead of scanning.

<!-- behavior-change: policy_hooks_kill_switch_gst4183 -->
<!-- behavior-change: policy_setup_harness_gst4183 -->
