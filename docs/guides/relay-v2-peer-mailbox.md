# Agent Relay v2 Peer Mailbox

Agent Relay v2 includes an additive, message-only symmetric peer mailbox layered on top of the isolated Relay v2 SQLite store (`<GBRAIN_HOME>/relay/relay-v2.sqlite`). Authenticated peer agents exchange threaded, attributed, idempotent messages over HTTPS or Tailnet without granting session control, shell execution, repo access, or knowledge-brain read rights.

**Say to your agent:** *"Create Ed25519 peer grants for peer-a and peer-b, allow a bidirectional mailbox route between them, and start the Relay v2 server."*
**Say to your agent:** *"Generate X25519 keys for peer-a and peer-b and enforce end-to-end encryption on their Relay v2 mailbox route."*
**Say to your agent:** *"Revoke the mailbox route between peer-a and peer-b immediately and purge expired messages."*

## Why Peer Mailbox Is Separate From Session Control

- **Disjoint role and scopes:** Peer credentials use `role: "peer"` with least-privilege scopes (`mailbox:send`, `mailbox:reply`, `mailbox:poll`, `mailbox:ack`, `mailbox:status`).
- **Hard isolation:** A `peer` grant receives `403` on `POST /relay/v2/mcp`, `GET /relay/v2/sessions/:session_id/events`, and `POST /relay/v2/worker/*`. Non-`peer` grants (`controller`, `observer`, `worker`, `admin`) receive `403` on `/relay/v2/mailbox/*`.
- **Fail-closed route ACLs:** A peer can send, reply, poll, or stream only when an active directed route `(from_principal_id -> to_principal_id)` exists in `relay_v2_mailbox_routes`. Unrelated principals receive `404 mailbox_not_found` on status, ack, and reply lookups.
- **No owner brain coupling:** Mailbox handlers live strictly inside `src/relay-session/`, never import `BrainEngine` or `src/relay/`, and never open the owner knowledge database.

## Quickstart (Loopback Two-Way Exchange)

```bash
# 1. Optional: generate X25519 E2EE keypairs (mode-0600 private key files)
gbrain relay mailbox keygen --out-key-file ~/.gbrain/relay/peer-a.x25519.pem --json
gbrain relay mailbox keygen --out-key-file ~/.gbrain/relay/peer-b.x25519.pem --json

# 2. Mint least-privilege Ed25519 peer grants (add --x25519-pubkey <b64url> for e2ee_v1)
gbrain relay grant create --principal peer-a --role peer --auth ed25519 \
  --out-key-file ~/.gbrain/relay/peer-a.ed25519.pem --json
gbrain relay grant create --principal peer-b --role peer --auth ed25519 \
  --out-key-file ~/.gbrain/relay/peer-b.ed25519.pem --json

# 3. Allow an explicit bidirectional peer route (add --require-e2ee to fail-close plaintext)
gbrain relay mailbox route create --from peer-a --to peer-b --bidirectional --json

# 4. Start Relay v2 Core (add --require-e2ee to enforce E2EE globally across all routes)
gbrain relay serve --v2 --host 127.0.0.1 --port 8720 --json
```

When running behind a TLS reverse proxy, pass `--behind-serve --expected-audience https://<public-host> --allowed-host <public-host>` and certify the listener first with `gbrain relay canary --v2 --behind-serve` (matching `--host` and `--port` when non-default).

## HTTP & SSE Endpoints (`/relay/v2/mailbox/*`)

All endpoints authenticate with Relay v2 `gbrain-relay-ed25519-v1` signed requests (recommended) or `gbrain_rs_` Bearer tokens bound to a `role: "peer"` grant:

| Endpoint | Scope | Purpose |
|---|---|---|
| `POST /relay/v2/mailbox/send` | `mailbox:send` | Create a new thread or send a message with required `idempotency_key` |
| `POST /relay/v2/mailbox/reply` | `mailbox:reply` | Reply in an existing thread (`thread_id` + `in_reply_to` or `reply_to_message_id`) |
| `POST /relay/v2/mailbox/poll` | `mailbox:poll` | Atomically lease queued or lease-expired inbound messages (`after_seq`, `limit`, `lease_ms`, `wait_ms`) |
| `POST /relay/v2/mailbox/ack` | `mailbox:ack` | Idempotently acknowledge a leased message using `message_id` + `lease_id` |
| `GET /relay/v2/mailbox/status` | `mailbox:status` | Inspect own message status (`?message_id=`), thread timeline (`?thread_id=`), or mailbox summary |
| `GET /relay/v2/mailbox/events` | `mailbox:poll` | Real-time SSE wake stream (`Last-Event-ID` takes precedence over `?after_seq=`; emits `event: revoked` on grant or route revocation) |

