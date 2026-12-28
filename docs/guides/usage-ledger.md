# Local Usage, Spend, and Prompt-Cache Ledger

`gbrain usage` tracks token spend, session activity, prompt-cache hit rates, tool usage, and local run status across multiple agent harnesses (such as OpenClaw and Claude Code) in a standalone local SQLite sidecar at `$GBRAIN_HOME/.gbrain/usage.sqlite` (default `~/.gbrain/usage.sqlite`, mode `0600`).

**Say to your agent:** *"Show my local spend and prompt-cache hit rate over the last 30 days across harnesses."* (`gbrain usage summary --days 30 --json --contract v1` and `gbrain usage cache-health --days 30 --json --contract v1`)

**Say to your agent:** *"Import my local Claude Code transcripts into the usage ledger and check which sessions cost the most."* (`gbrain usage import-claude-code --json --contract v1` and `gbrain usage sessions --limit 20 --json --contract v1`)

## Storage and isolation boundaries

- **Sidecar-only storage:** All usage, tool, run, spool, and watermark tables live in `$GBRAIN_HOME/.gbrain/usage.sqlite` (`PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `PRAGMA secure_delete = ON`, `PRAGMA user_version = 1`). It never touches `BrainEngine`, `schema.sql`, brain migrations, or the Rust store.
- **Strict telemetry isolation:** `src/core/usage-ledger/` has zero imports to or from `src/core/telemetry/` (opt-in public OSS telemetry). Running `gbrain usage` never writes to public telemetry queues or leaks local spend, session, or model records.
- **Never synced or remote-exposed:** `gbrain git commit-push` never commits `usage.sqlite`, and no remote MCP tool exposes usage ledger data.
- **Bounded crash-safe spool:** Harness spools live under `$GBRAIN_HOME/.gbrain/usage-spool/<harness>/` (mode `0700` dir, `0600` files) with active `pending.jsonl` rotating at 1 MiB into immutable `seg-<rotated_ts_ms>-<seq>.jsonl` segments (named with rotation time so fresh day-6 records keep their 7-day window), capped at 50 MiB total and 7 days per harness. Deterministic oldest-segment/oldest-record eviction and line-by-line quarantine of malformed or contract-invalid lines (moved to `*.rejected` without wedging valid events) increment `dropped_events` and `dropped_bytes` in `spool-state.json` and `spool_stats`.

## Canonical pricing and honest unknowns

Pricing binds directly to `src/core/model-pricing.ts` (`CANONICAL_PRICING`, `CANONICAL_PRICING_VERSION`, and `priceAtPromptSize`).

- **Priced models:** Computed per event using the model's exact per-MTok rates, applying `long_prompt` tiers strictly when `input_tokens + cache_read_tokens + cache_write_tokens > threshold_tokens`.
- **Free local providers:** `ollama`, `llama-server`, `llama.cpp`, `lmstudio`, and `local` report `pricing_status: "free"` and `cost_usd: 0`.
- **Unknown or unpriced router models:** Any model missing from `CANONICAL_PRICING`—including router/proxy-prefixed models (e.g., `openrouter`, `litellm`, `together`) without an exact router row, which never fall back to native vendor rates—reports `pricing_status: "unknown"` and `cost_usd: null` (never `$0.00`). A priced model with measured `cache_write_tokens > 0` but no canonical cache-write rate is reported the same way. Aggregate rollups report `knownCostUsd` alongside `costUsd: null`, `unknownCostEvents`, `unknownCostTokens`, and `hasUnknownPricing: true`.

## Prompt-cache health and legacy counters

Legacy rows lacking cache instrumentation (or imported before `--legacy-cache-before-ms` with zero cache counters) store `cache_read_tokens: null`, `cache_write_tokens: null`, and `cache_status: "unknown-legacy"`.

`gbrain usage cache-health` computes `measured_cache_hit_rate = cache_read_tokens / (input_tokens + cache_read_tokens + cache_write_tokens)` strictly over `cache_status === "measured"` rows and reports `unknown_legacy_events` and `unavailable_events` separately so uninstrumented history never depresses measured hit rates.

## CLI commands (`--contract v1`)

All commands accept `--json --contract v1` and optional `--gbrain-home <dir>`. Unknown flags or flags belonging to another subcommand fail closed with exit code 1 and `usage_contract_mismatch`.

| Command | Purpose | Subcommand flags |
|---|---|---|
| `gbrain usage ingest` (alias `record`) | Ingest NDJSON `usage_event`, `tool_event`, or `agent_run` records from stdin, a file, or a spool directory | `--file <path>`, `--harness <name>`, `--spool-dir <dir>` (requires `--harness`) |
| `gbrain usage import-alphaclaw <db-path>` | Idempotent WAL-snapshot import from AlphaClaw `usage.db` with `(source_db_id, source_row_id)` dedupe and high-water marks | `--source-db-id <id>` (required), `--legacy-cache-before-ms <ms>` |
| `gbrain usage import-claude-code [path]` | Import local Claude Code JSONL transcripts or OTel log exports (default path: `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`) with streaming-chunk collapse and `run_key` / `event_id` dedupe | `--format auto\|jsonl\|otel`, `--since-ms <ms>`, `--until-ms <ms>` |
| `gbrain usage summary` | Period totals plus harness, client, daily, model, and agent breakdowns | `--days <1..3650>`, `--tz <IANA>`, `--harness <name>`, `--client <name>` |
| `gbrain usage sessions` | Recent sessions ordered by last activity | `--limit <1..200>`, `--harness <name>`, `--client <name>` |
| `gbrain usage session <session-ref>` | Single session detail with model breakdown and tool usage stats (fails closed if ambiguous across harnesses without `--harness`) | `--harness <name>` |
| `gbrain usage timeseries <session-ref>` | Downsampled cumulative token and cost points for one session (fails closed if ambiguous across harnesses without `--harness`) | `--max-points <10..1000>`, `--harness <name>` |
| `gbrain usage cache-health` | Prompt-cache hit rates over measured rows only | `--days <1..3650>`, `--tz <IANA>`, `--harness <name>` |
| `gbrain usage runs` | Minimal no-content local `agent_runs` status table | `--limit <1..200>`, `--harness <name>`, `--status <state>` |
| `gbrain usage status` | Sidecar schema version, pricing version, per-harness counts, and spool drop counters | — |

## Loopback admin HTTP routes

When `gbrain serve --http` binds to loopback (`127.0.0.1`, `::1`, or `localhost`), it exposes read-only `--contract v1` JSON endpoints under `/admin/api/usage/`:

- `GET /admin/api/usage/summary`
- `GET /admin/api/usage/sessions`
- `GET /admin/api/usage/sessions/:id`
- `GET /admin/api/usage/sessions/:id/timeseries`
- `GET /admin/api/usage/cache-health`
- `GET /admin/api/usage/runs`
- `GET /admin/api/usage/status`

Every route requires the existing `requireAdmin` session cookie minted via `POST /admin/login` with `GBRAIN_ADMIN_BOOTSTRAP_TOKEN`. OAuth bearer tokens are refused (`401`), non-loopback bindings (such as `0.0.0.0`), non-loopback peers, and requests carrying reverse-proxy forwarding headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`, `Via`) refuse with `403`, invalid query parameters return `400` (`usage_contract_mismatch`), and sidecar failures return `503` with a degraded error envelope rather than fabricating `$0.00` totals.

## Degraded error codes

When a command or HTTP route fails, it emits `{ "ok": false, "contract_version": "v1", "degraded": true, "code": "...", "error": "...", "retryable": ... }`:

- `usage_ledger_unavailable` — sidecar unreadable, missing input file, or non-loopback / proxy-forwarded HTTP request
- `usage_ledger_timeout` — SQLite busy/lock timeout
- `usage_contract_mismatch` — unsupported contract version, malformed payload, or invalid subcommand flag
- `usage_schema_too_new` — `usage.sqlite` has a `PRAGMA user_version` newer than this reader supports
