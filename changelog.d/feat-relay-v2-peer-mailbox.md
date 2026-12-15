**Added an isolated, message-only symmetric peer mailbox to Agent Relay v2 with explicit peer routes, atomic lease/ack delivery, real-time SSE wakeups, metadata-only Standard Webhooks, and optional end-to-end encryption.**

<!-- public-surface: no-behavior-change: Additive Relay v2 peer mailbox subcommand, peer grant role, error codes, and top-help listing only; no breaking or behavioral change to existing commands or contracts -->

### Added
- Added a disjoint `peer` grant role with least-privilege `mailbox:*` scopes and optional X25519 public key storage so peer agents can exchange threaded messages without session-control, worker, or knowledge-brain access.
- Added an additive v1 to v2 SQLite migration for `relay-v2.sqlite` introducing peer route ACLs, mailbox threads, per-recipient sequences, bounded-retention messages, and mailbox webhook delivery links.
- Added `/relay/v2/mailbox/{send,reply,poll,ack,status,events}` endpoints with idempotent sends, atomic lease/ack recovery, `Last-Event-ID` SSE resumption, instant grant and route revocation enforcement, and fail-closed `e2ee_v1` X25519 + HKDF-SHA256 + AES-256-GCM payload encryption.
- Added `gbrain relay mailbox <keygen|route|purge>` CLI subcommands along with `--x25519-pubkey` on `relay grant create` and `--require-e2ee`, `--expected-audience`, and `--mailbox-retention-hours` on `relay serve --v2`.
