# External executor (`jobs.executor = external`)

An external executor can run a brain's
background work instead of the built-in Minions queue. The executor owns
every workflow, schedule and trigger. gbrain keeps the brain: it records work
signals, runs maintenance phases when the executor asks, and validates and
writes the results the executor's agents produce.

**Say to your agent:** *"Switch this brain's background work to the external executor"*,
*"Show me which executor runs this brain's background work"*
(`gbrain config get jobs.executor`), or *"Check whether the external executor is keeping up"*
(`gbrain doctor --only external_executor`).

The ports this mode plugs into are described in
[executor-ports.md](../architecture/executor-ports.md). Minions stays the
default; nothing below applies until `jobs.executor` is `external`.

## Switching

```bash
gbrain config set jobs.executor external
gbrain config set jobs.executor minions       # back to the built-in queue
```

In external mode:

- `gbrain jobs work`, `gbrain jobs supervisor start` and the autopilot daemon do
  not start. They exit with code 2 and `executor_external`.
- `submit_job`, `submit_agent`, `retry_job`, `resume_job` and `replay_job`
  refuse with `executor_external`, and nothing is queued. Reading, waiting on
  and cancelling existing job rows still works.
- Work signals go to the `gbrain_events` outbox instead of the queue. These are
  source pushes, `gbrain sync trigger`, GitHub item webhooks, embedding
  backlogs, `POST /ingest` captures and the facts-absorb hand-off. A captured
  body or a facts-absorb page also keeps its work item, which the executor
  runs through `run_maintenance` (phases `ingest` and `facts_drain`).
- A large sync that defers its link extraction still queues a job. The executor
  runs it through the phase `jobs_drain`, so schedule that every few minutes.

## Credentials

Create an OAuth client (`client_credentials`) for the executor with the
`executor` grant profile. It gets the scopes `read` and `executor`, plus an
explicit `allowed_operations` snapshot. The snapshot holds the five executor
operations and `search`, `query`, `get_page`, `get_backlinks` and
`sources_list`. The client is bound to its source. `executor` is a sibling
scope: `admin` does not imply it.

The executor sends `X-Executor-Run-Id` on every call. The value must be 1 to 128
characters from `[A-Za-z0-9._:-]`. It is recorded as `executor_run_id` in the
request's `mcp_request_log` params. It is a label for joining audit records,
never authority.

## Operations

These operations also work in `minions` mode, for testing.

### list_maintenance_phases (scope `read`)

Returns `{ phases: [{ phase, description, kind, needs_source, spends_llm, default_max_items }] }`,
one entry per dream-cycle phase plus `ingest` and `jobs_drain`. `kind` is `inline` or `agentic`.

| kind | phases |
|---|---|
| agentic | `synthesize`, `patterns`, `drift` |
| inline | every other cycle phase (`lint`, `backlinks`, `sync`, `fence_repair`, `content_repair`, `unindexed_files`, `extract`, `extract_facts`, `extract_atoms`, `resolve_symbol_edges`, `synthesize_concepts`, `recompute_emotional_weight`, `propose_takes`, `grade_takes`, `calibration_profile`, `edge_contradictions`, `claim_conflicts`, `synthesize_people`, `standing_questions`, `chronicle`, `facts_drain`, `conversation_facts_backfill`, `skillopt`, `embed`, `orphans`, `schema-suggest`, `learning_derive`, `purge`, `bookkeeping_gc`) and `ingest` |

### run_maintenance (inline phases)

- In: `{ phase, source_id?, cursor?, max_items?, max_usd?, dry_run?, idempotency_key? }`
- Out: `{ phase, done, next_cursor, stats: { processed, written, skipped, errors }, spent_usd, status, summary }`

