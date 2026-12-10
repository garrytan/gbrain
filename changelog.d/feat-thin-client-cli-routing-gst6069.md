<!-- behavior-change: thin_client_cli_routing_gst6069 -->
**Thin-client CLI installs can now run waiting digests, open-loop management, partial page edits, capability probes, formatted take searches, and query or token-budgeted recall directly over remote MCP without a local database.**

### Added
- Exposed `gbrain edit <slug> --expected-revision <rev>` with inline `--edits`/`--section` and JSON-decoded `--edits-file`/`--section-file` (including `-` for stdin and relative paths resolved via `resolveCallerPath`), pre-RPC target validation, automatic `request_id` minting, write-wait replay, and exit-10 pending receipts; also wired `gbrain query --image` through `resolveCallerPath`.
- Exposed `gbrain capabilities [--ops a,b] [--json]` through the shared operation CLI and thin-client router.
- Extracted a pure engine-free human formatter in `src/commands/takes-format.ts` shared by local and thin-client `gbrain takes search`.

### Fixed
- Routed `gbrain waiting` over remote `open_loops` without sending the local `ALL_SOURCES` sentinel, added deterministic client-side rendering for redacted payloads that omit `text`, and updated stale-data refusal hints on thin clients to direct host-side `gbrain sync`.
- Routed `gbrain loops` (`list`, `show`, `done`, `drop`, and scoped `mute`/`unmute`) engine-free over remote MCP while refusing `loops drop sender` and sourceless `loops mute`/`unmute` with Agent Operator v1 `requires_local_engine` envelopes.
- Rejected unsupported `--who`, `--holder`, and `--semantic` flags on thin-client `gbrain takes search` with clear usage errors instead of silently ignoring or downgrading them.
- Removed the thin-client `recallNeedsLocalEngine` cliff so `gbrain recall --query` and `--budget-tokens` forward unchanged to remote `recall` without manufacturing `budget_policy`.
