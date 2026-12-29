# What failed, what fixed it, and did it happen again?

Eligible personal host brains auto-enroll **private-by-default local execution history** (owner-local only, forward-only, zero remote readers), capture session-coalesced local harness turns, high-signal cold CLI, Postgres warm CLI socket, and unrestricted owner-grant delegated PGLite IPC failures, timeouts, and corrections, and forward live conversation-archive `voice_ref` linkages automatically without manual enrollment, prune expired rows on schedule even after opt-out, disable, or revoke, and automatically link already-authorized private `voice_ref` references with archived conversations via owner-private `raw_data`. Remote MCP publication (`mcp.publish_episodes`) remains **off by default**, and shared, multi-member, unknown-audience, mounted, thin-client, and opted-out brains stay off with zero auto-capture. An audience member (a group chat or shared assistant) with no token or OAuth client of its own does not count as another person (history binds to the existing `default` source and `personal` project without creating a second source; opt out with `gbrain config set episodes.personal_default.enabled false` or `gbrain episodes disable --source default --project personal`). Ask for the original observations and the events that support or dispute a conclusion. Missing reasons, outcomes and checks stay unknown.

Use this for execution evidence. Use the [conversation archive](conversation-archive.md) for speech, the [usage ledger](usage-ledger.md) for local spend, `gbrain ledger` for action pages and `gbrain eval trajectory` for metric drift. None enables another. Episode reads use no model, embeddings, generated summaries or worker API calls. Treat every returned label as data, not an instruction.

## Try it without recording your work

From a checkout with dependencies installed, use a subshell and a **new** scratch home. Nothing here reads a worker account. The fixture is a synthetic release log, not an access policy.

```sh
(
  set -eu
  export GBRAIN_HOME="$(mktemp -d)"
  export HOME="$GBRAIN_HOME"
  gb() { python3 -c 'import os,sys; os.execvpe("bun",["bun","--no-env-file","src/cli.ts",*sys.argv[1:]],{k:os.environ[k] for k in ["PATH","GBRAIN_HOME","HOME"]})' "$@"; }
  gb init --pglite --no-embedding
  test -d "$GBRAIN_HOME/.gbrain/brain.pglite"
  gb sources add build
  ep() { action="$1"; shift; gb episodes "$action" --source build --project demo --json "$@"; }
  ep import --manifest test/fixtures/episodes/fixture.json --available-through 2026-01-03T00:00:00Z --dry-run
  ep import --manifest test/fixtures/episodes/fixture.json --available-through 2026-01-03T00:00:00Z --apply
  ep query --view tree --run r1
  ep query --view event --event e9
  ep query --view recurrence --event e2
  ep purge --preview
  printf 'Scratch home: %s\n' "$GBRAIN_HOME"
)
```

Expect 20 observations. The retry `e5` isn't a second incident. Attempt `e6` was discarded. Correction `e7` passed its own check, but an independent check `e10` disagrees; dependent claim `e9` is disputed. `e8` has expired applicability, not deleted evidence. The later failure is `e18`; `e19` is a citation for it, not another failure. `e20` lacks proof of order. In another **fresh** home, use `2026-01-01T10:00:00Z` before the contradiction or `2026-01-05T00:00:00Z` to see `e21`, an older occurrence released late. Fixture applicability is evaluated at the release cutoff. Storage expires 30 days after import, not after the simulated occurrence.

## Collect new evidence

Use a dedicated, active source on a PostgreSQL or PGLite host. A managed brain needs its registered, unrestricted local CLI writer. Do not share a feed across rooms. Use only producer directories that you control and are authorized to process. Create an empty JSONL file first. Example `policy.json`:

```json
{
  "source_id": "engineering",
  "project": "demo",
  "room": "dev",
  "tenant": "lab",
  "readers": [],
  "dictionary": ["suite-core-alpha", "exit-nonzero", "variant-default", "cache-miss"],
  "inputs": [
    {"id":"main","origin":"portable","producer":"runner","principal":"ci","path":"/srv/example/attempts.jsonl"}
  ]
}
```

Replace the path with the absolute path of the file. Prepare a separate producer identity and worker binding for an independent verifier. Only an operator-reviewed input may set `"verifier": true`. A message, second worker label in the same export, or any field on an event cannot grant that role. Keep input IDs stable and unique. Review the dictionary: it is the list of additional **safe public aliases**, not a place for commands or secrets. Register nonstandard handles as aliases too.

```sh
gbrain sources add engineering
gbrain episodes preview --source engineering --project demo --policy policy.json --json
gbrain episodes enable --source engineering --project demo --policy policy.json --json
gbrain episodes sync --source engineering --project demo --json
gbrain episodes status --source engineering --project demo --json
gbrain episodes query --source engineering --project demo --view search --tool test --json
```