Each call runs one slice: a phase may start new work for about 20 seconds,
and gets the cycle's 60-second reserve on top to finish what it started, so one
call takes at most about 85 seconds (set the executor's call timeout above that).
The slice runs under the
`gbrain-cycle` lease, through the same `runCycle` code the Minions phase
handlers use. A slice that stopped early returns `done: false` and a
`next_cursor`; call again with it.

The phase's own state holds the work position, so each phase resumes where
that state says. The cursor counts slices, which makes repeated calls safe.
The same `idempotency_key` and `cursor` return the stored result without
running again; results are kept 7 days. A `dry_run` result is not stored.

The `sync` phase syncs the source the call names (default: the grant's source),
as `gbrain sync --source` does: a connector source such as Slack or GitHub
materializes its items, any other source imports its checkout at local HEAD.
It never pulls and never embeds; run the `embed` phase after it. It takes the
source's own sync lock instead of the cycle lease, and a held one answers
`maintenance_busy`. A source with `config.syncEnabled=false` is skipped. The
client must cover the source: an isolated one has to be named in its grant.

Phases that read files (`lint`, `backlinks`, `extract` and others) run on the
named source's own `local_path`. The default source falls back to
`sync.repo_path`; any other source without a checkout skips them.
`lint` also repairs fixable issues unless `cycle.lint_fix` is `false`.

The `ingest` phase writes queued `POST /ingest` captures, up to `max_items`
(default 50).

The `jobs_drain` phase runs queued jobs, up to `max_items` (default 50):
`facts-absorb`, `sync` and `extract`. No other job runs.
Each job keeps its own submission authority, retries and backoff. The phase
takes no cycle lease, because a claim is atomic: it can run beside a worker.
It also promotes delayed jobs that are due and requeues jobs whose runner died.
On Postgres, `facts_drain` runs the `facts-absorb` jobs the same way; on PGLite
it is the bounded [facts drain](facts-drain.md).

`propose_takes` gets about 75 seconds per call and starts no model call in the
last 25. Pages it did not reach follow in the next slice.

`stats` and `spent_usd` are read from the phase's report on a best-effort
basis. Phases keep their own budgets and caps. `max_usd` and `max_items` are
advisory for cycle phases.

#### maintenance_busy

When another run holds the lease, gbrain runs nothing and returns
`{ code: "maintenance_busy", retry_after_ms }`. `retry_after_ms` is the
holder's remaining lease, kept between 5 seconds and 5 minutes. Retry the same
call after that time.

### plan_maintenance / submit_maintenance_result (agentic phases)

- Plan in: `{ phase, source_id?, max_items?, cursor? }`
- Plan out: `{ phase, items: [{ item_id, instructions, context, slug_prefixes, allowed_operations, max_usd }], next_cursor, done }`
- Submit in: `{ phase, item_id, result, idempotency_key }`
- Submit out: `{ accepted, written: [slugs] }`

| phase | one item is | result | gbrain writes |
|---|---|---|---|
| `synthesize` | a transcript from `dream.synthesize.session_corpus_dir` that has not been synthesized | `{ pages: [{ slug, title, body, type?, tags? }] }` | pages under the reflections and originals prefixes, stamped as dream output with the transcript as raw source |
| `patterns` | recent reflections (lookback and minimum evidence from `dream.patterns.*`) | `{ pages: [...] }` | pages under the patterns prefix |
| `drift` | a soft-band take with recent timeline evidence (`dream.drift.*`) | `{ drifted, confidence, reasoning, suggested_weight? }` | the report-only `reports/drift-<date>` page, rebuilt from every verdict of the day |

Each phase needs its own enable switch, as in Minions mode (for example
`dream.drift.enabled`). A disabled phase plans no items.

gbrain validates every result before writing it:

- Slugs must be under the item's `slug_prefixes`.
- A result holds at most 20 pages of at most 100,000 characters each.
- A page that this pipeline did not write is never overwritten.
- Every write carries the derived-write trust of the rows the item's context
  exposed: an agent-written tier, lowered to the least trusted input. It also
  records taint edges to those rows, and the previous page is versioned.
- Every page passes the page write gate at that tier before anything is
  written; a quarantine or reject verdict refuses the whole submission with
  `write_gate_rejected`. A segmented page is never rewritten.
- Each item is accepted once. The same `idempotency_key` returns the first
  outcome; a different key gets `accepted: false` with reason
  `already_submitted`.

### list_events

- In: `{ after?, limit? (≤ 500, default 100), types? }`
- Out: `{ events: [{ id, cursor, type, source_id, payload, idempotency_key, created_at }], next_cursor }`

| type | payload |
|---|---|
| `source_changed` | `{ head, marker_generation, requested_by }` |
| `ingest_received` | `{ capture_id, content_hash, content_type, bytes }` |
| `github_webhook` | `{ delivery_id, event, repo, number, kind, deleted }` |
| `facts_pending` | `{ count }` (coalesced per 5-minute bucket) |
| `embed_backlog` | `{ count }` |

- The cursor is the event id. An event becomes visible 5 seconds after it is
  written, so a transaction that commits late is not skipped.
- Events are kept 7 days.
- A source-bound client sees events of its own sources and events that belong
  to no source.
- Signals with the same idempotency key are one event. Counting signals add
  their counts to that event.

## Wake push (optional)

When the following are set, gbrain sends a wake push for each new event:

```bash
gbrain config set executor.wake_url https://executor.example/hooks/gbrain-wake
gbrain config set executor.wake_secret_ref env:GBRAIN_WAKE_SECRET   # or file:/run/secrets/gbrain-wake
gbrain config set executor.brain_id host                            # optional, default host
```

The push is `POST <wake_url>` with body `{ brain_id, cursor_hint }` and these
headers:

- `X-Gbrain-Timestamp`: epoch seconds.
- `X-Gbrain-Nonce`: 32 hex characters.
- `X-Gbrain-Signature`: hex HMAC-SHA256 over `ts.nonce.body`, keyed with the
  shared secret.

The secret must be at least 32 characters. It is never stored in the
database: the ref names an environment variable or an absolute file path.

Pushes are best effort, at most one per 2 seconds per process, and never
retried. The URL must be https (http only to loopback). The receiver rejects a
timestamp more than 300 seconds off or a nonce it has seen. A push carries no
work; it only tells the executor to poll `list_events` now.

## Doctor

The `external_executor` check reports the executor in use. In external mode it
also reports:

- outbox size;
- queued captures;
- queued jobs;
- whether the wake push is configured.

It warns when a captured body has waited more than 6 hours to be written, or a
queued job more than 6 hours to run.

## Errors

### executor_external

The brain runs on an external executor, so gbrain queued nothing and starts no
worker, supervisor or autopilot. Use the external executor. To run
Minions here again: `gbrain config set jobs.executor minions`.

`maintenance_busy` is described under [run_maintenance](#maintenance_busy).
`executor_config_invalid` means `jobs.executor` names an executor this build
does not know ([executor-ports.md](../architecture/executor-ports.md)).

## Contract notes

Choices in the wire format that an executor author should know:

- `executor_external` carries gbrain's standard error envelope. `fix` is an
  action object (`gbrain config get jobs.executor`, read-only). The text "use
  the external executor" is in `suggestion`.
- `run_maintenance` cursors count slices. The work position lives in brain
  state. `max_items` bounds the `ingest` and `jobs_drain` phases only. Cycle
  phases use their configured budgets.
- `drift` is agentic here: the executor's agents do the judging. In a normal
  cycle the phase makes direct model calls and spawns no subagents.
