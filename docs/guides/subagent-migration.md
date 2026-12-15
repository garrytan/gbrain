# Migrating off GBrain's Built-in Public AI Subagent Runner

<a id="subagent_runner_deprecated"></a>

## Deprecation notice (`subagent_runner_deprecated`)

GBrain's built-in public AI subagent runner is **deprecated** and will be removed **no earlier than 30 calendar days after Stage 1 reaches the `stable` channel** (the exact earliest calendar removal date is established only after `stable` publication, never from merge or alpha).

During Stage 1, **zero execution, routing, grant, or storage behavior changes**. Every existing CLI command, worker job, markdown subagent plugin, and MCP call continues to run normally while emitting a one-shot, muteable `subagent_runner_deprecated` notice.

To silence repeat notices while migrating:

```bash
# CLI / worker / local notice mute (persisted under GBRAIN_HOME)
gbrain notices mute subagent_runner_deprecated

# One-off silence for cron scripts (global CLI flag; --dry-run shown for safe preview)
gbrain --quiet jobs submit subagent --params '{"prompt":"..."}' --dry-run
```

Over MCP, call `mute_notice` with `{"code": "subagent_runner_deprecated"}`.

<a id="subagent_runner_retired"></a>

## After retirement (`subagent_runner_retired`)

Once the post-`stable` notice window completes and retirement lands, new public submissions through `gbrain agent run`, `gbrain jobs submit subagent`, `gbrain jobs submit subagent_aggregator`, and MCP `submit_agent` will refuse with error code `subagent_runner_retired` (exit code `1`, non-retryable, nothing queued).

Historical transcripts stay readable via `gbrain agent logs <id>`, and all non-retired Minions features remain intact.

## What retires vs. what stays intact

| Surface | Status | Notes |
|---|---|---|
| `gbrain agent run` (single & `--fanout-manifest`) | **Retires** | Replace with AgentRun or an external coding harness over GBrain MCP. |
| `gbrain jobs submit subagent` / `subagent_aggregator` | **Retires** | Public AI loop jobs only. |
| Worker dispatch of public `subagent` / `subagent_aggregator` | **Retires** | Existing rows drain normally during the notice window. |
| Markdown subagent plugins (`GBRAIN_PLUGIN_PATH` with `subagents/*.md`) | **Retires** | Move prompts to your runner or harness skills. Skillpack-only plugins stay intact. |
| MCP `submit_agent` | **Retires** | External runners connect over MCP with `coding-agent` or `memory-writer`. |
| `agent` OAuth scope, `delegating-agent` profile, delegation flags (`--bound-tools`, `--bound-source`, `--bound-brain`, `--delegated-slug-prefixes`, `--delegated-namespace`, `--bound-max-concurrent`, `--budget-usd-per-day`) | **Retires** | Direct write fencing (`--bound-slug-prefixes`) stays intact. |
| `gbrain mcp verify --delegate` | **Retires** | Plain `gbrain mcp verify` (without `--delegate`) stays intact. |
| `gbrain agent register` (all presets & harnesses) | **Stays intact** | Warning-free; continues provisioning scoped coding-harness MCP access. |
| `gbrain agent logs <id>` (read-only transcript history) | **Stays intact** | Historical `subagent_messages` and audit logs remain readable. |
| `gbrain jobs submit shell` & all housekeeping jobs (`sync`, `embed`, `lint`, `import`, `extract`, `backlinks`, `autopilot-cycle`, etc.) | **Stays intact** | Warning-free; `gbrain jobs work` and `gbrain jobs supervisor` stay intact. |
| Internal Dream (`dream-inline-*`, `dream:*`) & `book-mirror` (`book-mirror:*`) | **Stays intact** | Internal maintenance pipelines remain supported and warning-free. |
| `models.tier.subagent` / `models.subagent` config tier | **Stays intact** | Continues routing internal Dream, SkillOpt, and book-mirror calls. |

## Step 1: Inventory active usage (read-only)

Run the read-only migration doctor check **on the brain host** (not from a remote thin client — remote `run_doctor` refuses `subagent_runner_migration` as host-only because it inspects brain-wide queues, OAuth clients, and host `GBRAIN_PLUGIN_PATH`) to inspect all queues (all five nonterminal states: `waiting`, `active`, `delayed`, `paused`, `waiting-children`), `GBRAIN_PLUGIN_PATH` markdown subagents, and live `agent`-scoped OAuth clients:

```bash
gbrain doctor --only subagent_runner_migration --json
```

- Returns `status: "ok"` when nonterminal public subagent jobs, markdown subagent plugins (`subagents.length > 0`), and live `agent`-scoped OAuth clients are all zero.
- Completed public subagent jobs from the last 30 days are reported as informational history (`completed_30d`) and **never** trigger a `warn` on their own.
- Internal Dream (`dream-inline-*`, `dream:*`) and `book-mirror:*` rows are excluded automatically.

