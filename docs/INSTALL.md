# Install

> [!TIP]
> **Fastest: hosted GBrain at [gbrain.io](https://gbrain.io), for any harness.** Create a workspace at [gbrain.io](https://gbrain.io), then connect your client over HTTPS MCP and approve the browser OAuth prompt ([one-click Claude/Cursor links](mcp/README.md#one-click-client-links); [ChatGPT](mcp/CHATGPT.md) · [OpenClaw](mcp/OPENCLAW.md#remote-brain-openclaws-mcp-client-over-https) · [Hermes](mcp/HERMES.md)).
>
> ```bash
> # Claude Code (skips if a gbrain MCP entry already exists)
> claude mcp get gbrain >/dev/null 2>&1 || claude mcp add --transport http --scope user gbrain https://gbrain.io/mcp
>
> # Codex (skips if a gbrain MCP entry already exists)
> codex mcp get gbrain >/dev/null 2>&1 || codex mcp add gbrain --url https://gbrain.io/mcp
>
> # Optional (requires gbrain CLI): add per-turn brain-first instructions without changing MCP
> gbrain setup claude-code --instructions-only
> ```
>
> Cursor and other HTTP MCP clients connect to `https://gbrain.io/mcp` ([client config snippets](mcp/README.md)). `gbrain setup <harness> --instructions-only` writes the [brain-first block](guides/setup.md#brain-first-instructions) and per-turn hook while leaving the MCP entry alone (`--no-instructions` removes them).

## Here's how to self-host it

GBrain is MIT-licensed and free to self-host. The recommended start adds memory to the agent you already use and keeps its identity: [Grok Bot](guides/grok-bot.md), [Muse](guides/muse.md), or [Codex / Claude Code](tutorials/connect-coding-agent.md) (`gbrain setup claude-code` or `gbrain setup codex`). Existing hosted brains connect through [harness access](guides/hosted-harness-access.md); a new personal agent with identity files and a private repo uses the [bootstrap guide](guides/bootstrap.md). Read [memory boundaries](guides/memory-boundaries.md) before enabling cloud providers.

The paths below are the manual equivalents. Pick one; mix later if needed.

## 1. Run with an agent platform

Already running [OpenClaw](https://github.com/garrytan/openclaw) or [Hermes](https://github.com/garrytan/hermes)?

```bash
bun install -g github:garrytan/gbrain#stable
gbrain init --pglite --no-embedding   # keyless; no server
gbrain skillpack scaffold --harness openclaw --workspace <ws>   # OpenClaw: the five-skill brain-first core
gbrain skillpack scaffold --all       # Hermes or any other workspace: every bundled skill (skills/manifest.json)
gbrain doctor                         # inspect diagnostics and expected empty-brain warnings
```

Scaffolding creates editable skill files in your agent repo; it does not prove the harness loaded them, nor does it schedule entity capture, recurring jobs, or paid enrichment. Pull upstream improvements later with `gbrain skillpack reference <name>` or `gbrain skillpack reference --all --update-untouched` (`--dry-run` previews); strip legacy `skillpack install` fences once with `gbrain skillpack migrate-fence`.

**[GSkills](https://github.com/garrytan/gskills)** is a separate set of agent skills for jobs like research, fact checks, saving web pages and turning books into notes. On a new install, `gbrain setup claude-code` or `gbrain setup codex` adds it too; add it to an existing one with `gbrain setup claude-code --gskills` ([how, and how to leave it out](guides/setup.md#gskills)). For other agents, follow the [GSkills quickstart](https://github.com/garrytan/gskills#quickstart). GBrain works without it.

To upgrade later, use the [memory-only upgrade path](#memory-only-upgrades) unless services and provider work were deliberately configured (non-TTY runs skip interactive prompts, not all side effects).

## Memory-only upgrades

```bash
GBRAIN_NO_AUTOPILOT_INSTALL=1 GBRAIN_NO_REEMBED=1 gbrain upgrade --no-autopilot-install
```

The autopilot opt-out skips service-unit rewrites while running other migrations; `GBRAIN_NO_REEMBED=1` skips potentially paid reindexing. The same command upgrades a Bun-linked clone after checking its [Bun floor](guides/upgrades-auto-update.md#bun-floor) (exit 78 means run `bun upgrade` first; avoid bare `git pull`). Verify a known keyword result, saved fact, and process reopen afterward; see [agent upgrade steps](../INSTALL_FOR_AGENTS.md#upgrade).

## 2. CLI standalone

No agent platform, just shell + MCP-aware editor.

```bash
bun install -g github:garrytan/gbrain#stable
gbrain init --pglite --no-embedding
```

> **Reinstalled over an existing brain?** The install runs no scripts. The first command applies schema migrations; if upgrade migrations remain pending ([#218](https://github.com/garrytan/gbrain/issues/218)), run `gbrain apply-migrations --yes --no-autopilot-install` (then `gbrain doctor` on exit 1). Fallback: `git clone https://github.com/garrytan/gbrain.git ~/gbrain && cd ~/gbrain && GBRAIN_NO_AUTOPILOT_INSTALL=1 bun install && bun link`.

Init suggests Supabase for repos > 1000 markdown files. For Postgres first, run the ladder:

```bash
gbrain init --prefer-postgres    # env URL → Supabase token discovery → local Postgres → opt-in docker → PGLite
```

To switch engines later (see [Move a PGLite brain to Postgres](guides/move-to-postgres.md)):

```bash
gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --json   # PGLite → Postgres: prints plan, exits 3; approve with --yes --expect <plan_hash>
gbrain migrate --to pglite                                        # Postgres → PGLite (rare; brains without write history)
```

If Postgres access breaks at runtime, `gbrain engine status --probe` diagnoses it and `gbrain db-repair` repairs it ([ENGINES.md](ENGINES.md)). For shared multi-user HTTP MCP deployments, follow **[Tutorial: set up GBrain as your company brain](tutorials/company-brain.md)**.

Optional provider setup: keys live in `~/.gbrain/config.json` (file-plane routed via `gbrain config set <KEY> <value>`) or env vars. Keyword retrieval needs none of these keys; set them only after approving text disclosure and cost:

```bash
export VOYAGE_API_KEY=pa-...          # default embedding (voyage-4) + reranker (rerank-3-lite) — one key
export OPENAI_API_KEY=sk-...          # alternative embeddings; also powers automatic fact extraction + chat models
export ANTHROPIC_API_KEY=sk-ant-...   # automatic fact extraction + chat models; also improves search via query expansion
```

On a `--no-embedding` brain, adding a key alone does not enable embeddings — after reviewing provider disclosure, dimension choice, and cost, activate explicitly with `gbrain init --force --embedding-model voyage:voyage-4`. `gbrain config get <key>` redacts secrets by default (`--raw` prints the value). Chat features use Anthropic, else OpenAI (other providers need a `models.*` pin); without keys, memory comes from `## Facts` fences and `remember`.

The autopilot daemon sources `~/.gbrain/env` (0600, honors `GBRAIN_HOME`, supports secret-manager lookups like `VOYAGE_API_KEY="$(op read ...)"`, #5196); re-run `gbrain autopilot --install` after edits. To switch embedding providers on an existing brain, preview the work and cost before approving a migration (do not repoint existing vectors at a different model); follow [`skills/migrations/v0.46.3.0.md`](../skills/migrations/v0.46.3.0.md) and [`docs/guides/embedding-migration.md`](guides/embedding-migration.md).

Common follow-ups:

```bash
gbrain import ~/my-knowledge --no-embed  # bulk-import markdown (omit --no-embed once embeddings are enabled)
gbrain sync --watch                      # live-sync a git repo (autopilot mode)
gbrain autopilot --install               # background daemon for nightly enrichment
```

**Wire this same local brain into your coding agent** — zero server, zero token:

```bash
gbrain setup claude-code   # Claude Code
gbrain setup codex         # Codex
```

The agent spawns `gbrain serve` behind gbrain's launcher (`<gbrain config dir>/hook-launcher/gbrain-hook`) so the session directory's `bunfig.toml` and `.env` never load (`--no-hooks` skips hooks). `gbrain setup claude-code` registers `--surface starter --advertise verbs` (37-tool starter surface plus opt-in `household`, `action-policy`, and `skills` packs via `request_tools`, advertising the 7 memory verbs plus `get_page`, `correct` and `request_tools`); `gbrain setup codex` registers `--surface core` (25 pure memory tools, <5K tokens) because Codex does not reload its tool list. Pass `--surface full` ([tool catalog](TOOL_CATALOG.md)) or `--surface verbs` (7 memory verbs; [MEMORY_VERBS v1](protocol/MEMORY_VERBS_v1.md)). See [MCP tool reference](mcp/TOOL_REFERENCE.md), [CLI reference](CLI_REFERENCE.md), and **[Give your coding agent a memory](tutorials/connect-coding-agent.md)**.

## 3. MCP server (any MCP client)

```bash
gbrain serve --surface starter    # stdio MCP (37-tool starter; core = 25 tools, full = every op)
gbrain serve --http               # HTTP MCP with OAuth 2.1 + admin dashboard
gbrain mcp expose                 # publish serve --http on your Tailscale tailnet (HTTPS + user service)
```

`gbrain mcp expose` publishes the HTTP server on your Tailscale tailnet as a user service (`--funnel` opts in to cloud agents; see [remote MCP](guides/remote-mcp.md)). **Say to your agent:** *"use my brain over mcp"* — *"put my brain on tailscale"*.

**Wire a coding agent to a remote brain in one command** (`gbrain connect` prints setup or `--install` wires and smoke-tests it):

```bash
gbrain auth create "claude-code"
gbrain connect https://your-host/mcp --token gbrain_xxx                      # Claude Code (default)
gbrain connect https://your-host/mcp --token gbrain_xxx --agent codex        # Codex (env-var bearer)
gbrain connect https://your-host/mcp --agent perplexity --oauth --register   # Perplexity (OAuth)
```

Per-client guides in [`docs/mcp/`](mcp/): [Claude Code](mcp/CLAUDE_CODE.md), [Codex](mcp/CODEX.md), [Claude Desktop](mcp/CLAUDE_DESKTOP.md), [ChatGPT](mcp/CHATGPT.md), [Perplexity](mcp/PERPLEXITY.md), [Hermes](mcp/HERMES.md), [Grok Build](mcp/GROK.md), [opencode](mcp/OPENCODE.md), [OpenClaw](mcp/OPENCLAW.md), [Claude Cowork](mcp/CLAUDE_COWORK.md), and [deploy patterns](mcp/DEPLOY.md). The HTTP server ships with an admin SPA at `/admin`, an SSE feed at `/admin/events`, DCR-style client registration, scope-gated `read`/`write`/`admin` access, and rate limiting.

## Thin-client mode

Connect to someone else's brain without running a local engine (see [`docs/architecture/topologies.md`](architecture/topologies.md#storing-the-oauth-secret)):

```bash
# Put GBRAIN_REMOTE_CLIENT_SECRET=<client_secret> in chmod 600 ~/.gbrain/.env
# (plain KEY=VALUE, no `export` prefix) or your service/harness environment so
# the secret stays out of command-line arguments and shell history, then run:
gbrain init --mcp-only \
  --issuer-url https://brain-host.example:3001 \
  --mcp-url https://brain-host.example:3001/mcp \
  --oauth-client-id <client_id>
# Accepts flags --issuer-url / --mcp-url / --oauth-client-id / --oauth-client-secret
# or env vars GBRAIN_REMOTE_ISSUER_URL / GBRAIN_REMOTE_MCP_URL /
# GBRAIN_REMOTE_CLIENT_ID / GBRAIN_REMOTE_CLIENT_SECRET.
```

`init --mcp-only` does not save a matching `GBRAIN_REMOTE_CLIENT_SECRET` to `~/.gbrain/config.json` and does not write `~/.gbrain/.env`, so keep the variable in `chmod 600 ~/.gbrain/.env` (or `$GBRAIN_HOME/.gbrain/.env`) or in each later process's environment.

## Verifying the install

```bash
gbrain setup verify               # brain, write/recall round-trip, surface, wiring and hook; exits non-zero on failure
gbrain doctor --json              # full health check
gbrain models                     # which AI models are configured for what
gbrain models doctor              # 1-token probe per configured model (when API keys are set)
```

Full identity workspaces (`gbrain bootstrap`) use `gbrain bootstrap verify`. On a thin client, `gbrain setup verify` probes the remote `/health` and skips local checks. If anything is yellow, `gbrain doctor` names the fix; see [docs/GBRAIN_VERIFY.md](GBRAIN_VERIFY.md) for manual checks.

## Troubleshooting

### PGLite crashes at startup (`RuntimeError: Aborted()`)

This crash (often after a macOS upgrade) is **not** a macOS/WASM incompatibility — an unclean shutdown tore the data dir's WAL and replay fails. Recovery ladder (full details in [docs/ENGINES.md](ENGINES.md#troubleshooting-startup-abort-runtimeerror-aborted)):

1. **Auto-repair (default):** run any gbrain command — gbrain copies the brain folder, resets the WAL and rebuilds the indexes, then run `gbrain doctor`.
2. **Manual repair:** `gbrain pglite-repair --dry-run`, then `gbrain pglite-repair --yes`.
3. **Restore or start over:** restore an archive from `gbrain backup create` if you have one. Otherwise `gbrain reinit-pglite` moves the damaged brain aside, starts an empty one and prints how to add your note folders again.
4. **Switch engines:** Supabase or native Homebrew Postgres + pgvector.
