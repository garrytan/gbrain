# GBrain for OpenClaw

Local keyless knowledge graph and persistent memory for OpenClaw over a single
supervised loopback HTTP MCP server — zero Bun, zero API keys, zero PGLite
multi-session `lock_held` conflicts.

## What this plugin does

Once at OpenClaw gateway startup (with zero steady-state `/mcp` polling so
unattended idle upkeep is never starved):

1. Locates an existing `gbrain` binary (`binaryPath`, `PATH`, or standard user
   bin directories) or downloads the GitHub SLSA-attested raw `stable` release
   binary for macOS arm64 or Linux x64 glibc into `~/.gbrain/bin/gbrain`.
2. Creates a keyless local PGLite brain (`gbrain init --pglite --no-embedding --non-interactive`)
   if no brain exists yet (refusing if `DATABASE_URL` or `GBRAIN_DATABASE_URL`
   is set or if the host is a thin client).
3. Adopts an existing supervised local HTTP daemon (never restarting it) or
   starts one supervised loopback server (`gbrain mcp expose --no-tailscale --yes --surface core`,
   25 core memory tools; on headless/container hosts lacking launchd/systemd,
   manages the child process cleanly and tears it down on gateway stop).
4. Verifies loopback listener identity (`/health` + supervised status), mints
   one least-privilege `read,write` bearer key per OpenClaw profile (respecting
   owner revocation without auto-re-minting), and transactionally writes
   `mcp.servers.gbrain` via `mutateConfigFile` without overwriting remote URLs,
   OAuth entries, `${ENV}` templates, `$include` blocks, or sibling servers.
5. Registers a fail-closed `before_prompt_build` brain-first reminder on owner
   sessions (skipping groups, channels, relays, webhooks, non-owner senders,
   workspaces with `.gbrain-context-disabled`, or hosts where `gbrain-turn-rule`
   is already actively loaded).

## Configuration

Only three optional settings are exposed under `plugins.entries.gbrain.config`:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `port` | integer (1024–65535) | `8787` | Loopback port for the local GBrain HTTP MCP server |
| `binaryPath` | string | auto | Explicit path to a pre-installed `gbrain` binary |
| `brainFirstHook` | boolean | `true` | Enable the per-turn brain-first reminder hook |

## Power tier (`gbrain-context-engine`)

For deterministic context folding (`unfold`) and `tail_ephemeral` prompt-cache
optimization, install Tier 2 (`plugins/gbrain-context-engine/`) from the
[GBrain repository](https://github.com/garrytan/gbrain/blob/master/docs/mcp/OPENCLAW.md).
Both tiers share the same local HTTP server cleanly.
