<!-- public-surface: no-behavior-change: additive relay worker subcommand and serve flags; existing v1 and v2 relay commands and flags unchanged -->
**Add Agent Relay v2 Worker Wire RPC with four transactional fences, non-persistent artifact quarantine, lease and handoff sweeper, universal ACP stdio driver for seven harnesses, and local or remote worker daemon CLI.**

### Added
- Add `POST /relay/v2/worker/*` endpoints with four route-specific transactional fences (A/B/C/D), non-persistent in-memory artifact quarantine that writes zero SQLite and zero WAL bytes on rejected secret artifacts, and background lease, command, approval, and handoff sweeper.
- Add universal ACP stdio driver (`AcpStdioSession`) covering `claude-code`, `codex`, `gemini-cli`, `antigravity`, `opencode`, `hermes`, and `openclaw` with stable ACP v1 default, opt-in pinned ACP v2, strict allowlist child environment, 16 KiB streaming hold-back redaction, and honest ACP v1 steer semantics.
- Add `gbrain relay worker start|probe|repo` commands (including `--audience` and `--token-file`), `--with-local-worker`, `--worker-uds`, `--worker-socket`, `--worker-secret-path`, and `--experimental-acp-v2` serve flags, mode-0600 local UDS transport with 96-byte path fallback, and 20-second wall-clock self-fencing.
