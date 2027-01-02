# Standalone MCP Relay Surface (`gbrain relay`)

The standalone `gbrain relay` surface (`surface: "relay"`, `POST /relay/mcp`) lets constrained child or companion devices exchange structured workflow intents with a parent harness without ever touching the owner's `BrainEngine`, `/mcp`, or `/oauth/*` endpoints.

**Say to your agent:** *"Start the isolated GBrain MCP relay on my home Wi-Fi, mint a token for Leo's tablet, and verify isolation with the release-SHA canary."*

**Say to your agent:** *"Run the OpenClaw relay listener against my local GHome triage directory so parent approvals reconcile automatically."*

**Say to your agent:** *"Refresh and Ed25519-sign the YouTube watch catalog for child profile leo so the tablet needs no YouTube API key."*

## Security & Isolation Architecture

- **Zero BrainEngine or Rust coupling:** `gbrain relay` is a `pre-connect` command backed by its own mode-`0600` `bun:sqlite` WAL database (`~/.gbrain/relay/relay.sqlite`, configurable via `GBRAIN_RELAY_DB_PATH` or optional `GBRAIN_RELAY_POSTGRES_URL`). It never imports `BrainEngine`, `src/core/operations.ts`, or `MCP_SURFACES`.
- **Disjoint 6-tool surface:** Only `POST /relay/mcp` responds on the relay listener, exposing exactly `relay_capabilities`, `relay_send`, `relay_poll`, `relay_history`, `relay_result`, and `relay_cancel` matching `docs/contracts/bobochang-relay-v1.schema.json`. Unknown methods (`resources/*`, `prompts/*`, `completion/*`) return JSON-RPC `-32601`; `whoami` and owner tools return `-32602`.
- **Transport fencing:** Rejects browser `Origin` and browser Fetch Metadata headers (`403`, while permitting stock Node 24 `fetch` standalone `Sec-Fetch-Mode: cors` with no `Origin` or other `Sec-Fetch-*` headers), validates `Host` against bound addresses, forbids `Mcp-Session-Id` (`400`), enforces `Accept: application/json, text/event-stream` (`406`), caps request bodies at `32768` bytes (header and streaming byte counter), and applies pre-auth and per-token rate limits.
- **Token-derived identity:** Distinct bearer tokens (`gbrain_rl_...`) are minted per `(device_id, child_id)`, stored as SHA-256 hashes, verified in constant time, and derive `caller_id` and `child_id` server-side on every tool call. Cross-child reads, cancels, and replies return a uniform authorization error.
- **Unix-socket upstream control plane:** Upstream adapters connect over a mode-`0600` Unix domain socket inside a mode-`0700` directory (`~/.gbrain/relay/upstream.sock`) authenticated by a mode-`0600` 32-byte shared secret. The LAN HTTP listener never exposes upstream endpoints.
- **Fail-closed secret masking:** Inbound and outbound payloads pass through an iterative secret, URL-credential, environment-needle, and host-path scanner that rejects matches fail-closed without echoing previews.

## Quickstart

```bash
# 1. Mint per-device tokens for each child profile
gbrain relay token mint --device ipad-leo --child leo --role kid_agent
gbrain relay token mint --device ipad-maya --child maya --role kid_agent

# 2. Run the release-SHA isolation canary for the deployment config (unlocks bobochang.ask_dad.note.v1 on pass)
gbrain relay canary

# 3. Start the isolated LAN relay listener (uses the same default home-network host and port 8719;
#    pass identical --host/--port/--allow-public-bind flags to canary, serve, and status when customizing)
gbrain relay serve

# 4. Run the deterministic non-LLM OpenClaw / GHome triage listener + resolved.json reconciler
#    (add --policy-file <path> to enable deterministic schedule/chore/rewards/games policy responses)
gbrain relay listen --harness openclaw --ghome-dir ~/.gbrain/relay/ghome

# 5. Refresh and Ed25519-sign a child watch catalog (set GBRAIN_RELAY_YOUTUBE_API_KEY when using --require-mfk or --min-duration)
gbrain relay catalog-refresh \
  --child leo \
  --age-band 6-8 \
  --channels UCaaaaaaaaaaaaaaaaaaaaaa \
  --daily-limit 45
```

**Tokens and the canary run out.** A device token lasts 30 days (`--ttl-days <n>`, up to 366).

- **After that,** the relay still takes a safety alert (`bobochang.crisis.alert.v1`) from the device, up to 20 an hour, and hands it to the parent. Everything else gets a `401`, which only the device sees.
- **Where you see it:** `gbrain doctor` (`relay_parent_cards`) warns during the last 7 days and fails once the token has expired. `gbrain relay token list` shows `expired` and the date.
- **What to do:** mint a new token with the same `--device` and `--child` and put it on the device. The check clears once the device has used it; then revoke the old token (`gbrain relay token revoke <token_id>`). Revoke the token of a device you no longer use or have lost, too: a revoked token can't send anything, not even an alert.
- **The canary pass** lasts 24 hours, for the relay code and settings it ran on. After that `bobochang.ask_dad.note.v1` is off until `gbrain relay canary` passes again; `gbrain relay status` shows `canary_valid`.

## GHome `resolved.json` Reconciliation & Undo Window

