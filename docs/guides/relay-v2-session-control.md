# Agent Relay v2 Session Control

GBrain Agent Relay v2 exposes a physically isolated session control server (`POST /relay/v2/mcp` and `GET /relay/v2/sessions/:session_id/events`) backed by a standalone mode-0600 SQLite WAL store (`<GBRAIN_HOME>/relay/relay-v2.sqlite`). It never touches Relay v1 (`src/relay/`, `relay.sqlite`, `/relay/mcp`) or the owner knowledge brain database.

**Say to your agent:** *"Start a local Relay v2 server with the mock driver, launch a session, tail its events, and stop it cleanly."*
**Say to your agent:** *"Check which Relay v2 execution targets are online and list my active coding sessions."*
**Say to your agent:** *"Attach to session `ses_example` in compact mode so I only see completed messages and approvals."*

## Quickstart (Loopback Mock Driver)

```bash
# Terminal 1: start isolated Relay v2 Core on 127.0.0.1:8720 with MockDriver
gbrain relay serve --v2 --mock-driver --json

# Terminal 2: inspect capabilities, start a session, tail compact events, and stop
gbrain relay session capabilities --json
gbrain relay session start --harness mock --prompt "Summarize WAL recovery tests" --json
gbrain relay session tail <session_id> --view compact --json
gbrain relay attach <session_id> --view compact --until-terminal
gbrain relay session stop <session_id> --json
```

When running on a local host (`same_uid_advisory`), Relay v2 prints an advisory notice because same-UID local processes share the OS account; strict approval enforcement requires an `os_isolated` remote target.

## Dual-Era Stateless MCP HTTP (`POST /relay/v2/mcp`)

Relay v2 speaks both MCP Era 1 (`2025-11-25`, `2025-06-18`, `2025-03-26`) and MCP Era 2 (`2026-07-28` GA) on one stateless `POST` endpoint:

- `GET` and `DELETE` return `405 Method Not Allowed` with `Allow: POST`.
- Any browser `Origin` or `Sec-Fetch-*` header returns `403`.
- `Mcp-Session-Id` is rejected with `400`.
- `MCP-Protocol-Version` mismatch with `params._meta['io.modelcontextprotocol/protocolVersion']` returns `400` with JSON-RPC `-32020`; unsupported versions return `-32022` with `error.data: { supported, requested }`.
- Era 2 (`2026-07-28`) adds `server/discover`, removes `initialize` and `ping` (`-32601`), wraps responses with `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`, marks `server/discover` and `tools/list` cacheable (`ttlMs: 300000, cacheScope: "private"`), and advertises `x-mcp-header: "Session-Id"` strictly on the 7 session-scoped tools (`session_status`, `session_tail`, `session_steer`, `session_approve`, `session_stop`, `session_handoff`, `session_artifact`).
- When `Mcp-Param-Session-Id` is supplied on a session-scoped tool, Core verifies it matches `arguments.session_id` (`400` on mismatch); supplying it on the 3 sessionless tools (`session_capabilities`, `session_start`, `session_list`) always returns `400`.

## Dedicated Live-Tail SSE & Long-Poll (`GET /relay/v2/sessions/:session_id/events`)

- Authenticates via Bearer `gbrain_rs_` token or `gbrain-relay-ed25519-v1` signature (empty-body `GET` signs SHA-256 of `""`).
- `Last-Event-ID` takes precedence over `?after_seq=`; every SSE frame carries `id: <seq>`.
- `?view=compact` suppresses raw `message.delta` frames and emits synthetic `message.in_progress` frames (`synthetic: true, upsert: true`) keyed by `item_id` so clients replace text in place when `message.complete` arrives.
- `?mode=poll&wait_ms=5000` (or `Accept: application/json`) provides a bounded long-poll JSON fallback.
- Revoking a grant terminates its active SSE streams promptly with `event: revoked` via in-process wake and `PRAGMA data_version` cross-process detection.
- Every event and artifact read is re-scanned through `relayV2Sanitize()` before leaving the server. The scan blocks what belongs to the relay's host: GBrain's own tokens, webhook secrets and relay keys, the TLS key it serves with, the logins of the worker's gateways, the keys and logins in GBrain's own files in `~/.gbrain` (its settings, `.env` and `env`, connected services, cached tokens and key files; a changed file is read again within two seconds), the values of its secret environment variables, and its credential paths. Other text passes as written, also when it is shaped like a key; a session belongs to the owner, and so does what it prints. Peer mail and git handoffs still refuse text shaped like a key.

## Single-Port Coexistence (`--surface both`)

