# Managed harness — structural reference

This file is the **definitive structural reference** for a brain: what
processes run inside, what state lives where, who can write what, and
which configs the mothership owns vs the tenant. It's intentionally
narrow — for the broader product mental model see [`PLAN.md`](../../PLAN.md)
and `CLAUDE.md`. For the system architecture (layer rules, Machines
facade, adapter pattern) see [`docs/architecture.md`](../architecture.md).

> This file is a **stub**. Full coverage (three-user model, /data
> volume contract, file inventory, decision matrix, runtime-add
> checklist) lands with issue #267. Today it only carries the
> **openclaw config split** contract from #251 — the one section
> that's load-bearing before #267 ships.

## openclaw config split (mothership-owned vs tenant-owned keys)

### The shape

A brain runs **one** physical `openclaw.json` on its persistent
volume (`~/.openclaw/openclaw.json`, currently `/data/.openclaw/...`
pre-#263, will move to `/data/tenant/.openclaw/...` post-#263). The
file is tenant-writable — openclaw itself writes back to it, and the
agent can `jq` it mid-session.

Mothership owns a small set of keys inside that file. The contract:

- The **truth** about which keys are mothership-owned lives in
  [`GBrain.Harnesses.OpenClaw.Config.MothershipFields`](../../lib/gbrain/harnesses/open_claw/config/mothership_fields.ex).
- The entrypoint script
  ([`docker/runtimes/openclaw/entrypoint.sh`](../../docker/runtimes/openclaw/entrypoint.sh))
  re-stamps those keys on **every** container boot, merging on top of
  whatever's already in the file (`. as $base | $base + {...}`) so
  tenant-owned keys survive.
- The jq block in the entrypoint is **generated** from
  `MothershipFields.entrypoint_block/0`. A CI test
  ([`mothership_fields_test.exs`](../../test/gbrain/harnesses/open_claw/config/mothership_fields_test.exs))
  fails the build if the embedded block drifts from the module.
- To change what gets stamped: edit `MothershipFields`, then run
  `mix gbrain.runtime.entrypoint.gen`, commit both files.

### Why not two physical files?

The original `#251` framing called for a file split: a
`mothership.json` (platform-owned, 640) plus `openclaw.json`
(tenant-owned), with openclaw's `$include` directive merging them at
load time. We verified against openclaw main (2026-05-27) that this
**does not work** without an upstream patch:

- openclaw's `$include` resolution uses `deepMerge(included, rest)`
  where the **importing** file overrides the **imported** file. Putting
  `$include: mothership.json` inside the tenant's openclaw.json lets
  the tenant shadow mothership keys — wrong direction.
- Inverting (mothership.json as primary, `$include`ing the tenant's
  file) requires pointing `OPENCLAW_CONFIG_PATH` at mothership.json,
  which breaks tenant **writes** — openclaw writes back to its primary,
  which would now be platform-owned.

So: one physical file, mothership stomps. Loss vs the imagined split:
the tenant **can** still corrupt mothership-owned keys mid-session.
Recovery story:

1. openclaw auto-restarts on crash via supervisord; entrypoint re-stamps
   on boot.
2. Mothership can force a restart:
   `Harnesses.exec(h, ["supervisorctl", "restart", "openclaw-gateway"], as: :root)`.
3. The boot-time security audit (post-#264) catches drift and reports.

The trade is "no upstream openclaw dependency + much simpler" against
"mid-session writes survive until next restart." Same restart-recovery
story we already had.

### Inventory

The inventory below is generated from `MothershipFields.stamped_keys/0` plus
`MothershipFields.out_of_band_stamps/0`. If you're staring at one of these
keys in a brain and it doesn't match what's in the module, you've found a
drift bug — open an issue.

| Key path in `openclaw.json` | Mothership-owned? | Why |
|---|---|---|
| `gateway.mode` | yes | platform policy — local gateway (no remote relay) |
| `gateway.bind` | yes | platform policy — bind lan so mothership can reach over 6PN/loopback |
| `gateway.auth.mode` | yes | platform policy — token auth required (Phase 2 invariant) |
| `gateway.auth.token` | yes (env) | `GATEWAY_AUTH_TOKEN` — mothership-issued shared secret per brain |
| `gateway.remote.token` | yes (env) | `GATEWAY_AUTH_TOKEN` — same token; remote handshake on a future relay |
| `models.mode` | yes (conditional) | platform policy — `"merge"` when the mothership proxy is enabled |
| `models.providers.anthropic-via-mothership.baseUrl` | yes (env) | `ANTHROPIC_BASE_URL` — mothership inference proxy URL |
| `models.providers.anthropic-via-mothership.apiKey` | yes (env) | `ANTHROPIC_API_KEY` — per-brain minted `gbi_*` token |
| `models.providers.anthropic-via-mothership.api` | yes | platform policy — `anthropic-messages` wire protocol |
| `models.providers.anthropic-via-mothership.models` | yes | platform-pinned model entries (`contextWindow` + `maxTokens` load-bearing for the anthropic transport) |
| `agents.defaults.model` | yes (conditional) | platform default — flips between proxy and direct based on env |
| `agents.defaults.pdfModel` | yes (conditional) | platform default — same as `agents.defaults.model` |
| `agents.defaults.timeoutSeconds` | yes | platform default — 600s per agent run |
| `discovery.mdns.mode` | yes | platform policy — mDNS off (multi-tenant leakage prevention) |
| `plugins.allow` | yes | platform allow-list of vendored plugins (`acpx` + `openclaw-to-gbrain-host`) |
| `plugins.load.paths` | yes | platform-controlled load path for `openclaw-to-gbrain-host` |
| `skills.allowBundled` | yes | platform-curated bundled-skill catalog (server-friendly subset) |
| `agents.list[].identity`, `agents.list[].groupChat`, `agents.list[].tools.alsoAllow` | **NO** | tenant-owned (per-agent customizations) |
| `channels.*` | **NO** | tenant-owned (Telegram bot tokens, etc.) |
| `session.*`, `messages.*`, `commands.*` | **NO** | tenant-owned (runtime state) |
| `mcp.servers.<custom>` | **NO** | tenant adds these |
| `plugins.allow` entries beyond mothership-baked | **NO** | tenant plugins (out of scope until #264 wraps the split) |

**Out-of-band** (mothership-owned, lives outside `openclaw.json`):

| What | Where | Why |
|---|---|---|
| `mcp.servers.gbrain` | `~/.openclaw/mcp/` via `openclaw mcp set gbrain` | separate openclaw config layer; mothership-injected |
| `mcp.servers.garryslist` | `~/.openclaw/mcp/` via `openclaw mcp set garryslist` (env-gated to GL org) | per-org platform injection |
| `auth-profiles.json` | `~/.openclaw/agents/main/agent/auth-profiles.json` | `ANTHROPIC_API_KEY` for the `anthropic:default` profile, in its own file with mode 600 |

### Adding a new mothership-owned key

1. Add an entry to `MothershipFields.stamped_keys/0` (path, source, why).
2. Add the corresponding jq fragment to `MothershipFields.jq_filter/0`.
3. If the new key needs a new env var, also:
   - Add the var to `lib/gbrain/harnesses.ex`'s `build_env/2`.
   - Add the var to the `@tenant_env_allowlist`.
   - If it's a real platform secret, add its shape to
     `GBrain.Secrets.@patterns` and add a fixture to the per-vendor
     contract test (see [`docs/secrets.md`](../secrets.md)).
4. Add an `--arg` (or `--argjson`) line in
   `MothershipFields.entrypoint_block/0` so the entrypoint passes it
   to jq.
5. Run `mix gbrain.runtime.entrypoint.gen` to regenerate the
   entrypoint, then commit both the module and the regenerated
   `entrypoint.sh`.
6. Update the inventory table above.

### Removing a key from mothership ownership

Removing a key from `MothershipFields.stamped_keys/0` means the tenant
can now set (and shadow) that key freely. This is a security-relevant
change — call it out in the PR description, and check whether the key
is something the tenant should be able to set. Most of the keys above
are mothership-owned for a load-bearing reason (auth, transport, mDNS
leakage); be deliberate.

### Future: per-runtime parallel modules

When Hermes (or any future runtime) lands, it gets its own
`GBrain.Harnesses.Hermes.Config.MothershipFields` following the same
structural pattern (Elixir module is truth + entrypoint generated +
drift test). The keys + filter shape will differ; the discipline does
not. The generic primitives (three-user model, /data layout, exec API,
backup story) stay un-namespaced and land in their own sections of
this doc per #267.