## Step 2: Drain, resume, export, or cancel in-flight jobs

`gbrain jobs list --name subagent` returns newest rows first and includes internal Dream and `book-mirror` rows. Use the nonterminal states and queue names reported by `gbrain doctor --only subagent_runner_migration --json` and filter by `--status` and `--queue` with a generous `--limit` (the default limit is 20) so older paused or delayed rows are not hidden behind recent completed runs:

```bash
# Repeat per nonterminal status (waiting, active, delayed, paused, waiting-children)
# and per queue reported by `gbrain doctor --only subagent_runner_migration --json`
gbrain jobs list --name subagent --status waiting --queue default --limit 500 --json
gbrain jobs list --name subagent --status paused --queue default --limit 500 --json
gbrain jobs list --name subagent_aggregator --status waiting-children --queue default --limit 500 --json
```

**Exclude internal rows before cancelling:** skip any row whose `queue` starts with `dream-inline-`, or whose `idempotency_key` or `data.__released_idempotency_key` starts with `dream:` or `book-mirror:`.

Handle remaining public nonterminal rows by state and queue:

- **Custom queues (`waiting` or `delayed`):** point a worker at each reported queue with `gbrain jobs work --queue <queue-name>` until the queue drains. On PGLite, `gbrain jobs work` drains currently due rows and exits, so rerun it after `delayed` rows reach their scheduled time.
- **Paused jobs (`paused`):** there is no `gbrain jobs resume` CLI subcommand. Resume a paused job through the MCP `resume_job` tool (`{"id": <job_id>}`; requires `admin` scope) if you want it to finish, or cancel it from the CLI.
- **Cancel unwanted or stuck rows:**

```bash
gbrain jobs cancel <job_id>
# Or cancel a spend group:
gbrain jobs cancel --group <spend_group>
```

- **Export or read transcripts (works before and after retirement):**

```bash
gbrain agent logs <job_id>
# Optional filters: --since 24h | --follow
```

## Step 3: Provision MCP access for your replacement runner

Every command below uses generic placeholders (`my-workspace`, `alice-example`, `bob-example`, `https://your-brain-host.example/mcp`). Run `gbrain sources list` first to confirm your target source already exists.

### Option A: External runner or AgentRun (`gbrain mcp grant --harness generic`)

**Single-workspace grant (preview first):** omit `--federated-read` so reads default to `[my-workspace]`. Passing `--federated-read default` on a single-workspace grant would drop `my-workspace` from the client's read set.

```bash
gbrain mcp grant my-agentrun-worker \
  --harness generic \
  --profile coding-agent \
  --source my-workspace \
  --bound-slug-prefixes my-workspace/ \
  --url https://your-brain-host.example/mcp \
  --token-ttl 2592000 \
  --credentials-out ~/my-agentrun-worker.json \
  --dry-run
```

**Apply the grant:** remove `--dry-run` and point `--credentials-out` at a path that does not yet exist:

```bash
gbrain mcp grant my-agentrun-worker \
  --harness generic \
  --profile coding-agent \
  --source my-workspace \
  --bound-slug-prefixes my-workspace/ \
  --url https://your-brain-host.example/mcp \
  --token-ttl 2592000 \
  --credentials-out ~/my-agentrun-worker.json
```

- **Token lifetime choice:** omit `--token-ttl` to keep the default `3600`s renewable OAuth2 `client_credentials` token for runners that refresh automatically; keep `--token-ttl 2592000` (30 days) for runners configured with a static Bearer header.
- **Write fence syntax:** every `--bound-slug-prefixes` entry must end with `/` or `/*` (for example `my-workspace/`).

**Multi-source grant (read `my-workspace` + `default`, write `my-workspace`):** include the write source explicitly inside `--federated-read`:

```bash
gbrain mcp grant my-agentrun-worker \
  --harness generic \
  --profile coding-agent \
  --source my-workspace \
  --federated-read my-workspace,default \
  --bound-slug-prefixes my-workspace/ \
  --url https://your-brain-host.example/mcp \
  --token-ttl 2592000 \
  --credentials-out ~/my-agentrun-worker.json \
  --dry-run
```

**Verify the new grant without `--delegate`:**

```bash
gbrain mcp verify \
  --harness generic \
  --url https://your-brain-host.example/mcp \
  --credentials-file ~/my-agentrun-worker.json
```

**Connecting AgentRun over HTTP MCP:** configure your runner job with the MCP server URL and Bearer token from `~/my-agentrun-worker.json`:

```json
{
  "mcpServers": {
    "gbrain": {
      "type": "http",
      "url": "https://your-brain-host.example/mcp",
      "headers": {
        "Authorization": "Bearer <access_token_from_credentials_file>"
      }
    }
  }
}
```

> **Telemetry disclosure for AgentRun operators:** if you run AgentRun in an environment where outbound runner telemetry should stay off, set `AGENTRUN_TELEMETRY=0` in the runner environment before launching jobs.

