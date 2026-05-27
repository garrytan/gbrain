# Managed harness architecture

The definitive structural reference for what a **brain** (a managed
harness) actually is — at the OS, the file system, the runtime image,
and the mothership boundary.

If you're picking up any issue in the [#249 lockdown epic][249] or the
[#256 fleet-mode epic][256] and need a mental model fast, read this
doc end-to-end first. It's the picture that everything else (the
runbooks, the issues, the implementation PRs) hangs on. The
companion to this doc is [`docs/runbooks/brain-ops.md`][brain-ops]:
this doc describes the system; that one describes what to do when
the system is broken.

[249]: https://github.com/overtonxyz/gbrain/issues/249
[256]: https://github.com/overtonxyz/gbrain/issues/256
[brain-ops]: ../runbooks/brain-ops.md

## Reading order

If you've never opened this doc before, skim in this order:

1. [Three views of a harness](#three-views-of-a-harness) — pick the one that matches what you're doing
2. [The three-user model](#the-three-user-model) — root / platform / tenant
3. [The /data layout](#the-data-layout) — volume contract
4. [The mothership ↔ harness boundary](#the-mothership--harness-boundary) — what crosses the wire
5. [File inventory](#file-inventory) — every load-bearing file in the harness
6. [Multi-runtime architecture](#multi-runtime-architecture) — what's generic vs runtime-specific
7. [Decision matrix: I'm adding a new file/dir/env-var](#decision-matrix-im-adding-a-new-filediren-var) — where it goes
8. [Per-PR doc-update discipline](#per-pr-doc-update-discipline) — the rule for keeping this current

The rest of this doc is reference material. Jump to whichever section
matches the thing you're touching.

## Three views of a harness

Same object, three frames you'll hit depending on the work:

| View | What you see | When you care |
|---|---|---|
| **Compute** | A Fly Machine (or Docker container in dev) with a volume mounted at `/data`. Addressable via `GBrain.Machines.http_get/post/exec`. Lifecycle states: `pending → provisioning → running → degraded → stopped → destroyed`. | Provisioning, recreating, networking, health probes. See [`docs/architecture.md`][arch] + [`docs/healthcheck.md`][healthcheck]. |
| **Runtime** | An OS — Debian inside a container. Three users (root, platform, tenant — see #263), supervisord as PID 1, the runtime daemon (openclaw today) under it. One volume at `/data` carrying everything that survives a restart. | Container internals: Dockerfile changes, entrypoint, the user model, sudoers, capabilities, the runtime daemon's config. |
| **Agent** | An openclaw gateway running on `:18789` speaking JSONRPC over HTTP/WS to the mothership, plus a `gbrain` MCP server (`gbrain serve`) speaking MCP to the agent itself. State on the volume: notes, sessions, paired-device tokens, cron jobs. | Anything talking to the agent or reading its state: chat, notes, cron, the workspace UI. See [`docs/openclaw-protocol.md`][protocol]. |

[arch]: ../architecture.md
[healthcheck]: ../healthcheck.md
[protocol]: ../openclaw-protocol.md

The compute view is hidden behind `GBrain.Machines`; the agent view
is hidden behind `GBrain.Harnesses.OpenClaw.*`. The runtime view is
what this doc spends most of its time on.

## The three-user model

> **Status:** design intent for **newly-provisioned brains** post-[#263][263].
> Current state: existing brains run a single `gbrain` user (uid
> 1001). The mothership-side adapter retains backwards-compat — it
> detects which layout a brain is on and wraps `exec` accordingly.
> Migration of existing brains is deferred per [#249's 2026-05-27 scope cut][249].

[263]: https://github.com/overtonxyz/gbrain/issues/263

The iPhone mental model: iron-clad system tier, agent-editable
config with rules enforced at the app layer, user data on
backed-up volumes. **Three users on every harness container:**

| User | Purpose | What it can do |
|---|---|---|
| **root** | Supervisord parent + entrypoint chown at boot. Dormant after startup. | Anything. We don't run agent code here. |
| **platform** | Mothership's identity inside the container. Default for `Harnesses.exec`. | Sudos UP to root for kernel-y things (`supervisorctl restart`). Sudos DOWN to tenant for tenant-state ops. Writes mothership-owned files under `/data/platform/`. |
| **tenant** | Customer playground. openclaw, postgres, gbrain, autopilot run here. Agent tool_use shells land here. | No sudo. Reads/writes anything under `/data/tenant/`. Cannot touch `/data/platform/`, `/opt/*`, `/etc`, or escape its uid. |

Sudoers (post-#263):

```
# /etc/sudoers.d/platform
platform ALL=(root, tenant) NOPASSWD: ALL
tenant   ALL=(ALL) NOPASSWD: (nothing)
```

`platform` can `sudo` to root (rare) or `sudo -u tenant <cmd>` (for
tenant-state operations the mothership wants to perform without
running as root). `tenant` cannot escalate. Audit trail in
`/var/log/auth.log`.

**Parameterized UIDs** (LinuxServer.io pattern). Pinned defaults at
the image but exposed as Dockerfile ARGs so a future runtime image
or per-tenant variant can override without forking the user
contract:

```dockerfile
ARG PLATFORM_UID=1001
ARG PLATFORM_GID=1001
ARG TENANT_UID=1002
ARG TENANT_GID=1002
```

**Keep the same defaults across all runtime images** so a volume
could in principle survive a runtime swap. If a future image needs
to change a uid number, the entrypoint detects + re-chowns
(idempotent boot pass already handles this — see invariant 4 in
[`harness-runtime-invariants.md`][invariants]).

[invariants]: ../runbooks/harness-runtime-invariants.md

### Three permission layers stack

The user model is the **OS-level fence**. Two more layers sit
above it:

| Layer | What it controls | Where it lives |
|---|---|---|
| **Linux user perms** ([#263][263]) | Which files each identity can read/write. Sudo escalation. | `useradd`, `chown`, `chmod`, `/etc/sudoers.d/*` in the Dockerfile + entrypoint. |
| **openclaw tool policy** ([#264][264]) | Which tools the LLM can call. The agent-action fence. | `tools.profile` + `tools.alsoAllow` + `tools.deny` in `mothership.json` (mothership-stamped at boot). |
| **Kernel posture** ([#253][253]) | Which syscalls the container can make. Which capabilities it holds. Which mounts are read-only. | Fly machine spec (`Adapters.Fly.create_machine/2`): `--cap-drop ALL` + selective re-add, seccomp profile, read-only `/opt`. |

[264]: https://github.com/overtonxyz/gbrain/issues/264
[253]: https://github.com/overtonxyz/gbrain/issues/253

The contract that falls out: **anything inside `/data/tenant/` is
fair game for the agent to mutate; mothership promises the
*system* always recovers and *user data* always restores.** That's
what lets us keep the tenant surface hackable without the brain
falling over weekly.

## The /data layout

> **Status:** design intent for newly-provisioned brains post-[#263][263].
> Current state: single `/data/.openclaw/` + `/data/.gbrain/` layout
> chowned to `gbrain`. See [legacy layout](#legacy-layout-pre-263)
> for the existing-brain reality and the back-compat boundary the
> mothership maintains.

One volume mounted at `/data`. Three storage zones under it:

```
/data                  root:root            755   mount point
/data/platform/        platform:platform    750   mothership-owned state
/data/tenant/          tenant:tenant        700   customer + agent state
/data/lost+found/      root:root            -     ext4 artifact (not data)
```

`$HOME=/home/<user>` symlinked to `/data/<user>` so conventional tool
paths (`~/.config/foo`, `~/.bun/`) land on the volume automatically:

```dockerfile
RUN ln -s /data/platform /home/platform && ln -s /data/tenant /home/tenant
```

### What goes where

**`/data/platform/` — mothership-owned, mothership-writable, tenant-unreadable.**

Files the mothership owns. Tenant identity inside the container has
no read or write access (mode 750 with owner = group = platform).
Backed up by Fly volume snapshots ([#252][252]); recoverable on
restore.

| Path | What | Writer | Reader |
|---|---|---|---|
| `/data/platform/mothership.json` (post-[#251][251]; conceptual today) | Platform-controlled openclaw config — auth tokens, model defaults, tool policy. | mothership at every boot via entrypoint stomp | openclaw daemon |
| `/data/platform/.openclaw/identity/` | Device identity tokens (mothership-pairing creds). | openclaw daemon on first run | openclaw daemon |
| `/data/platform/.openclaw/devices/` | Paired-device registry. | openclaw daemon | openclaw daemon |

[251]: https://github.com/overtonxyz/gbrain/issues/251
[252]: https://github.com/overtonxyz/gbrain/issues/252

**`/data/tenant/` — tenant-owned, tenant-writable, platform-can-sudo-to-write.**

Everything the customer or the agent touches. Mode 700 with
owner = group = tenant; mothership reaches it via
`sudo -u tenant` when it needs to (rare — usually only for
operator-initiated diagnostics).

| Path | What | Writer | Reader |
|---|---|---|---|
| `/data/tenant/pg/` (post-#263 from `/data/.gbrain/pg/`) | PostgreSQL 17 data directory. Mode 0700 (postgres requires this). | postgres | gbrain MCP server, postgres |
| `/data/tenant/.openclaw/openclaw.json` | Tenant-editable openclaw config. Channels, custom MCP servers, per-agent additions. Mothership stomps its owned keys at every boot ([#251][251]) but the file itself is tenant-writable so `openclaw mcp set` etc. still work. | tenant (openclaw CLI) + mothership (key stomps only) | openclaw daemon |
| `/data/tenant/.openclaw/agents/main/sessions/` | Chat transcripts. Each session is `<session-id>.jsonl` — `harness-<id>.jsonl` for the customer chat, `smoke-test.jsonl` for the smoke probe ([#265][265]). | openclaw daemon | openclaw daemon, mothership (read-only via exec) |
| `/data/tenant/.openclaw/agents/main/agent/auth-profiles.json` | Provider auth profiles. Currently carries the Anthropic API key when not running behind the proxy. | mothership (entrypoint) | openclaw daemon |
| `/data/tenant/notes/` (today: `/data/.gbrain/notes/` — via gbrain's MCP layer) | Markdown notes the agent reads + writes. The "brain's memory." | gbrain MCP server | gbrain MCP server, workspace UI |
| `/data/tenant/AGENTS.md` | Workspace bootstrap prompt — what the agent sees at session start. Hand-written today; could be templated. | tenant + mothership (rare) | openclaw daemon |
| `/data/tenant/.bun/`, `/data/tenant/.npm/` | Package-manager caches. Warm-only. Losing them costs a re-download. | tenant | tenant |

[265]: https://github.com/overtonxyz/gbrain/issues/265

**What's NOT on the volume (image-baked, lost on rebuild):**

| Path | What |
|---|---|
| `/opt/gbrain/` | gbrain source + bundled skills (post-[#250][250]: root-owned, read-execute only) |
| `/opt/gbrain-recipes/` | Hosted-mode recipes (markdown) |
| `/opt/openclaw-plugins/` | Our HTTP plugin (notes/cron/gbrain-call) |
| `/usr/local/bin/{openclaw,gbrain,gbrain-email-collector,openclaw-allowlist-add}` | CLIs and sudo wrappers |

[250]: https://github.com/overtonxyz/gbrain/issues/250

These are versioned with the runtime image and redeployed together.
If a future feature lets tenants install plugins or skills at
runtime, they land under `/data/tenant/.openclaw/plugins/` —
**never** under `/opt/`. See [`#250`][250] for the doctrine + the
fix that locks down `/opt/gbrain` as root-owned.

### Volume contract

What MUST persist across container restart / image redeploy:

- Everything under `/data/platform/` (mothership identity + paired devices)
- Everything under `/data/tenant/` (postgres, notes, sessions, configs)

What MAY be lost across restart (warm caches; losing them costs a
recompute, not data):

- `/data/tenant/.bun/`, `/data/tenant/.npm/`
- openclaw logs under `/data/tenant/.openclaw/logs/` (also tee'd to
  stdout)

What is image-baked and re-shipped on every redeploy:

- `/opt/*`, `/usr/local/bin/*`, `/etc/*`

### Legacy layout (pre-#263)

Existing brains today live under a single-user layout:

```
/data/.gbrain/pg/                       — postgres
/data/.openclaw/openclaw.json           — single config file
/data/.openclaw/agents/main/sessions/   — chat transcripts
/data/.openclaw/identity/               — device identity
/data/.openclaw/devices/                — paired devices
/data/AGENTS.md
```

All owned by `gbrain:gbrain` (uid 1001). No `/data/platform`
vs `/data/tenant` split. Mothership-side `Harnesses.exec/2`
detects this layout and wraps with `runuser -u gbrain` instead
of `runuser -u platform`. **The legacy layout works.** It's just
two tiers (root, gbrain) where the new layout is three (root,
platform, tenant) — and the agent runs as the same user that
writes the mothership-owned config, so there's no OS-level fence
between them.

The mothership keeps backwards-compat for existing brains
indefinitely — until either (a) they all get recreated for
unrelated reasons (drift, recovery, upgrade), or (b) a future
feature requires the new layout for existing brains, at which
point we file a migration issue.

## The mothership ↔ harness boundary

What crosses the wire between mothership and a single harness:

```
mothership                                       harness
──────────                                       ───────

GBrain.Harnesses.exec/2  ──── docker exec ────►  bash inside container
                          │   (dev)               (runs as platform or tenant)
                          │
                          └── Fly /exec      ────►  runuser -u <user> -- env HOME=/data <cmd>

GBrain.Machines.http_get  ─── HTTP /healthz ───►  openclaw gateway :18789
GBrain.Machines.http_post ─── HTTP /v1/...  ───►  openclaw gateway :18789
                                                  openclaw plugin :18790

GBrain.OpenClaw.subscribe ──── WS subscribe ───►  openclaw gateway :18789
                          ◄─── JSONRPC events ──  (sessions.messages.subscribe)

GBrain.OpenClaw.notes_*   ──── HTTP /gbrain/* ──► openclaw plugin :18790
                                                  (gates with HS256 JWT)

(provisioning only)
GBrain.Harnesses.provision ──► Adapters.Fly.create_machine/volume ─► Fly API ──► new container
                                                                     │
                                                                     └── inherits env vars
                                                                         GATEWAY_AUTH_TOKEN
                                                                         ANTHROPIC_BASE_URL
                                                                         ANTHROPIC_API_KEY
                                                                         (allow-list in machines.ex
                                                                          @tenant_env_allowlist)
```

### The `exec` API

`GBrain.Harnesses.exec/2` is the only sanctioned way to run a
command inside a brain container. Application code never calls
`Adapters.Docker.exec` or `Adapters.Fly.exec` directly. Web/CLI
never reaches into `GBrain.Infra.*` (enforced by `:boundary`).

```elixir
Harnesses.exec(harness, ["openclaw", "tasks", "list"])
# → defaults to as: :platform post-#263 (as: :gbrain on legacy brains)

Harnesses.exec(harness, ["psql", "-U", "tenant", "-d", "gbrain"], as: :tenant)
# → mothership reaches into tenant-owned space via sudo

Harnesses.exec(harness, ["supervisorctl", "restart", "openclaw-gateway"], as: :root)
# → rare; for ops that need real root (platform → sudo → root)
```

**Post-#263**, `:as` accepts `:platform | :tenant | :root | :gbrain`.
`:gbrain` is the legacy back-compat path; the adapter detects the
brain's layout (via `machine.image_ref` or a layout-version
heuristic) and routes accordingly.

**Pre-#263** (today), every `exec` wraps as `runuser -u gbrain --
env HOME=/data <cmd>` — see [invariant 1][invariant-1] for why the
HOME override matters.

[invariant-1]: ../runbooks/harness-runtime-invariants.md#1-uid-parity-between-supervised-workload-and-remote-exec

### Inbound: zero. Outbound only.

Brains don't initiate connections to the mothership for control. The
mothership initiates everything via `exec` or HTTP. The only
mothership-bound traffic from a brain is the **inference proxy**
(`ANTHROPIC_BASE_URL` points at the mothership proxy so the real
Anthropic key stays on the mothership — see [`docs/secrets.md`][secrets])
and standard outbound the agent makes (web fetches, GitHub, MCP
servers tenant has configured).

[secrets]: ../secrets.md

### The activity bus

`GBrain.Harnesses.AdminBus` is in-memory PubSub on the mothership.
Brain-side events (lifecycle transitions, chat sends/replies,
pairing attempts, chat errors) flow into it; `/ministry/harnesses/:id/activity`
and `mix gbrain.harness.tail` read from it. No historical buffer —
investigative tool, not an audit log. See [`docs/harness-debug.md`][debug].

[debug]: ../harness-debug.md

### Brain-metadata

Every brain carries a small metadata blob at a known location so
operator tools can introspect what it is without round-tripping the
mothership:

> **Status:** design intent post-#263. Today this is implicit (the
> image tag is the runtime; the layout is `/data/.openclaw/`).

```jsonc
// /data/platform/brain-metadata.json (post-#263)
{
  "runtime": "openclaw",          // | "hermes" | future
  "runtime_version": "2026.5.26", // pinned in Dockerfile ARG
  "layout_version": "v2",         // v1 = legacy /data/.openclaw, v2 = /data/{platform,tenant}
  "provisioned_at": "2026-05-27T12:00:00Z",
  "image_digest": "sha256:abc123..."  // resolved at create time (#258)
}
```

Generic across runtimes — any future runtime stamps this file with
its own `runtime` field. Mothership reads it for diagnostics; the
brain itself doesn't depend on it.

## File inventory

Every load-bearing file in the harness, where it lives, who owns
it, what reads + writes it. **If you add a new file the runtime
or mothership writes, add a row here in the same PR.**

| Path | Tier | Owner (post-#263) | Writer | Reader | Notes |
|---|---|---|---|---|---|
| `/data/platform/mothership.json` | Platform | platform:platform 640 | mothership (entrypoint, every boot) | openclaw daemon | Stamped from `GBrain.Harnesses.OpenClaw.Config.MothershipFields` ([#251][251]) |
| `/data/platform/.openclaw/identity/*` | Platform | platform:platform 600 | openclaw on first run | openclaw daemon | Device identity for mothership pairing |
| `/data/platform/.openclaw/devices/*` | Platform | platform:platform 600 | openclaw daemon | openclaw daemon | Paired-device registry |
| `/data/platform/brain-metadata.json` | Platform | platform:platform 640 | mothership (provisioning) | mothership, operator tooling | Runtime + layout introspection |
| `/data/tenant/.openclaw/openclaw.json` | Tenant | tenant:tenant 600 | tenant CLI (`openclaw mcp set` etc.) + mothership (key stomps only) | openclaw daemon | Tenant-editable; mothership stomps its owned keys every boot |
| `/data/tenant/.openclaw/agents/main/sessions/*.jsonl` | Tenant | tenant:tenant 600 | openclaw daemon | openclaw daemon, mothership (read via exec) | Chat transcripts. `smoke-test.jsonl` for #265 |
| `/data/tenant/.openclaw/agents/main/agent/auth-profiles.json` | Tenant | tenant:tenant 600 | mothership (entrypoint, if ANTHROPIC_API_KEY set) | openclaw daemon | Currently unused when mothership proxy is configured |
| `/data/tenant/pg/` | Tenant | tenant:tenant 700 | postgres | gbrain MCP, postgres | Single-tenant cluster, loopback-only |
| `/data/tenant/notes/` | Tenant | tenant:tenant | gbrain MCP server | gbrain MCP server, workspace UI | The brain's memory |
| `/data/tenant/AGENTS.md` | Tenant | tenant:tenant 644 | tenant | openclaw daemon (session bootstrap) | Workspace prompt |
| `/data/tenant/.bun/`, `/data/tenant/.npm/` | Tenant (warm) | tenant:tenant | tenant | tenant | Package-manager caches; rebuildable |
| `/opt/gbrain/` | System | root:root 755 (post-[#250][250]) | nobody at runtime | gbrain CLI invocation | Source baked at image build |
| `/opt/openclaw-plugins/openclaw-to-gbrain-host/` | System | root:root | nobody at runtime | openclaw daemon (loads as plugin) | Our HTTP plugin |
| `/opt/gbrain-recipes/` | System | root:root | nobody at runtime | openclaw daemon (recipe matcher) | Hosted-mode recipes |
| `/etc/sudoers.d/platform` | System | root:root 440 | nobody at runtime | sudo | `platform ALL=(root, tenant) NOPASSWD: ALL` |
| `/etc/supervisor/conf.d/services.conf` | System | root:root 644 | nobody at runtime | supervisord | `user=tenant` per program |
| `/usr/local/bin/entrypoint.sh` | System | root:root 755 | nobody at runtime | docker/Fly init | Idempotent boot script |
| `/usr/local/bin/openclaw-allowlist-add` (post-[#264][264]) | System | root:root 755 | nobody at runtime | tenant via `sudo -u platform` | Plugin-allowlist append helper |

**Legacy layout** (existing brains): collapse `/data/platform/` and
`/data/tenant/` into a single `/data/.openclaw/` + `/data/.gbrain/`
tree, all owned by `gbrain:gbrain`. Same file roles, single user.

## The openclaw config split

> **Status:** the doctrine + the implementation land in [#251][251]. Today
> the entrypoint already stomps a set of known fields in `openclaw.json`
> at every boot; #251 codifies *which* fields and moves the source of
> truth into a typed Elixir module.

openclaw's config file is one JSON blob. Two ownership scopes live
inside it:

| Scope | Examples | Who writes |
|---|---|---|
| **Mothership-owned** | `gateway.auth.token`, `models.providers.anthropic-via-mothership.*`, `agents.defaults.model`, `tools.profile`/`alsoAllow`/`deny`, `plugins.allow` (mothership plugins only) | Mothership, via entrypoint stomp every boot |
| **Tenant-owned** | `channels.*` (Telegram bot tokens etc.), `mcp.servers.<custom>` (anything the tenant `openclaw mcp set`s), `agents.list[N].identity`, `session.*` | Tenant, via `openclaw mcp set` and friends |

### Why a single file (and not two with `$include`)

The clean architecture would be two physical files — `mothership.json`
owned 640 by platform (tenant can read for resolution, can't write)
and `openclaw.json` owned 600 by tenant — merged at openclaw boot.

**That doesn't work with openclaw's current `$include` semantics.**
`deepMerge` direction means the importing file overrides the
imported one, so:

- Tenant's `openclaw.json` `$include`ing `mothership.json` → tenant
  can shadow any mothership key (wrong direction)
- Inverting → requires `OPENCLAW_CONFIG_PATH` pointed at
  `mothership.json`, but openclaw writes back to its primary — and
  the primary is platform-owned. Tenant `openclaw mcp set` would
  EACCES.

Neither include direction gives "mothership-protected + tenant-writable"
without an upstream openclaw patch. **We're not patching upstream**
(verified 2026-05-27).

### What actually ships (per #251)

1. **Single physical file** at `/data/tenant/.openclaw/openclaw.json`,
   tenant-owned, tenant-writable.
2. **`GBrain.Harnesses.OpenClaw.Config.MothershipFields`** — Elixir
   module declaring exactly which keys are mothership-owned.
3. **Entrypoint at every boot stomps those keys** with current
   mothership values. The jq block in `entrypoint.sh` today
   becomes a generated script from `MothershipFields`.
4. **`mothership.json` does NOT exist on disk** — it's a conceptual
   cut. Source of truth lives in mothership code; on-disk reality
   is one file.
5. **Tenant CAN mid-session corrupt mothership-owned keys** via
   `jq` (the OS layer can't prevent it; both writes are tenant-owned).
   Mitigations:
   - openclaw auto-restarts on crash (supervisord), re-stamps on boot
   - Mothership can force a restart: `Harnesses.exec(h,
     ["supervisorctl", "restart", "openclaw-gateway"], as: :root)`
   - Security audit at boot ([#264][264]) catches drift

### What we lose vs the imagined file-split

- File-ownership protection against mid-session writes
- Visible "audit trail on disk" of mothership's intent (now lives
  in code, not in a file)

### What we gain

- No upstream openclaw dependency
- Single source of truth (one file, one writer per key)
- Same restart-recovery story as today
- Mental-model clarity via `MothershipFields` — which keys are
  mothership-owned is a code answer, not "read the entrypoint
  and grep `jq`"

Full key inventory: see [#251][251]'s body and the
`GBrain.Harnesses.OpenClaw.Config.MothershipFields` module once it
lands.

## The tool-policy model

> **Status:** lands in [#264][264]. The doctrine is generic ("mothership
> controls the agent-permission policy in its owned config keys");
> the implementation is openclaw-specific.

openclaw has a three-knob permission surface:

| Knob | What | Our posture |
|---|---|---|
| **Sandbox** (`agents.defaults.sandbox.mode`) | Runs tool calls in a sub-container (Docker backend) | **Off.** The outer Fly machine IS our sandbox; docker-in-docker is too much complexity. |
| **Tool policy** (`tools.profile` + `tools.alsoAllow` + `tools.deny`) | What tools the LLM can call. `deny` always wins. | **Our agent-permission layer.** Mothership-owned in mothership.json keys; tenant can extend per-agent `alsoAllow` in their portion of openclaw.json. |
| **Elevated** (`tools.elevated.*`) | Exec-only escape hatch from sandbox | **Off** (sandbox is off; elevated is meaningless). |

### `profile + alsoAllow` (the layered shape)

openclaw's tools schema lets each scope (global / per-agent) set
EITHER `allow` OR `alsoAllow`, never both — but **across scopes**
the two merge. That's the coexistence primitive:

```jsonc
// mothership-owned keys in openclaw.json (mothership stamps at boot)
{
  "agents": { "defaults": { "sandbox": { "mode": "off" } } },
  "tools": {
    "profile": "minimal",
    "alsoAllow": ["group:fs", "group:web", "group:runtime", "group:sessions", "group:memory"],
    "deny": [],
    "elevated": { "enabled": false }
  }
}
```

Tenant can extend their own per-agent block:

```jsonc
// tenant-owned keys in openclaw.json
{
  "agents": {
    "list": [
      { "identity": "research-assistant",
        "tools": { "alsoAllow": ["github:repo:read", "fetch:host:planning.gov.example"] } }
    ]
  }
}
```

Mothership baseline + tenant additions, neither overwrites the
other. The OS layer (single file, tenant-writable) means a careful
tenant agent could still `jq` over the mothership-owned keys; the
mitigation is restart + boot-time audit (#264), not OS perms.

### `openclaw security audit --fix --json` at boot

Runs once at the end of the entrypoint, after configs are in place.
Findings go to mothership logs via a `GBrain.HarnessControl.SecurityAudit`
capability. Auto-fixable findings (chmod on credential files,
flipping `channels.*.groupPolicy` to allowlist, redaction-on)
self-remediate. Everything else is read-only — surfaces as warnings
the operator can triage.

The audit does NOT block boot — we want the brain up even when the
audit complains; the findings flow into `harness_security_findings`
for operator review.

### Plugin allowlist split

openclaw's `plugins.allow` is a single array — no scope split.
Tenants need to add their own plugins without touching the
mothership-managed entries. Solution (per #264): a sudo wrapper
script.

```
# /usr/local/bin/openclaw-allowlist-add (root:root 755)
# sudoers: tenant ALL=(platform) NOPASSWD: /usr/local/bin/openclaw-allowlist-add
```

Tenant runs `sudo -u platform openclaw-allowlist-add my-plugin`.
The wrapper validates (`my-plugin` lives under
`/data/tenant/.openclaw/plugins/`; doesn't shadow a mothership
plugin name) and appends to a tenant-additions file the next
entrypoint merges into `plugins.allow` at boot.

## Multi-runtime architecture

OpenClaw is the runtime today. Hermes (or any other gbrain-flavored
runtime) is the next one we'd add. The structural decisions in this
doc are runtime-agnostic by design — what this section makes
explicit is **which decisions are generic vs runtime-specific**, and
**how to add a new runtime without rethinking the foundations**.

### Generic (true for any harness runtime)

These primitives live un-namespaced (or under `GBrain.Harnesses.*`
generic modules). Every future runtime reuses them as-is:

- `/data/{platform, tenant}/` storage layout + volume contract
- Three-user model (root / platform / tenant) + sudoers + parameterized UIDs
- `brain-metadata.json` shape (with a `runtime: "openclaw" | "hermes" | ...` field)
- Backup/restore primitives (tar `/data` + pg_dumpall under `/data/tenant/pg/`)
- Cohort-wave rollout discipline + smoke as halt condition
- Kernel hardening (drop caps, seccomp, read-only `/opt`)
- Egress mediator (when it exists — doesn't care which runtime)
- Wrapper-script pattern for narrow tenant capabilities
- `Harnesses.exec/2` API (and the `:as => :platform | :tenant | :root` opt)
- `GBrain.Machines` compute facade (provision, http_get/post, exec)
- `GBrain.Harnesses.SmokeTest` dispatcher (post-#265) — the generic interface

### Runtime-specific

These live under `GBrain.Harnesses.<Runtime>.*` (openclaw today,
future hermes parallel). Each runtime ships its own implementations:

| Concern | OpenClaw module path | Hermes equivalent |
|---|---|---|
| Daemon config writer + key inventory | `GBrain.Harnesses.OpenClaw.Config.MothershipFields` (post-[#251][251]) | `GBrain.Harnesses.Hermes.Config.MothershipFields` |
| Tool-policy schema + agent-permission writes | `GBrain.Harnesses.OpenClaw.Policy` (post-[#264][264]) | `GBrain.Harnesses.Hermes.Policy` (hermes's permission model is likely different — file shape will differ) |
| Plugin / extension model | `openclaw-allowlist-add` wrapper script (post-[#264][264]) | `hermes-allowlist-add` (if hermes has an extension model that needs it) |
| Smoke implementation | `GBrain.Harnesses.OpenClaw.SmokeTest` (post-[#265][265]) | `GBrain.Harnesses.Hermes.SmokeTest` |
| Security audit invocation | `GBrain.Harnesses.OpenClaw.SecurityAudit` (post-[#264][264]) | `GBrain.Harnesses.Hermes.SecurityAudit` |
| Runtime image | `docker/runtimes/openclaw/{Dockerfile,entrypoint.sh,supervisord.conf}` | `docker/runtimes/hermes/...` |
| Mothership-side protocol | `GBrain.Harnesses.OpenClaw.*` (JSONRPC over HTTP/WS) | `GBrain.Harnesses.Hermes.*` (whatever hermes speaks) |

### How to add a new runtime (checklist)

1. **Create `docker/runtimes/<new-runtime>/`** with `Dockerfile` +
   `entrypoint.sh` + `supervisord.conf`. Follow the **same three-user
   model + /data layout + parameterized UID defaults** as openclaw
   so a volume could in principle survive a runtime swap.
2. **Add `lib/gbrain/harnesses/<new_runtime>/`** Elixir namespace
   with the runtime-specific protocol code, config writers, smoke
   implementation, policy module, security audit module.
3. **Register the runtime in `GBrain.AgentControl.client_for/1`**
   dispatch.
4. **Add the runtime's plan-frontmatter shape** if it needs
   different image params, default capabilities, etc.
5. **Add a per-runtime "Brain ops recipes" subsection** to
   [`docs/runbooks/brain-ops.md`][brain-ops] for runtime-specific
   failure shapes. Most failure modes are generic (volume EACCES,
   gateway timeout, inference returning errors) and live in the
   generic recipes; runtime-specifics get their own subsection.
6. **`mix gbrain.runtime.fly_setup <new-runtime>`** — create the
   registry Fly app.
7. **Update this doc**: add the new runtime to the table in
   [Runtime-specific](#runtime-specific) above. Add a row to the
   [File inventory](#file-inventory) for any new system files the
   runtime image installs under `/opt/` or `/usr/local/bin/`.

The structural decisions (user model, /data layout, volume contract,
exec API, smoke discipline) are **already** runtime-agnostic. This
checklist is what makes that promise explicit.

## Decision matrix: I'm adding a new file/dir/env-var

When you're about to add something to the harness, walk this table
to figure out where it belongs:

| You're adding... | Where it goes | Owner | Notes |
|---|---|---|---|
| A new **CLI tool** baked into every brain (like `openclaw-allowlist-add`) | `/usr/local/bin/<name>` in the Dockerfile | root:root 755 | Image-baked. Rebuild + republish to update. |
| A new **OpenClaw plugin** the mothership ships | `/opt/openclaw-plugins/<name>/` (COPY from `packages/`) | root:root | Add to `plugins.allow` in mothership-owned keys. |
| A new **tenant-installable plugin** path | `/data/tenant/.openclaw/plugins/` (tenant creates) | tenant:tenant 700 | Tenant uses `sudo -u platform openclaw-allowlist-add <name>` ([#264][264]). |
| A new **piece of mothership-owned config** (token, default model, tool-policy entry) | A key in openclaw.json under one of the mothership-stomped key paths | tenant:tenant 600 (tenant writes the file; mothership stomps the keys) | Add to `GBrain.Harnesses.OpenClaw.Config.MothershipFields` (post-[#251][251]). Document in [File inventory](#file-inventory). |
| A new **piece of tenant-editable config** (custom MCP server, channel) | A key in openclaw.json **not** in the mothership-stomped set | tenant:tenant 600 | Tenant writes via `openclaw mcp set` etc. Mothership leaves it alone. |
| A new **piece of mothership-only state** (identity, paired devices, ops bookkeeping) | A file under `/data/platform/` | platform:platform 640 | Backed up via Fly snapshots ([#252][252]). |
| A new **piece of tenant data** (notes, attachments, session jsonl, application DB) | A file under `/data/tenant/` | tenant:tenant 700 | Backed up via Fly snapshots ([#252][252]); restic offsite per [#266][266]. |
| A new **environment variable the mothership wants the brain to read** at boot | Add to `@tenant_env_allowlist` in `lib/gbrain/machines.ex` **and** `build_env/2`. | n/a | **Security review event.** See [`docs/secrets.md`][secrets]. |
| A new **secret pattern** (new provider/platform key shape) | Add to `GBrain.Secrets.@patterns` | n/a | Without the pattern, neither the boot self-check nor the code-red alarm will recognize the key shape if it ever leaks. |
| A new **HEALTHCHECK target** for a sidecar | Each `docker/runtimes/<id>/Dockerfile` must declare a HEALTHCHECK. CI greps for it. | n/a | See [`docs/healthcheck.md`][healthcheck]. |
| A new **operation that crosses the harness boundary** (event type, capability, exec target) | A module under `GBrain.HarnessControl.*` + an event type if it emits | n/a | See [`docs/harness-control.md`][harness-control]. CI invariants enforce. |
| A new **plan attribute that implies a billing/access decision** | Register in [`docs/authorization-policies.md`][authz] with a regression test that pins it | n/a | Not docs; not convention; an actual enforcement gate. |
| A new **migration of state on the volume** | This is the [#257][257] problem — "runtime migrations for per-tenant state changes" is currently agent-handled ad-hoc. File a comment on [#257][257] if your work pushes us toward needing a structured story. | n/a | Currently no framework. |

[266]: https://github.com/overtonxyz/gbrain/issues/266
[257]: https://github.com/overtonxyz/gbrain/issues/257
[harness-control]: ../harness-control.md
[authz]: ../authorization-policies.md

If your addition doesn't fit any row above, you're either inventing
a new category (in which case: update this table in the same PR
that ships the change) or you're trying to put state in the wrong
tier (in which case: revisit which tier you should be writing to,
not work around it).

## Per-PR doc-update discipline

**Every PR that affects runtime behavior updates the relevant
doc(s) in the same commit.** No "I'll document it later."

Concretely:

| Change shape | Doc(s) updated |
|---|---|
| New file path the runtime writes | [File inventory](#file-inventory) row added, with owner + writer + reader |
| New user / new permission on existing file | [The three-user model](#the-three-user-model) updated; file-inventory owner column updated |
| New mothership-stomped openclaw key | [The openclaw config split](#the-openclaw-config-split) inventory; `MothershipFields` module |
| New ability for tenant / new sudo entry | [The three-user model](#the-three-user-model) sudoers block |
| New failure mode encountered | New row in [`harness-runtime-invariants.md`][invariants] Common failure shapes table + a recipe in [`brain-ops.md`][brain-ops] if it's a tenant-symptom |
| New mix task for operating brains | Reference in [`brain-ops.md`][brain-ops] + cross-link from this doc |
| New runtime (hermes, etc.) | [Multi-runtime architecture](#multi-runtime-architecture) table + new docs/runbooks subsection per the checklist |
| Plan attribute with authz implication | New row in [`docs/authorization-policies.md`][authz] |
| New env var stamped on tenant | `@tenant_env_allowlist` + `build_env/2` + [`docs/secrets.md`][secrets] |

The architecture doc + the brain-ops runbook stay current with
`main`. A drift between them and the running system is a bug to
file, not a fact to live with.

## Related

- [`docs/runbooks/brain-ops.md`][brain-ops] — the operator's
  diagnostic + recovery runbook. Companion to this doc.
- [`docs/runbooks/harness-runtime-invariants.md`][invariants] —
  load-bearing rules the runtime container must satisfy. Read
  before editing `docker/runtimes/<id>/`.
- [`docs/runbooks/runtime-image.md`](../runbooks/runtime-image.md) —
  build/publish/verify the per-runtime Docker images.
- [`docs/architecture.md`][arch] — the broader system architecture
  (data model, adapter pattern, lifecycle, boundaries).
- [`docs/secrets.md`][secrets] — the five-layer defense keeping real
  provider/platform keys out of tenant containers.
- [`docs/healthcheck.md`][healthcheck] — the two-layer probes and
  how the sidebar status pill is derived.
- [`docs/harness-control.md`][harness-control] — the mothership ↔
  harness API surface. Capability modules, event types, transports.
- [`docs/openclaw-protocol.md`][protocol] — every JSONRPC method the
  mothership calls on the openclaw runtime.
- [`docs/harness-debug.md`][debug] — the three mix tasks
  (`info`, `ask`, `exec`, `tail`) for triaging a specific brain.
- [`docs/harness-failure-modes.md`](../harness-failure-modes.md) —
  living catalog of failure shapes across mothership ↔ machine ↔
  claw ↔ image.
- Issue [#249][249] — managed-harness lockdown epic
- Issue [#256][256] — fleet-mode operating model epic
