# Local Observable Experience Capture

Local observable experience capture records a portable, redacted trace of what coding harnesses did on your machine (tool invocations, bounded outputs, file-path diffs, test failures and pass transitions, and GBrain citation stubs) into a private local vault outside searchable brain pages.

Capture is **off by default** (`experience.capture.enabled = false`). Nothing is recorded until you explicitly turn it on, nothing writes to searchable pages or embeddings, and remote HTTP MCP clients can never read the vault.

## Say to your agent

- "Turn on local observable experience capture on this machine and check its status."
- "Search my local experience vault for verified fixes touching `auth` and inspect the top matching session."
- "Forget that session from my local experience vault and verify any restored backup against the current purge ledger."

## What is recorded and what is dropped

The portable event format is `ObservableExperienceEventV1` (`schema_version: "observable-experience/v1"`):

- **Recorded (redacted and bounded):** tool calls and arguments, bounded tool results, normalized error signatures, relative file paths (no raw home-directory absolute paths), fail-to-pass verification transitions, GBrain read-tool citation stubs (`slug`, `source_id`, `content_hash`, `chunk_id`, `redacted_reason: "brain_memory_reference_only"` — never raw body text), and count-only quarantine markers.
- **Hard-dropped before redaction:** hidden model reasoning (`thinking` / `reasoning` blocks, encrypted reasoning blobs, signature fields), internal system prompts and developer instructions, binary/image attachments, and GBrain read-tool raw page payloads.
- **User prompt text:** off by default (`capture_prompt_summary: false`). Even when enabled, prompt summaries are strictly bounded and redacted.
- **Supported v1 adapters:** OpenClaw session JSONL, Claude Code session JSONL (including `isSidechain: true` subagents under `subagents/agent-<id>.jsonl` and fail-open `Stop` + `SessionEnd` hook wakeups when capture is enabled), Codex rollout JSONL, and the Capy Path B portable bundle exporter (`gbrain experience export-capy-bundle`). Additional harnesses (`hermes`, `opencode`, `muse-code`, `grok-bot`) share the same `ObservableExperienceEventV1` contract.

## Leaf-level redaction and anti-poison-pill quarantine

Every string leaf inside every event is scrubbed before persistence:

1. **Key-aware secret scrubbing:** any object property (including nested arrays and objects inside sensitive containers) whose key matches shared sensitive key patterns (`api_key`, `token`, `authorization`, `cookie`, `password`, `secret`, etc.) is replaced outright with `<REDACTED:sensitive_key>`.
2. **Pattern and cross-event `EchoDictionary` scrubbing:** format-realistic tokens, credentials, bearer headers, cookies, `.netrc` passwords, private keys, presigned query tokens, recovery keys, and URL userinfo are detected with full transcript-lane rules and registered into a bounded session-local `EchoDictionary` so echoed fragments in subsequent events (including JSON-escaped occurrences and strings crossing 256 KiB chunk boundaries) are scrubbed with `<REDACTED:<kind>>` too.
3. **Anti-poison-pill quarantine:** if redaction faults on an event (for example exceeding iterative depth `128`, `25,000` nodes, or the cumulative `1 MiB` serialized event cap), zero raw bytes of that event are written. A count-only `gap_marker` (`gap_reason: "redaction_quarantined"`) is written in its place and capture continues so one bad event can never poison or stall the cursor.
4. **Known residual caveat:** very short or low-entropy arbitrary strings (for example a 4-character password assigned to a non-sensitive generic key like `note`) cannot be distinguished deterministically from normal text; use `gbrain experience forget` if sensitive low-entropy text was printed under an unmarked key.

## Immutable local vault and local-only lookup

- **Storage layout:** `$GBRAIN_HOME/.gbrain/experience-vault/v1/` (default `~/.gbrain/experience-vault/v1/`) uses private owner-only directories (`0700`) and files (`0600`, plus owner-only ACLs on Windows), atomic temp-file + `fsync` + rename writes, and append-only immutable shards (`<source_id>/<harness>/<YYYY-MM-DD>/seg-<sess16>-<sha24>.ndjson.zst`).
- **Independent HMAC key:** session identifiers are hashed with an independent local key (`experience-vault/v1/.vault-hmac.key`, `0600`) rather than any database secret.
- **Streaming decompression guard:** every zstd shard read streams through a bounded decompressor that aborts immediately if uncompressed bytes exceed 64 MiB or the compression ratio exceeds 100:1, rejecting zstd bombs before memory is allocated. Legitimate highly-repetitive shards automatically fall back to standard RFC 8878 raw zstd framing so local writes always stay readable.
- **Monthly index:** `<source_id>/_meta/<YYYY-MM>.meta.json` stores compact per-session summaries so `experience_find` answers without decompressing shards.
- **Local-only MCP gate:** `experience_find` and `experience_inspect` declare `localOnly: true`. They run only for the install owner on the local host via CLI or unnarrowed owner local stdio MCP (subject to caller source scope), are hidden fail-closed over remote HTTP MCP (`unknown_tool`, zero existence oracle), and refuse any non-local, member-bound/narrowed, guest-attributed, OAuth/token-bound, or delegated subagent invocation inside the handler with `experience_local_only`. Narrow local stdio MCP surfaces without `experience_find` emit the count-only `local_experience` notice when local shards exist; remote HTTP MCP never probes local shards or emits host shard counts.
- **Prompt-injection boundary:** every returned search summary and shard event is tagged `"untrusted": true` with `"data_handling": "inert_observation_only"` inside a non-executable envelope and neutralizes prompt-injection control sequences across keys and values.