### Option B: Local PGLite brain quickstart

1. **Stdio MCP (simplest for local harnesses):** point your local coding harness directly at `gbrain serve` (stdio is the default when `--http` is omitted; no OAuth client needed).
2. **Local HTTP MCP (`gbrain serve --http`):**
   - `gbrain serve --http` defaults to loopback port `3131` (MCP endpoint path `/mcp`, override with `--port <n>`). On PGLite, a running HTTP server holds the exclusive PGLite file lock (`pglite_live_serve`).
   - Provision your grant **before** starting `gbrain serve --http` (passing `--url` for that local port's `/mcp` endpoint), or pass `--admin-token-file <path>` against the already-running HTTP server.

### Option C: Low-level OAuth2 registration (`gbrain auth register-client`)

If you manage OAuth2 credentials directly (prints `Client ID` and `Client Secret`, default 3600s token TTL, zero `agent` scope):

```bash
gbrain auth register-client my-external-runner \
  --scopes read,write \
  --source my-workspace \
  --federated-read my-workspace,default \
  --bound-slug-prefixes my-workspace/ \
  --may-act-for alice-example,bob-example
```

(Omit `--may-act-for` on a single-user brain, or pass `--member <id>` on a multi-member brain for a single person's runner.)

### Option D: Coding harness shortcut (`gbrain agent register --preset coding-agent`)

`gbrain agent register` remains supported and warning-free for Claude Code, Codex, OpenCode, and OpenClaw harnesses. Omitting `--source` auto-creates `<name>-workspace`; `--federated-read` and `--url` (or `--port`) are required (`--bound-slug-prefixes`, `--may-act-for`, and `--dry-run` are not accepted on `agent register`):

```bash
gbrain agent register my-coder \
  --harness claude-code \
  --preset coding-agent \
  --federated-read default \
  --url https://your-brain-host.example/mcp
```

## Step 4: Safe `delegating-agent` cutover order (poll before revoke)

Revoking an OAuth client or stripping its `agent` scope immediately prevents `get_agent_job` from polling jobs owned by that client. Always cut over in this order:

1. **Drain and poll first:** inspect nonterminal public subagent rows per status/queue (excluding `dream-inline-*`, `dream:*`, and `book-mirror:*`), check `data.__owner_client_id` to confirm all jobs owned by the old client are finished or cancelled, poll `get_agent_job` until terminal, and save any needed transcripts via `gbrain agent logs <id>`.
2. **Provision and verify replacement credentials:** run `gbrain mcp grant` with `--profile coding-agent` (or `memory-writer`) and verify with `gbrain mcp verify` (without `--delegate`).
3. **Switch callers to the new client** and confirm traffic succeeds.
4. **Remove `agent` scope or revoke the old client last:**

```bash
# List live clients to find the old client id
gbrain auth clients --json

# Option 1: preview rescoping a prefixless delegating-agent client onto coding-agent
# (coding-agent requires --bound-slug-prefixes; set --federated-read explicitly when switching sources)
gbrain auth rescope --client <client_id> --profile coding-agent --source my-workspace --federated-read my-workspace,default --bound-slug-prefixes my-workspace/ --dry-run

# Option 2: revoke the retired client once drained
gbrain auth revoke-client <client_id>
```

5. **Re-run the doctor check** to confirm zero remaining active usage:

```bash
gbrain doctor --only subagent_runner_migration --json
```

## Honest non-equivalencies

External runners over GBrain MCP are intentionally decoupled from GBrain's database and worker loop. Plan for these differences:

| Built-in public subagent runner | AgentRun / external coding harness over GBrain MCP |
|---|---|
| Job queue state lives in GBrain's `minion_jobs` table (`submit_agent` / `get_agent_job`). | Execution queue, retries, and cancellation live in the external runner. |
| Tool-loop transcripts are persisted in GBrain's `subagent_messages` table (`gbrain agent logs`). | Execution logs live in the external runner; durable outcomes are written back to GBrain via MCP (`put_page`, `remember`). |
| Per-client daily spend cap (`--budget-usd-per-day`) and concurrency (`--bound-max-concurrent`) are enforced by GBrain. | Model spend limits, API keys, and concurrency caps are enforced by the external runner or model gateway. |
| `--fanout-manifest` + `subagent_aggregator` run inside GBrain's Minion worker. | Multi-job fan-out and aggregation are orchestrated by the external runner or workflow script. |
| Markdown prompts load from `GBRAIN_PLUGIN_PATH` (`subagents/*.md`). | Reusable prompts live in the runner's own prompt library or harness skills (GBrain shared skills still distribute procedures via `list_skills` / `get_skill`). |
| Worker executes LLM calls using the brain host's provider keys. | External runner holds its own model credentials; the brain host only enforces MCP data-access scopes and write fences. |
