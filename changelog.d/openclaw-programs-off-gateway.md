**GBrain's OpenClaw plugins no longer stop the whole gateway each time a tool call is checked against your agent policy.**

### Fixed
- Every tool call covered by an agent policy rule started gbrain twice from OpenClaw's gateway process. Each start stopped all agents while the gateway's memory was mapped for the new process: about 160 ms with 5 GB in use. The skill plugin now starts gbrain through OpenClaw's own helper process, for these checks, its hourly version check and its index refresh. Decisions are unchanged: a gbrain that fails or is too slow still blocks the call, and an OpenClaw version without the helper starts gbrain the old way.
- The policy file is read again only when it changed, not on every tool call.
- The `@gbrain` plugin from OpenClaw's plugin list starts its version check, install, brain creation and calls through another program's brain the same way. Its one long-running `gbrain serve` still starts from the gateway, because OpenClaw offers no other way for a program that keeps running.
- `gbrain doctor` names gateways that still run the older plugin code, and the command that updates them.

<!-- behavior-change: openclaw_tool_calls_do_not_stop_gateway -->