To host Relay v1 (`POST /relay/mcp`) and Relay v2 (`POST /relay/v2/mcp`, `GET /relay/v2/sessions/:id/events`, `POST /relay/v2/worker/*`) on one port without leaking state, tokens, or body caps across surfaces, pass an explicit `--host <ip>` (use `--worker-uds`, `--worker-socket <path>`, and `--worker-secret-path <path>` for V2's local UDS listener so V1's `--socket`/`--secret-path` stay separate):

```bash
gbrain relay canary --v2 --host 127.0.0.1 --port 8720 --json
gbrain relay serve --surface both --host 127.0.0.1 --port 8720 --with-local-worker --json
```

`--surface both` refuses ambiguous implicit host defaults, rejects `--behind-serve` and `--funnel` (Relay v1 forbids proxied internet exposure; run `--surface v2` separately for proxied listeners), and enforces `/relay/mcp`'s strict 32,768-byte pre-auth body cap before reading `req.body`.

## Security & Isolation Invariants

- **Separate tokens:** Relay v2 accepts only `gbrain_rs_` Bearer tokens and registered Ed25519 grants; Relay v1 `gbrain_rl_` tokens always receive `401`.
- **Session-bound observer grants:** Grants with `bound_session_id` see only that session and receive `session_not_found` for any other `session_id`.
- **Explicit approval scope:** `session_approve` requires explicit `session:approve` scope on an unbound non-agent grant and verifies RFC 8785 JCS `canonical_action_sha256` once-only; `pending_approvals` exposes the domain-separated `canonical_action` envelope alongside `canonical_action_sha256` for independent verification.
- **Non-loopback canary gate:** Starting on any non-loopback listener or with `--require-canary` requires a fresh passing `gbrain relay canary --v2` receipt matching the active release digest and listener configuration.

## Worker Wire RPC, Four Fences, Non-Persistent Quarantine & ACP Worker Daemon

Agent Relay v2 executes real coding harnesses through an isolated worker daemon communicating with Core over either a local mode-0600 Unix-domain socket (default) or remote HTTPS/Tailnet via `POST /relay/v2/worker/*`:

```bash
# Allowlist a local workspace repository in mode-0600 worker-v2.config.json
gbrain relay worker repo add my-app /path/to/my-app

# Probe available ACP harnesses (claude-code, codex, gemini-cli, antigravity, opencode, hermes, openclaw)
gbrain relay worker probe --json

# Option A: run Core and the local UDS worker together (or enable UDS only with --worker-uds)
gbrain relay serve --v2 --with-local-worker --json

# Option B: run the worker daemon separately (local UDS or remote Core via Ed25519 or --token-file)
gbrain relay worker start --json
gbrain relay worker start --core-url https://core.ts.net:8720 --grant-id <id> --key-file ~/.gbrain/relay/worker.key --audience https://core.ts.net:8720
gbrain relay worker start --core-url https://core.ts.net:8720 --token-file ~/.gbrain/relay/worker-v2.secret
```

- **Where a session runs:** a worker starts the harness in the root of the registered checkout, on the branch that checkout has. `session_start` with `workspace.branch`, `workspace.rel_subdir` or `workspace.worktree` (`--branch`, `--rel-subdir`) on such a target is refused with `target_capability_unsupported`, names the options, and starts nothing. Register the folder or worktree you want with `gbrain relay worker repo add <handle> <path>` and pass that handle.
- **Four route-specific transactional fences (A/B/C/D):**
  - **Fence A** (`/register`, `/pull`) verifies active `role='worker'` grant, `bound_target_id`, `worker_trust_tier`, `allowed_harnesses`, and `worker_incarnation_id`. Incarnation replacement cancels pending prior-incarnation approvals while preserving already-resolved approvals' `status`/`resolved_at` (invalidating queued deliveries), marks leased `start|steer|resume` commands `outcome_unknown`, and moves interrupted active sessions into `reconciling`.
  - **Fence B** (`/events`, `/approvals`, `/artifacts`, active `/heartbeat`, and `/ack` for `start|resume|steer|approve|handoff_export`) verifies `lease_owner_target_id`, `lease_epoch`, non-expired `lease_expires_at`, `stop_requested_at IS NULL`, and valid command attempt token.
  - **Fence C** (`/artifacts/read`, destination `/heartbeat`, and `/ack` for `handoff_stage|handoff_activate|handoff_abort`) binds destination workers strictly to `(to_target_id, to_epoch)` and the handoff's referenced artifacts, atomically flips leases on `handoff_stage`, and allows late idempotent `handoff_activate` close on `failed_uncertain` only with the matching `expected_activation_receipt_id`.
  - **Fence D** (`/ack` for `stop|reconcile`) permits `stopping -> cancelled` confirmation and expired-lease `reconcile` recovery with atomic `lease_expires_at` renewal.