`gbrain relay listen` routes parent-approval intents (`youtube.channel_request`, `chore.checkin`, `reward.redeem`, `watch_digest.submit`, `crisis.alert`, and inert plain-text `ask_dad.note`) into `binary_decision` triage cards tagged `untrusted_external: true` with server-minted `queue_id: "bobochang:<op_id>"`.

When you pass `--openclaw-bin <program>`, a card counts as delivered only once that program exits 0:

- **Failed hand-off:** the message stays `dispatched` and the card is handed over again about every minute until the program takes it, the child cancels it, or it expires (7 days by default). A safety alert doesn't expire while it waits: it stays saved until it is handed over or cancelled, and the parent then has at least 7 days to answer it. The one exception is the audit card of an instant video approval: if it can't be handed over, the video is refused.
- **Full disk:** a card that was saved before is handed over as it is, with its older answer time, as long as the relay can still write to its own database. That one is on the same disk by default, so on a new relay the card can still wait until there is space. A card that was never saved always waits.
- **Slow program:** the listener waits 2 seconds, then goes on with other messages while the program finishes. A late exit 0 still counts, so the card is sent once. A program still running after 2 minutes is stopped and the card is tried again. If it had already shown the card, or the listener itself was killed during the hand-off, the parent can get that card twice, with the same file name and `op_id`.
- **Safety alerts first:** `crisis.alert` cards go ahead of every other card, and hung programs for other cards never hold them up. Alerts that keep failing don't hold up other requests either: they take turns with the other cards, and requests that need no parent don't wait for cards. The next program starts once the last has ended or has taken 2 seconds.
- **Undelivered cards:** `gbrain doctor` fails `relay_parent_cards` when a safety alert has waited more than 5 minutes or never arrived, and warns about other cards that never arrived in the last 7 days. The child's device sees such a message as `expired`; nothing else tells the parent.

Because parent triage supports a 10-minute undo window (`undoable_until`) and non-fatal sync callbacks:

- Resolutions observed inside `undoable_until` stay `awaiting_parent` until the undo window expires and a fresh read confirms the decision was not undone.
- Undone or reopened rows invalidate the prior generation cleanly and remain `awaiting_parent`.
- Delegated decisions (`decision: "delegated"`) stay `awaiting_parent`.
- Push callbacks from `triage.bobochangDecisionSyncCommand` (or `decisionSyncCommand`) can invoke `gbrain relay sync-decision --file <json>` (optionally with `--resolved-path` and `--policy-file`), sharing the exact same state machine as the periodic reconciler. Approved chore check-ins settle atomically against the per-child SQLite star ledger with calendar-day streaks, and `bobochang.rewards.balance.v1` reads live totals from the same ledger.

## Additive Companion Intents (v1.1)

Without modifying the frozen v1.0.0 schema or 6-tool surface, `gbrain relay` also supports four additive companion intents stored strictly in standalone `~/.gbrain/relay/relay.sqlite` with zero owner-brain access:

- **`bobochang.youtube.video_permission.v1`:** Accepts written or on-device transcribed video requests (zero raw audio bytes), runs a deterministic isolated policy evaluator that NEVER auto-approves `high`, `blocked`, `profanity_excessive`, `dangerous_activity`, `inappropriate_mature`, or `violence` items, immediately declines hard-blocked (`blocked` / `dangerous_activity`) items with a parent-PIN override requirement (`--pin-verified`), approves intelligible low-risk requests immediately with a 10-minute undoable audit entry and GHome audit card, and escalates medium-risk or uncertain requests to parent triage with custom `reply_message` propagation (`gbrain relay sync-decision --bobochang-decision ... --decided-by ... --reply-message ... --video-id ... [--pin-verified]`). Because `safety_scan` is supplied by the paired companion device while intelligibility is re-scored server-side, parents can set `video_permission_ai_enabled.<child_id>: false` in the private relay policy file to disable instant AI approval and route non-hard-blocked requests to manual parent triage regardless of client flags (hard-blocked items still decline immediately and require `--pin-verified` to override). All five additive v1.1 tables live in `relay.sqlite` under `schema_version = 1` (`additive_schema_version = 2`) so rolling back to a v1.0 binary keeps the database readable.
- **`bobochang.activity.detailed_digest.v1`:** Validates, sanitizes, and stores per-child watch, interaction, emerging-interest, and blocked-moderation digests in `relay_activity_digests`, emits an inert plain-text parent digest card, and exposes window-filtered queries via `gbrain relay digest-list --child child-a [--since <iso>] [--until <iso>] [--limit <1..100>] --json`.
- **`bobochang.homework.sync.v1`:** Accepts sanitized per-child assignment snapshots (`url_redacted: true`, no URL field or secrets) via `gbrain relay homework-push --file homework.json [--direct]` (owner-only Unix IPC socket by default, or direct SQLite with `--direct`), serves per-child snapshots over `relay_send`, and records kid completion check-ins without downgrading `verified_done` items.
- **`bobochang.karma.sync.v1`:** Syncs per-child conscientious-citizen karma scores, 9 PM bedtime streaks, tomorrow watch bonuses, and daily meal counts with strict token-derived `child_id` enforcement and zero meal photo bytes accepted.
