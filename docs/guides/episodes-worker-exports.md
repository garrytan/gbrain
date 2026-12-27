# Worker export formats for engineering episodes

Engineering episodes ingest Capy and AgentRun worker activity strictly from operator-supplied local export files or watched export directories. Neither adapter makes live API calls, opens network sockets, reads credentials, or requires an external SDK.

**Say to your agent:** *"Preview engineering episodes for project demo-project using our Capy and AgentRun export directory before enabling collection."*

## Directory layout and delivery rules

Point an `EpisodeInput.path` at one of three targets:

1. **A watched directory of immutable export files (recommended for continuous ingestion).** Name each new export file monotonically in ASCII lexicographical order (for example `2026-12-07T17-00-00Z-0001-subagents.json`, `2026-12-07T17-01-00Z-0002-messages.json`). Write to a temporary `.tmp` or `.part` filename and atomically rename into place once complete; dotfiles, `.tmp`, `.part`, `.lock`, symlinks, and subdirectories are skipped.
2. **A single immutable export file** (`.json`, `.jsonl`, `.ndjson`, `.sse`, or `.events`). Re-reading an unchanged file emits zero duplicate events; shrinking or replacing a file in place reports `generation_changed`.
3. **An immutable manifest file** with `"schema": "gbrain-worker-manifest/v1"` and a `"files"` array of relative filenames confined strictly inside the manifest directory (no absolute paths, `..`, or symlinks).

## Context pinning and dictionary rules

Transcript and message pages do not carry their parent thread, subagent, or project identifiers inside the JSON body. Pin context on the local `EpisodeInput` policy entry:

- `session_id`, `run_id`, `worker_id`: trusted pre-mapped opaque handles for cross-adapter joins. When omitted, the adapter derives deterministic opaque IDs from `(producer, rawId)`.
- `project_id`: pins the expected Capy `projectId` on subagent pages; mismatched records are omitted and counted under `gaps.context_mismatch`.
- `session_key`: pins the expected raw Capy thread/subagent ID or AgentRun `run_id`; mismatched records are omitted and counted under `gaps.context_mismatch`.
- `dictionary`: exact allowlist of permitted tool names, model IDs, and typed pending-kind labels. Unmapped values are omitted, flagged in `unknown_fields`, and counted in `gaps`.

Raw prose (`text`, `title`, `authorName`, `clientKey`, file names/paths, `gen_ai.agent.name`, `server.address`, and raw error or exception messages) is never emitted, logged, or digested.

## Capy native export formats (`origin: "capy"`)

Save unmodified JSON responses from Capy public v1 REST endpoints or raw `text/event-stream` frames from its SSE endpoints:

| Source endpoint | Saved shape | Mapped signals |
| --- | --- | --- |
| `GET /api/v1/threads/{id}/subagents` (or `/tasks`) | `SubagentPageEncoded` / `TaskPageEncoded` / single object | Parent-child `delegation` (`createdAt`) and `run` status updates (`updatedAt`, `status`, `archived`) |
| `GET /api/v1/threads/{id}/messages` | `TranscriptPageEncoded` | Tool calls (`tool`, `callId`, `calls[].tool`, finite `calls[].durationMs`), assistant turn deliveries (`model`, `feedbackRequest`), SHA-hashed delivered `attachments`, agent-to-agent `sender` handoffs |
| `GET /api/v1/subagents/{id}/messages` (or `/tasks/{id}/messages`) | `MessagePageEncoded` | Same `MessageEncoded` structural mapping as thread transcripts |
| `GET /api/v1/threads/{id}/stream` or `/subagents/{id}/stream` | Raw SSE frames (`.sse`) | Committed `transcript` frames; provisional `status`, `turn`, `tool_call`, `subagent`/`task`, and sanitized `error` frames |

### Capy pagination and deduplication semantics

- **Unchanged transcript cursor:** if a subsequent `TranscriptPageEncoded` or `MessagePageEncoded` file repeats the previous non-null `cursor`, unsettled messages still block forward paging (`gaps.unsettled_cursor`, `cursor.unsettled = true`, never treated as end of snapshot). A `null` cursor ends the snapshot (`cursor.snapshotEnded = true`).
- **SSE provisional vs committed:** a committed `transcript` frame with `source: "tool"` supersedes any matching live `tool_call` frame (and shares the identical `event_id` and `call_id` across split stream chunks) so tool calls are never double-counted. Live `assistant` text fragments and `heartbeat` frames are ignored; unknown future SSE event names increment `gaps.unknown_sse_event`.
- **Known limits:** Capy public transcripts expose rendered activity summaries, not tool arguments, exit codes, failure causes, or task verification outcomes. Tool entries always record `status: "unknown"` and list unavailable fields in `unknown_fields`.

## AgentRun native export formats (`origin: "agentrun"`)

| Export source | Saved shape | Mapped signals |
| --- | --- | --- |
| `GET /v2/runs/{id}` snapshot | JSON object or JSONL (`run_id`, `status`, optional `pending.kind`) | Run status transitions and dictionary-allowlisted `pending.kind` (`occurred_at: null`); all other fields ignored |
| OTLP/HTTP trace export (`OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) | OTLP JSON (`{ "resourceSpans": [...] }`) or OTLP JSONL | Published spans with `gen_ai.operation.name` in `invoke_agent`, `chat`, or `execute_tool`, parent-child `traceId`/`spanId`/`parentSpanId` links, `agentrun.run.id` / `gen_ai.conversation.id` / `session.id`, `gen_ai.agent.id`, documented `agentrun.harness` runtimes, timestamps, durations, observed `gen_ai.usage.*` integer counts, and explicit OTLP error status / allowlisted `error.type` |

### AgentRun known limits

- **A claim is not a completed run:** `invoke_agent` spans record `status: "error"` (or `"timeout"`) on explicit OTLP error status and `status: "unknown"` otherwise — never `"completed"` or `task_verified_ok: true`.
- **Receipt-only timestamps and workflow runs:** spans missing `endTimeUnixNano` omit `duration_ms` and mark `"duration_ms"` in `unknown_fields`. Workflow runs (`agentrun.harness: "workflow"`) emit `chat` spans directly without requiring an `invoke_agent` parent span.
- **Bounded records:** JSONL lines and SSE frames larger than 64 KiB are discarded boundedly (`gaps.oversized_record`) so ingestion always makes forward progress.