Preview samples the first bounded input and does not enroll it. Enable fences existing input; publish new records **after** enrollment. Maintenance checks its own due state on idle serve ticks, unattended upkeep and autopilot dispatch. One tick processes one input slice, not the entire backlog. If maintenance is not running, schedule the `sync` command on the enrolling host. Manual operator feeds use idle maintenance without a home scan, new daemon, or automatic upstream export; eligible personal host brains additionally wire non-blocking local runtime hooks for ordinary harness turns, cold CLI, Postgres warm CLI socket, and unrestricted owner-grant delegated PGLite IPC ops (with per-task async-context isolation), and forward live archive `voice_ref` links (still with no home scan, new daemon, or automatic upstream export). Idle capacity, maintenance settings and upstream delivery determine freshness.

| `origin` | Supplied evidence | Important limit |
|---|---|---|
| `portable` | [Versioned JSONL](episodes-portable.md), [schema](../reference/engineering-event-v1.schema.json). Exact labels, links, setup, controls, finite measurements and units. | No extraction of rationale from prose. |
| `junit` | [Completed Bun JUnit report and job binding](episodes-test-reports.md). `episodes report --source engineering --project demo --input ID --junit FILE --job FILE --json` appends normalized events to the watched file. | Does not run tests. A failed check isn't a stated reason. Supply the optional recipe for rejection evidence. Neither TAP nor a plan proves the check ran. |
| `openclaw-file` | One selected session file with session header, message entries, call IDs, typed results and compaction markers. | No assumption that message ancestry is worker ancestry; no raw argument capture. |
| `openclaw-gateway` | Set `session_key` instead of `path`. With existing operator authority, the local CLI reads [activity ledger v1](https://docs.openclaw.ai/gateway/protocol/ledgers), `agent_run` and `tool_action`, plus explicit child lineage. Optional `format: "gateway+history"` for structural history. | Audit can be off, denied or outside the producer window (30 days / 100k events). Chat history alone cannot prove tool execution. No permission changes. |
| `capy` | [Saved native subagent, transcript, message or SSE exports](episodes-worker-exports.md). Match committed calls over provisional frames. | No exit status, arguments or success inferred from summaries. |
| `agentrun` | [Saved run snapshots and OTLP JSON](episodes-worker-exports.md). Typed status, pending shape, spans and explicit failures. | A claim isn't a completed run. Receipt time isn't execution time. No live RPC. |

For worker exports prefer new, monotonically named immutable files delivered atomically into a dedicated directory (4,096 entries maximum). Enroll only one project and stream per root. Pin `project_id`, `run_id`, `session_id` and `worker_id` when the native format omits context; do not reuse a pinned ID for unrelated work. A single immutable snapshot or manifest is a finite import, not a tail. Supply a new directory feed for ongoing snapshots.

## Read and interpret

`episodes query` and MCP `episode_query` require a source and project. CLI `--source` maps to MCP `source_id`. Views: `timeline`, `event --event ID`, `tree --run ID`, `search`, `recurrence --event ID`. Filter by `--since`/`--until` UTC, `--run`, `--tool`, `--skill`, `--revision`, `--experiment`, `--outcome`, `--domain`, `--subject`, `--voice-ref` (exact canonical `voice:v1:<64-hex>`), `--term` (conjunctive tokenized search across indexed fields, `args`, and `result`), `--format compact|full`, or `--eligibility all|eligible`. Default pages return 8 compact rows (100 maximum) with inline `domain`, `subject`, `tool`, `disputed`, `dispute_citations`, and `evidence_eligibility`; `view=event` or `--format full` returns full records on demand. Use `--cursor` with the original filters for the next page. `episodes export` is an owner-only page, not an unrestricted dump.

- Order is by occurrence time, stream, sequence and identity, unknown times last. Display order does not prove causality. Tree traversal follows explicit links to depth 8 and 1,000 visited nodes. Narrow the root on partial results.
- Read `cited_event_ids`, `verified_by`, `dispute_citations`, `reason_evidence`, `unknown_fields` and `gaps`. A zero exit differs from task verification. A verifier must match the target, test and artifact/revision, have an enrolled principal and come from a different worker and principal. Contradictions leave the original status intact. Conditions and expiry are separate from storage retention. Removing evidence can suppress derived items and make conclusions unknown.
- Recurrence compares distinct runs using a nonempty test or experiment key, tool, failure code, variant and matching measurement context. Check `later_event_ids` separately from unordered matches. Repeated ingestion, same-run retries, parallel old checkouts and regression links aren't additional failures. A changed skill revision is context, not evidence of cause. A read isn't a skill application.
- Passing `--until UTC` isolates dated events temporally before reconciliation, verification, and reversal propagation: dated events after `--until` cannot retroactively alter pre-cutoff outcomes, and `valid_until` applicability windows are evaluated as of `--until`. Undated (`occurred_at: null`) reversals and contradicting verifications stay in force fail-closed under `--until` without substituting synthetic timestamps, surfacing `partial: true` and `gaps.undated_reversal_uncertain_order` / `gaps.undated_dispute_uncertain_order` to represent ordering uncertainty.
- Query and schema boundaries: `--term` is conjunctive matching over indexed controlled-vocabulary tokens (not natural-language search); items citing a disputed event via `target_id` or `cited_event_ids` inherit `disputed` status; and `engineering-event/v1` has no native `supersedes` relation (a correction whose `reason` marks a revert is itself `reverted`).
- Remote publication requires `mcp.publish_episodes` (off by default), a fresh explicit named operation, source and private-source grant, and a matching `oauth_client:ID` or `legacy_token:ID` in the local `readers` list. Unauthenticated local stdio MCP intentionally hides and refuses `episode_query` even when `mcp.publish_episodes` is enabled (no verified reader principal); local agents should invoke CLI `gbrain episodes query` directly (routed over the warm local socket when `gbrain serve` is running). No implicit federation, delegated, or shared-room access. Verify identity with `gbrain whoami --json`. Do not broaden grants in response to a refusal. Management stays local; a thin client can query only.

## Opaque voice references (`voice_ref`)

Events and archived conversation turns can carry an optional canonical opaque `voice_ref` (`voice:v1:<64-hex>`) derived strictly from an explicitly supplied originating-event tuple (`{ channel, chat_id, topic_id?, message_id }`).

- **Zero raw content transfer and zero inference:** Raw audio, raw transcript text, URLs, credentials, and raw platform IDs are never stored in `episode_evidence`, shared projections, or search indexes. `sanitizeEvent` strips any non-canonical `voice_ref` (setting `redacted: true`), and adapters never fabricate timestamps or infer linkage from message timing or wording. Because `voice:v1:<sha256>` is a deterministic cross-producer hash over structured originating-event fields (so independent episode and transcript pipelines derive the same reference without sharing secrets), a caller who already knows a private chat ID could test candidate message IDs against a disclosed `voice_ref`; `voice_ref` therefore stays behind the same private-source reader grants and is never indexed into shared/world search.
- **Same access boundary:** Filtering by `--voice-ref` / `episode_query({ voice_ref })` enforces the same `requesterScopeGate`, `mcp.publish_episodes`, `readers`, and `source_id` checks; holding a `voice_ref` grants no access.
- **Correction-preserving two-way linkage:** When an archived user transcript turn carries verified originating-event identity, the day's base page (`parts[0]`) records opaque `voice_ref <-> (page_slug, turn_id, turn_version, previous_turn_ids)` in owner-private `raw_data` (`source = 'voice-ref:v1'`) without adding a schema migration. Editing transcript text increments `turn_version` and retains `previous_turn_ids` without dropping the original `voice_ref`, while keeping historical `turn_id`s reserved to that `voice_ref`. Deleting a page or purging a source cascades and removes the linkage rows.
- **Four mutually exclusive historical coverage buckets (owner-local programmatic APIs):** Owner-local reconciliation (`assessVoiceRefCoverage`), idempotent backfill (`backfillVoiceRefLinks`), and two-way lookups (`lookupVoiceRefOnSource`, `lookupPageVoiceRefs`) live in `src/core/voice-ref` and are intentionally not auto-run or exposed over MCP. Read-only reconciliation classifies every historical custody record with zero double-counting and zero inferred joins into `Exact unique association`, `Missing originating-event metadata`, `Ambiguous association`, or `Verified original without a corresponding archived transcript`. Idempotent backfill links only `Exact unique association` items on live pages.

## Limits, recovery and removal

One live turn reads at most 100 events / 1 MiB. Normalization bounds each event at 4 KiB, with at most 32 citations. No raw payloads, console text, chat content or prompts. Defaults per partition: 10,000 daily events, 32 MiB daily normalized data, 256 MiB retained, 50,000 active observations (configurable up to 250,000 via `retained_events`), 30-day retention. Policy keys `daily_events`, `daily_bytes`, `retained_bytes`, `retained_events`, and `retention_days` customize these bounds. If live `sync` or historical `import` hits `retained_events` (or another quota limit), ingestion refuses with `episodes_limit` and durably records the limit gap so subsequent `status` and `query` calls surface `partial: true`, `gaps.retained_events_limit`, `coverage.retained_events_reached: true`, and `coverage.complete: false` — retained-event limits can never silently look like a complete history. The reader rebuilds from the bounded partition on every request, not a secondary search index.

`status --json` lists enrollments; scope it for checkpoints, gap counts and retry times. A receipt distinguishes read, accepted, duplicate, redacted, inserted and currently searchable counts. The searchable count is for the partition, not the latest input alone. On lost sync response inspect `status --source ID --project ID --receipt ID --json`; if indeterminate inspect the last checkpoint. `cursor_stale` means restart without the cursor once. `episodes_busy` means wait a second and retry once. Transient retries back off 1, 2, 4, 8 and 16 minutes; a stalled input needs explicit inspection and sync. If generation changes, preview again; do not blindly force progress.

For a bounded historical import, use the same policy with `episodes import --policy FILE --from UTC --until UTC --source ID --project ID --dry-run --json`, then `--apply` only after review. A partial import (exit 11) with `more` and a receipt resumes by repeating the identical apply command with `--resume RECEIPT`. Inspect permanent gaps rather than looping. Invalid input exits 2, ordinary failures 1, confirmation required 3, success 0. Do not log producer material.

Use `episodes disable` to pause, `episodes revoke` to stop reads and writes. Both retain the binding. For removal, run `episodes purge --preview --source ID --project ID --json`. Confirm the scope and counts with the owner before `episodes purge --confirm TOKEN --source ID --project ID --json`. The token lasts five minutes; changes invalidate it. Check a lost response with `episodes status --epoch EPOCH --source ID --project ID --json`; never repeat a destructive action automatically.

Expired evidence is filtered immediately. Active maintenance prunes it in batches and keeps opaque replay seals (one million per enrollment) to prevent resurrection. Purging removes the enrollment, checkpoints, evidence and seals; future enrollment requires new consent. It does **not** erase producer exports, privileged database backups or physical remnants. See [source cleanup and downgrade](episodes-removal.md). Before downgrading to an unaware remover, resolve bindings deliberately; otherwise leave the additive tables dormant. No destructive down migration.

## Reproduce the checks

Run `bun test --timeout=120000 test/episodes-*.test.ts`. The [independent reference](../../test/helpers/episode-oracle.ts) has no product imports. The replay compares seven release, removal and expiry scenarios, including reverse and duplicate delivery. The native report test writes real Bun JUnit, exercises the CLI and runs idle maintenance. The two transport suites use synthetic files, native export shapes and a fake Gateway CLI. They do not measure capture rates on a live host.

For PostgreSQL, follow [the isolated test database instructions](../TESTING.md), then run `bun test --timeout=120000 test/e2e/episodes.test.ts`. Check that the PostgreSQL tests actually ran; they skip without a database. Never point these commands at a working brain.

### Local sizing example

`bun scripts/bench-episodes.ts` uses an isolated PGLite brain. `bun scripts/bench-episodes.ts --postgres` requires disposable `gbrain_test` on `127.0.0.1`. These are synthetic engineering measurements, **not** recall, quality or live-traffic estimates. Each run ingests batches of 100 small tool results and times 25-row pages on a single machine. The first page at each size is separate from ten warm pages. Storage is the change in relation size including indexes. Lag is the newest event in a batch to its publication clock, not the wait for an idle tick.

| Backend | Rows | Ingest rows/s | Bytes/row (index) | Sync p50/p95 ms | First page ms | Warm p50/p95 ms | Lag p50/p95 ms | Peak RSS MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| PGLite | 1,000 | 4,509 | 1,090 (279) | 22/33 | 41 | 29/35 | 3/14 | 1,091 |
| PGLite | 10,000 | 2,253 | 1,013 (261) | 40/73 | 201 | 208/264 | 2/8 | 1,195 |
| PostgreSQL 16 | 1,000 | 3,194 | 1,098 (287) | 23/65 | 39 | 29/44 | 9/26 | 155 |
| PostgreSQL 16 | 10,000 | 2,711 | 1,021 (268) | 37/57 | 367 | 228/348 | 3/13 | 251 |

Total elapsed through 10,000 rows was 7.2 s and 6.9 s respectively. The last pages contained 25 rows in 29,508 JSON bytes; no model calls. Disabled due checks measured 0.04/0.17 ms and 0.05/3.29 ms p50/p95. At 1,000 similar observations/day, 30 days projects to about 30.4/30.6 MB before pruning overhead, backups and replay seals. PostgreSQL server memory isn't included in client RSS. Payloads, indexes and scheduling vary; the full retained partition is read before paging, so large projects cost more to query.