### Delivery Guarantees & Crash Recovery

- **Idempotent sends:** Reusing `(from_principal_id, idempotency_key)` with the same canonical request hash returns the original message (`200`, `deduplicated: true`). Reusing the key with different content returns `409 relay_idempotency_conflict`.
- **Atomic lease & redelivery:** `POST /poll` atomically claims messages whose `lease_expires_at` is null or expired, increments `delivery_count`, and returns `highest_acked_seq` so clients advance their durable cursor safely without skipping unacknowledged messages.
- **Idempotent acks:** Re-acking an already-acknowledged message with the same `lease_id` returns `200` (`already_acked: true`). A mismatched `lease_id` returns `409 relay_mailbox_lease_conflict`.

## Content Modes & End-to-End Encryption (`e2ee_v1`)

- **`plaintext`:** Server-sanitized JSON payload verified through `relayV2Sanitize()` (the host's secrets, text shaped like a key, and forbidden host paths in body, metadata, or caller-supplied identifiers are rejected with `422 relay_secret_blocked` before any SQLite write).
- **`e2ee_v1`:** Opaque end-to-end encrypted envelope using X25519 ECDH + HKDF-SHA256 + AES-256-GCM with Ed25519-signed ephemeral public keys and authenticated associated data binding `(thread_id, message_id, from_principal_id, to_principal_id, sender_ed25519_pubkey, recipient_x25519_pubkey, ephemeral_x25519_pubkey)`. Relay Core verifies structural framing, the AAD hash, and the sender's Ed25519 ephemeral signature (pinned to the grant's Ed25519 public key when the grant carries one) and stores only opaque ciphertext—never plaintext.
- **Fail-closed enforcement:** Set `--require-e2ee` on `gbrain relay mailbox route create` or globally on `gbrain relay serve --v2 --require-e2ee` to reject `plaintext` sends with `403 relay_mailbox_e2ee_required` and zero SQLite rows written.

## Standard Webhooks & Instant Revocation

Register outbound wake webhooks for a peer grant with `gbrain relay webhook create --grant-id <peer_grant_id> --url https://<endpoint> --events mailbox.message.received --out-secret-file <path>`:

- Webhook payloads contain **metadata only** (message ID, sequence number, thread ID, sender, recipient, timestamps)—never message body bytes.
- Revoking a grant (`gbrain relay grant revoke`) or route (`gbrain relay mailbox route revoke`) immediately blocks `send` and `poll`, terminates active SSE streams with `event: revoked` within 2 seconds, and cancels pending webhook deliveries pre-send without issuing outbound HTTP calls.

## Retention & Manual Purge

Messages carry a bounded `expires_at` (default 7 days; configurable via `--mailbox-retention-hours` between `1` and `720` on `serve` or `--retention-seconds` between `60` and 30 days per route). The background sweeper scrubs expired payloads automatically (`status = 'purged'` with `body_json` and `metadata_json` cleared to `NULL`, retaining lightweight tombstones for idempotency), and operators can scrub or hard-delete rows on demand:

```bash
# Scrub expired messages
gbrain relay mailbox purge --expired --yes --json

# Hard-delete expired rows to reclaim SQLite storage
gbrain relay mailbox purge --expired --hard-delete --yes --json

# Scrub a specific thread or messages before an ISO timestamp (requires --yes)
gbrain relay mailbox purge --thread-id <thread_id> --yes --json
gbrain relay mailbox purge --before 2026-12-01T00:00:00Z --yes --json
```

## Schema v1 to v2 Upgrade & Rollback Note

Opening an existing Relay v2 `relay-v2.sqlite` store with a mailbox-capable `gbrain` binary atomically upgrades `schema_version` from `1` to `2` (rebuilding `relay_v2_grants` and `relay_v2_webhook_deliveries` while preserving all existing grants, sessions, and deliveries). The upgrade is **one-way**: older `gbrain` binaries fail closed with `relay_store_security_error` against schema v2 stores. Back up `relay-v2.sqlite` before upgrading if you need to roll back to a pre-mailbox release.