- **Non-persistent artifact quarantine:** Incoming `/worker/artifacts` parts stage only in bounded process memory (`<= 2 MiB`/object, `<= 8 MiB`/grant, `<= 32 MiB` global, 120s reaper). Rejected secret-bearing artifacts return `422 relay_secret_blocked` and write zero bytes to `relay-v2.sqlite` and zero bytes to its WAL.
- **Universal ACP stdio driver (7 harnesses):** Supports `claude-code`, `codex`, `gemini-cli`, `antigravity`, `opencode`, `hermes`, and `openclaw` using stable ACP v1 by default (opt-in pinned ACP v2 via `--experimental-acp-v2`). Child processes receive a strict allowlist environment (`buildCleanHarnessEnv`), streaming 16 KiB hold-back redaction, and honest ACP v1 steer semantics (queued prompts wait in Core until `idle`; unrelated `session/update` traffic is never reported as `applied`).
- **Long turns:** with the ACP, Claude and Codex drivers a turn has no limit on its total length. A turn is only cancelled as hung after 30 minutes without a line of output from the harness; every line it writes on its output stream (not stderr) starts that count again. A follow-up message to Codex has no such limit. An agent that loops while it keeps writing is not stopped by this: use `gbrain relay session stop <session_id>`.
- **Interrupting a turn:** `gbrain relay session stop <session_id> --mode interrupt_turn` stops only the current turn, and `gbrain relay session steer <session_id> --mode interrupt_and_steer --text "..."` stops it and sends a new message. The session stays open in both cases. With Claude, Codex and ACP agents a session reads `completed` only if its last turn finished. If the agent ends after a turn that was cancelled, interrupted or cut off, the session reads `failed` with `error_code: turn_unfinished` and a non-zero `exit_code`; `agent_exit_code` holds what the process itself returned. A session you stop reads `cancelled`.
- **Wall-clock self-fence:** Workers heartbeat every 5s and self-fence synchronously at 20s wall-clock elapsed (strictly under Core's 30s lease TTL), killing the child process group before emitting another stdout byte upon `SIGCONT` or host wake while tolerating brief Wi-Fi jitter.
- **Local UDS hardening:** Resolves `<= 96`-byte UTF-8 socket paths (falling back to `$TMPDIR/gbrain-<uid>/` or `$XDG_RUNTIME_DIR/gbrain-<uid>/`), verifies mode-0700 parent directories with `O_NOFOLLOW` + `fstatSync`, binds mode-0600 sockets, and keeps `worker-v2.secret` and `worker-v2.config.json` mode-0600.

## Native Harness Drivers (`ClaudeCliDriver` & `CodexAppServerDriver`)

Alongside the 7 universal ACP stdio drivers, the worker daemon wires two zero-dependency native drivers through `RelayV2DriverRegistry`:

- **Zero-dep `ClaudeCliDriver` (`claude-cli`):** Requires `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (since supervisor `CLAUDE_CONFIG_DIR` isolates local OAuth configs). Runs `claude -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages --setting-sources user --strict-mcp-config --settings <readonly-hooks> --session-id <uuid>` with `CLAUDE_CONFIG_DIR` locked to mode 0500 (symlinking a durable workspace `projects/` directory for `--resume <uuid>`) so repo-local `.claude/settings.local.json` allow-rules and hooks cannot bypass approval mediation. Mediates `PreToolUse` and `Elicitation` callbacks via `gbrain relay hook-bridge` over a mode-0600 AF_UNIX bridge with `once`-only `canonical_action_sha256` verification and unified `expires_at` deadlines while honestly advertising `can_enforce_approvals: false` until real-runtime proof passes. Passing `--claude-bare` registers `claude-cli:bare` (API-key headless only, explicitly advertising `supports_approvals: false, can_enforce_approvals: false, supports_native_resume: false`).
- **Flag-gated `CodexAppServerDriver` (`codex-app-server`):** Disabled by default; enable with `--enable-codex-app-server` (and optional `--codex-schema-hash <sha256>`). Uses `stdio://` or verified mode-0600 local `unix://` only (never WebSocket transports or removed `codex mcp-server`), verifies `codex app-server generate-json-schema` SHA-256 before startup, maps Relay `approval_policy` onto Codex's `approvalPolicy` enum, retains `item/started` file-change proposals (failing closed when unmatched), encodes turn-scoped `permissions` grant responses, supports proven mid-turn `turn/steer(expectedTurnId)` (`steer_now` returns `turn_already_ended` without starting a new turn while `auto` reports `started_new_turn`), enforces unified local/Core `expires_at` deadlines, and deduplicates reconnect approvals while rejecting mutated replays with `approval_conflict`. Existing ACP-only worker grants (`worker_allowed_drivers`) continue registering their permitted subset cleanly without widening grants.

## Ecosystem Gateway Drivers (`opencode-v2`, `hermes-gateway`, `openclaw-gateway`)

Opt-in ecosystem drivers connect to local or tailnet agent servers over a shared zero-dependency HTTP/SSE/RFC 6455 WebSocket transport (`src/relay-session/drivers/gateway-transport.ts`) guarded by `net-guard-v2` with connect-time IP pinning, D1 loopback/tailnet posture (cleartext restricted to loopback; TLS required for tailnet; metadata and public IPs denied unless explicitly allowlisted), and protected `GBRAIN_RELAY_V2_*` environment keys. Unconfigured workers leave all three drivers hidden so existing ACP and native driver behavior is unchanged.

- **OpenCode V2 HTTP+SSE (`opencode-v2`):** Configure via `--opencode-v2-url`, `GBRAIN_RELAY_V2_OPENCODE_URL`, or `ecosystem_drivers.opencode_v2` in mode-0600 `worker-v2.config.json` (optional HTTP Basic Auth via `--opencode-v2-username`, `--opencode-v2-password-file`, or `GBRAIN_RELAY_V2_OPENCODE_PASSWORD_PATH`). Probes `GET /api/info` and fails closed with `relay_driver_version_incompatible` against OpenCode V1 endpoints (404, HTML SPA fallback, or semver `< 2`), distinguishes `401` auth errors, supports SSE streaming, `/interrupt?resume=true` (`interrupt_and_steer`) and `/interrupt?resume=false` (`interrupt_turn`), sanitized diff snapshots, and honest ACP approval fallback (`supports_approvals: false`).
- **Hermes Gateway WebSocket (`hermes-gateway`):** Configure via `--hermes-gateway-url` (with optional `--hermes-gateway-token-file` or `--hermes-attach-cli`), `GBRAIN_RELAY_V2_HERMES_GATEWAY_URL`, or `ecosystem_drivers.hermes_gateway`. Speaks JSON-RPC 2.0 over `hermes-gateway-v1`, supports idempotent `session.create` (`request_id`), scrubs child environments when invoking `hermes attach` for tickets, mediates form-only elicitations (explicitly declining URL-mode elicitations), enforces once-only domain-separated RFC 8785 JCS `canonical_action_sha256` approvals with `approval_conflict` detection on mutated replays, and advertises `can_enforce_approvals: false`.
- **OpenClaw Gateway WebSocket v4 (`openclaw-gateway`):** Configure via `--openclaw-gateway-url` (with optional `--openclaw-gateway-token-file` and `--openclaw-device-key-file`), `GBRAIN_RELAY_V2_OPENCLAW_GATEWAY_URL`, or `ecosystem_drivers.openclaw_gateway`. Completes the v4 `connect.challenge` Ed25519 device signature and operator role/scope handshake (refusing non-v4 gateways with `relay_driver_version_incompatible`), strips internal context envelopes before 16 KiB hold-back sanitization, hydrates truncated history and replies via `chat.message.get` up to a hard 64 KiB UTF-8 codepoint-safe cap, supports proven mid-turn `chat.steerNow` and `chat.abort`, reports ambiguous disconnects as `outcome_unknown` for server reconciliation, and enforces once-only domain-separated `canonical_action_sha256` approval resolution.

## Quiescence-First Handoff (`patch_bundle` & `git_ref`)

`relay_session_handoff` moves a session from a source worker (`Src`) to a destination worker (`Dst`) without mutating `Src`'s checkout or leaking secrets:

- **Preflight before quiesce:** Before stopping `Src`'s child process, `handoff_export` verifies the git workspace, checks upstream reachability for `git_ref` (failing with `git_upstream_missing` while `Src` remains alive), refuses dirty binary files (`handoff_binary_unsupported`), rejects sensitive config files (`.env`, `*.pem`, `*.key`, etc.) unless `--allow-sensitive-config-files` is explicitly set, and scans both staged/working-tree/untracked files AND every newly-disclosed commit/blob against `git ls-remote` before pushing the handoff ref.
- **Two transfer modes:** `patch_bundle` transfers a bounded JSON bundle containing base OID, merge-preserving `git bundle` (when unpushed commits exist), and staged/unstaged/untracked state via in-memory artifact quarantine; `git_ref` creates a non-mutating snapshot commit via a temporary `GIT_INDEX_FILE` (leaving `Src`'s `HEAD`, index, and working tree untouched) and pushes a single ref `refs/gbrain-handoff/<handoff_id>` to an operator-configured `--push-remote <name>[=<url>]` with `-c protocol.file.allow=never` and `-c core.hooksPath=/dev/null`.
- **Isolated staging & activation:** `Dst` needs the workspace's repo registered under the same handle for every transfer mode, `transcript_only` included. It stages into an isolated standalone `.git` worktree under `<GBRAIN_HOME>/relay-worktrees/<session_id>/` with a mode-0600 owner marker, runs zero git hooks, deletes the temporary remote ref with exact-OID `--force-with-lease`, and activates the target driver only after `handoff_activate` succeeds.
- **Earlier work stays:** when a session returns to a machine it was on before, its earlier worktree is left as it is and the new one is made beside it as `<session_id>.epoch-<n>`. A failed or aborted stage removes only the folder it made. GBrain never deletes a worktree a session has worked in; delete the old ones yourself when you no longer need them.
- **Fault safety:** Stage failures roll back cleanly to `idle` on `Src` (`handoff_abort` + lazy `resume` on the next steer). The session continues, and is handed on again, from the folder it was working in: its own worktree if a handoff brought it to `Src`. If that worktree or its record is gone, both are refused with `session_worktree_missing` instead of using the registered checkout; `transcript_only` still works. A lost `handoff_activate` ACK transitions the handoff to `failed_uncertain` (blocking plain heartbeats and `force_resume_from_reconcile`) until a command-bound receipt reconciles the outcome. Lid-closed offline `Src` sessions require an explicit `allow_unverified_fork: true` after reconciling.

## Hardened SSRF Guard, Standard Webhooks v1.0.0 & Direct Tailnet WhoIs

- **Hardened outbound SSRF guard (`src/relay-session/net-guard-v2.ts`, a re-export of the shared `src/core/net-guard.ts`):** Rejects credentials, backslashes, non-standard ports, and special/private/transition IPv4/IPv6 ranges (loopback, RFC1918, CGNAT, link-local, metadata `169.254.169.254`, IPv4-mapped/compatible, NAT64, 6to4, Teredo, multicast, reserved) plus live local interface IPs. Performs single-DNS-resolution connect-time IP pinning over raw TCP/TLS (`socket.remoteAddress === pinnedIp` and `tls.authorized === true` checked before writing bytes), refuses mixed allow/deny DNS responses, disables redirects by default, and supports explicit operator opt-in via `--webhook-allow-cidr <cidr>` (metadata IPs stay denied even under opt-in).
- **Standard Webhooks v1.0.0 & CLI:** Manage subscriptions with `gbrain relay webhook <create|list|pause|resume|delete|deliveries|replay>` (`create` accepts `--out-secret-file <path>` written mode-0600; secrets are never printed in plain lists and are injected as sanitizer redaction needles). Deliveries are enqueued transactionally inside event/approval/handoff commits, signed with `whsec_` HMAC-SHA256 (`webhook-id`, `webhook-timestamp`, `webhook-signature`), gated on live grant/RBAC validity right before outbound send (dropping revoked grants immediately without HTTP calls), retried with bounded exponential backoff into DLQ, and replayable on demand. After ten consecutive failures the subscription pauses (`paused_circuit_open`): events that happen meanwhile are still recorded, and land in the DLQ for `replay`.
- **Direct Tailnet WhoIs (`src/relay-session/tailnet-whois.ts`):** Verifies direct Tailscale peer identity against the local `tailscaled` Unix domain socket (`--tailnet-whois-socket`) with pre- and post-LocalAPI self-IP refusal. Explicitly refuses proxied ingress (`--behind-serve` / `--funnel`) so Tailnet identity is bound strictly to direct peer sockets on the `tailnet` listener route class.
- **Peer Mailbox (`/relay/v2/mailbox/*`):** Layer symmetric, message-only peer messaging onto the same isolated Relay v2 store using disjoint `role: "peer"` grants, explicit directed routes, optional `e2ee_v1` encryption, real-time SSE wakeups, and metadata-only Standard Webhooks. See [Agent Relay v2 Peer Mailbox](relay-v2-peer-mailbox.md).