## Purge ledger and Monday-backup / Tuesday-forget / Wednesday-restore

Local experience tombstones live in a dedicated ledger at `experience-vault/v1/purge-events.jsonl`, strictly separate from the shared brain database's `purge-events.jsonl`. Both `gbrain experience forget` / `prune` and live brain `forget` / `delete --purge` operations append matching tombstones to this ledger and rewrite affected local shards immediately.

Consider a 3-day timeline:

1. **Monday:** a backup snapshot captures `experience-vault/v1/` (including shards and Monday's `purge-events.jsonl` up to Monday's `deletion_watermark`).
2. **Tuesday:** you run `gbrain experience forget --session <hash> --yes` (or `gbrain delete <slug> --purge`). The active vault rewrites the shard and appends Tuesday's tombstone to the current `experience-vault/v1/purge-events.jsonl`.
3. **Wednesday:** you restore Monday's snapshot into a fresh directory and run `gbrain experience verify-restore`.

Two outcomes are strictly separated:

- **Current purge ledger available (`--purge-ledger <current-path>`):** `verify-restore` locks the restored vault, validates epoch monotonicity against the snapshot watermark, replays Tuesday's tombstones against Monday's restored shards before exposure, and persists the replayed ledger into the restored vault so queries return **0 hits** (`ok: true`, `deletions_after: "verified"`, `post_snapshot_deletions_applied: true`).
- **Total device loss — current purge ledger unavailable or corrupt:** an in-snapshot `purge-events.jsonl` only proves deletions up to Monday's `deletion_watermark`; deletions made on Tuesday after the Monday backup are **unverified**.
  - When the external/current ledger is missing, `verify-restore` (`--mode verify`) fails closed (`ok: false`, `experience_purge_mirror_unavailable`). Disaster recovery (`--mode restore`) requires explicit operator consent (`--acknowledge-unverified-post-backup-deletions`), and even after acknowledgement the output explicitly reports `deletions_after: "unverified"` and `post_snapshot_deletions_applied: false` so Tuesday's deletion is never falsely claimed to have been applied.
  - When any purge ledger file is corrupt or truncated JSONL, `verify-restore` always fails closed (`ok: false`, `experience_purge_mirror_corrupt`) even if the acknowledgement flag is passed.

## Crash traces (`GBRAIN_DEBUG_TRACE=1`)

Set `GBRAIN_DEBUG_TRACE=1` to write redacted crash traces for CLI failures (including `gbrain experience`) under `$GBRAIN_HOME/.gbrain/logs/crash-<ts>-<rand>.log` (default `~/.gbrain/logs/crash-<ts>-<rand>.log`, `0700` directory, `0600` files, capped at 20 files and 7 days retention). Secret-bearing strings are redacted before writing; the file path is returned in `--json` error envelopes as `debug_trace` and printed as `Debug trace: <path>` on stderr in human mode.

## Error codes

### storage_not_private

Private local storage refused a base directory that is world-writable, located under `/tmp`, symlinked, owned by another user, or unable to enforce private permissions. Nothing was written. Point `GBRAIN_HOME` to an owner-only (`chmod 700`) directory inside your home directory.

### experience_disabled

Local observable experience capture is off by default. Enable it first with `gbrain experience on`, or check state with `gbrain experience status --json`.

### experience_local_only

`experience_find` and `experience_inspect` run only for the install owner on the local host via trusted CLI or unnarrowed owner local stdio MCP. Remote HTTP MCP callers, OAuth/token-authenticated callers, member-bound/narrowed or guest-attributed stdio callers, and delegated subagents are refused. Inspect local shards on the brain host via `gbrain experience find --json`.

### experience_purge_mirror_corrupt

The `experience-vault/v1/purge-events.jsonl` ledger contained malformed or truncated JSONL lines. Restore verification fails closed without exposing shards. Supply an intact purge ledger copy and retry into a clean target directory.

### experience_purge_mirror_unavailable

No current/external `experience-vault/v1/purge-events.jsonl` was supplied during restore verification, so deletions made after the snapshot's `deletion_watermark` cannot be verified. Provide `--purge-ledger <path>` from a surviving machine, or pass `--mode restore --acknowledge-unverified-post-backup-deletions` for disaster recovery after total device loss.

### experience_redaction_failed

One or more events hit a redaction fault (depth, node, or cumulative event-size cap) and were quarantined with zero raw bytes persisted. Healthy events in the same run were still captured and the cursor advanced. Inspect count-only quarantine markers with `gbrain experience inspect --refused --json`.

### experience_shard_corrupt

A shard under `experience-vault/v1/<source_id>/<harness>/<YYYY-MM-DD>/` failed streaming zstd decompression (including the 64 MiB / 100:1 decompression-bomb guard), JSON parsing, schema validation, or write size caps (`oversized_shard_write`). Check vault status with `gbrain experience status --json`.

### local_experience

Informational notice emitted on unnarrowed install-owner local stdio MCP connections whose tool surface does not expose `experience_find`, only when local observable experience shards exist inside the caller's permitted source scope. Remote HTTP MCP connections and member-bound, narrowed, guest-attributed, or delegated subagent callers never probe local shards or receive this notice. Run `gbrain experience find --json` on the host to inspect them.
