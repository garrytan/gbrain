# Portable Engineering Events (`engineering-event/v1`)

Portable engineering episodes use append-only UTF-8 JSONL (`engineering-event/v1`), one structured event object per line. The machine-readable Draft 2020-12 JSON Schema lives at [docs/reference/engineering-event-v1.schema.json](../reference/engineering-event-v1.schema.json).

## Minimal Valid Row

Every row declares the enrolled partition scope (`source_id`, `tenant`, `project`, `room`), stream, sequence/time, closed enums, citations, and explicit `unknown_fields`:

```json
{"schema_version":"engineering-event/v1","source_id":"build","tenant":"lab","project":"demo","room":"dev","event_id":"e1","producer_stream":"main","seq":1,"occurred_at":"2026-01-01T00:00:00Z","kind":"run","status":"running","provenance":"observed","run_id":"r1","worker_id":"w1","runtime":"runtime-bun","cited_event_ids":[],"unknown_fields":["model"]}
```

## Permitted Fields, Kinds, and Statuses

- **Closed `kind` enum (15):** `run`, `delegation`, `handoff`, `tool_call`, `tool_result`, `experiment_attempt`, `verification`, `correction`, `regression_link`, `skill_event`, `restart`, `recurrence`, `artifact`, `test`, `compaction`.
- **Closed `status` enum (16):** `unknown`, `running`, `pending`, `waiting`, `blocked`, `ok`, `error`, `timeout`, `cancelled`, `crashed`, `failed`, `discarded`, `passed`, `completed`, `abandoned`, `reverted`.
- **Closed `provenance` enum:** `observed`, `agent_reported`, `derived`. Derived rows must cite at least one event in `cited_event_ids` (maximum 32).
- **Handles and digests:** Use opaque handles (`id-<32 lowerhex>` from `opaqueId`, short typed handles like `e1`/`r1`/`w1`, or enrolled input handles). `artifact_hash`, `before_commit`, and `after_commit` require 40- or 64-char lowerhex digests; `revision` accepts a 40/64-char lowerhex digest or registered dictionary token.
- **Skill application:** `stage: "applied"` is accepted only when `skill_id`, `revision`, and `step_id` are all present; `read` and `suggested` do not prove application.
- **Unknowns:** Unknown or extra keys outside the permitted field list are stripped and mark the row `redacted: true`. Use `unknown_fields` (listing known field names only) to record genuinely missing producer fields rather than inventing values.

## Dictionary Constraints (Terms, Not Free Text)

All 18 vocabulary fields — `tool`, `skill_id`, `error_code`, `model`, `runtime`, `test_id`, `variant`, `objective`, `hypothesis`, `alternative`, `setup`, `control`, `variable`, `unit`, `reason`, `applicability`, `domain`, `subject` — (plus `counterexample` as an event handle or registered token) must be lowercase tokens matching `^[a-z0-9][a-z0-9_.-]{0,62}$` (excluding `__proto__`, `constructor`, `prototype`) and registered in built-in `defaultTerms` or the local policy `dictionary` (up to 512 entries). Never put prose, prompts, file paths, URLs, error strings, or personal names in any event field; unregistered or invalid values are removed into `unknown_fields` and flag `redacted: true`.

Portable `args` and `result` maps accept only boolean or bounded finite numbers (`|n| <= 1e9`) under the 19 allowlisted slot keys (`count`, `limit`, `offset`, `exit_code`, `bytes`, `passed`, `failed`, `skipped`, `ok`, `timeout_ms`, `release_order`, `assertions`, `todo`, `threshold_value`, `threshold_passed`, `parallel`, `retries`, `exit-code`, `failed-count`) and require a registered `tool`. (Native `capy` and `agentrun` adapters have a separate narrow `result` slot allowlist for token counts and provisional flags.)

## Streaming Portable Ingestion

The portable adapter (`portableSlice`) reads enrolled files read-only without following symlinks (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`) in bounded slices constrained by `maxBytes`, `maxEvents`, and `deadline`:

- **Row limits:** Input JSONL lines over `64 KiB` are skipped and counted under `gaps.oversize`. Normalized observations over `4 KiB` have optional fields dropped and `redacted: true` set (or are rejected if still over `4 KiB`). Malformed JSON lines increment `gaps.malformed`; historical rows with `occurred_at` outside `[since, until]` increment `gaps.out_of_range`.
- **Resumable cursor:** Each slice checkpoints `{ generation, offset, anchor, discard }`, where `generation` is `<dev>:<ino>` and `anchor` is the SHA-256 of up to the last 256 bytes before `offset`. If the file rotates, shrinks, or fails anchor verification, the slice returns `retry: "generation_changed"` rather than silently re-reading or skipping history.
- **Live fence:** Enabling live ingestion records a fence at the current end-of-file so historical lines written before opt-in are not retroactively ingested.

## No Authority from Events or Manifests, and Trusted `first_available_at`

- **Zero payload authority:** Events containing `visibility`, `visibility_acl`, or `classification` are rejected outright. Runtime identity fields (`origin`, `producer`, `principal`, `verifier`, `input_id`) are never accepted from JSONL rows or manifests; they are bound exclusively by the local owner's enrolled `EpisodePolicy` mapping `producer_stream` (for example `main` vs `check`). An independent verifier requires an enrolled `verifier: true` stream with distinct principal, producer, and worker bound to the same partition and target artifact.
- **Trusted `first_available_at`:** Do not include `first_available_at` inside `events.jsonl`. Live ingestion stamps `first_available_at` from database commit time; deterministic synthetic replay reads it from the external `engineering-fixture/v1` manifest `releases` array (`{ event_id, first_available_at, producer_stream }`) and applies `--available-through` before joins, counts, or citations. Storage retention expires on `first_available_at`; `valid_until` controls conclusion applicability only and never extends retention.
