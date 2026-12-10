<!-- behavior-change: remote_capabilities_v1_refusals_gst6066 -->
**Remote capability discovery now matches exact HTTP callability across OAuth and legacy tokens, host-only thin-client commands emit structured Agent Operator v1 refusals, and thin clients route single-job control and read-only remote pings safely.**

### Added
- Unified the pre-advertisement callable-operations filter across HTTP `tools/list`, `whoami`, `gbrain://capabilities`, and `sharedSkillToolAccess` so `cliOnly` operations are excluded, attested-actor narrowing matches dispatch, and hidden-but-callable operations stay in `available_operations`.
- Populated `available_operations`, `shared_skills`, `surface`, and `direct_write` on legacy bearer `whoami` responses to match OAuth `whoami`.
- Routed `gbrain jobs submit`, `gbrain jobs cancel <id>`, and `gbrain jobs retry <id>` over thin-client MCP with explicit `--dry-run` zero-write support, `--follow` polling via `wait_job`, and upfront refusals for host-only flags and bulk selectors.

### Fixed
- Emitted structured Agent Operator v1 `requires_local_engine` refusals (`fix.actor = "host_admin"`, `fix.next = "tell_user_to_run"`) for host-only thin-client commands including `google`, `init` (including `--migrate-only` and hard-refusing `--force` inside harness launcher roots), `agent register`, `mcp`, `sync`, and `extraction-review`.
- Clamped remote `submit_job` calls to the `default` queue and non-urgent priority `10` so remote admins cannot target unserviced queues or preempt host priority-0 maintenance, while keeping `REMOTE_JOB_NAMES` scoped to `sync`, `import`, `lint`, and `lint-fix`.
- Changed default `gbrain remote ping` to a lightweight read-only `whoami` probe that succeeds on read-only grants and repo-less brains, with `--sync` opting into a remote `sync` job.
