# Healthcheck system

How we know whether a hosted runtime (Harness or Brain/Memory) is
working — what we measure, where the state lives, how it surfaces in
the UI, and what each operator-facing status word actually means.

> **Audience.** Engineers + operators + AI agents touching health code,
> reading dashboards, or triaging incidents. The companion *scoping*
> doc is [`docs/plans/healthcheck.md`](plans/healthcheck.md); read
> that for the why-we-built-it-this-way.

## TL;DR

- **Two probes**: L1 (machine alive — platform-owned: Docker
  `HEALTHCHECK` / Fly `services.checks`); L2 (workload responding —
  mothership-owned: an auth'd call on the runtime's existing data
  plane).
- **Pure derivation**: `HealthDerivation.derive/1` combines L1 + L2 +
  history into a single `:healthy | :degraded | :starting |
  :unreachable | :unknown` status.
- **Single source of truth**: `machine_health` rows in Postgres (one
  per `machines.id`; both Harness and Memory machines share the
  table since the unified-machines refactor). Updated only on
  transitions; current state queryable from anywhere.
- **PubSub for change notifications** (not state). LiveView reads from
  DB on mount, gets pushes on transitions.
- **No auto-recovery in V1**. Monitor surfaces state and *recommends*
  actions; operators run them via mix tasks.

## The four status fields and what each one means

There are **four distinct status fields** in the system. They overlap
in the dictionary but mean different things in code. Operators see all
four; conflating them causes incidents.

| Field | Module | Atoms | What it answers |
|---|---|---|---|
| **L1: machine_health/2** | `MachineAdapter` callback | `:healthy`, `:unhealthy`, `:starting`, `:unknown` | "What does the platform say about this container/VM?" Docker daemon's verdict via `.State.Health.Status`, or Fly's check engine via `services.checks[].status`. |
| **L2: app_health/1** | runtime context (`Memories.app_health/1`, `Harnesses.app_health/1`) | `:ok`, `:degraded`, `:unreachable`, `:not_paired`, `:unknown` | "Did our auth'd probe to the runtime succeed and return what we expected?" Probe traffic uses each runtime's existing data plane (OAuth on /mcp for Memory; channel-token gateway HTTP for OpenClaw). |
| **Derived: health.status** | `HealthDerivation.derive/1` | `:healthy`, `:degraded`, `:starting`, `:unreachable`, `:unknown` | "What's the truth, combining L1 + L2 + recent history?" This is the value the UI pill displays. |
| **Lifecycle: machine.status** | `machines.status` (the unified compute table) | `:pending`, `:provisioning`, `:running`, `:degraded`, `:upgrading`, `:stopped`, `:destroying`, `:destroyed` | "What does the operator/worker *want* this machine to be doing?" Drives provisioning, upgrade, destroy workflows. |

**The duplicate `:degraded` between machine.status and health.status
is intentional** but means very different things:

- `machine.status: :degraded` — the lifecycle worker observed a
  failure during a state transition (e.g., provision failed). Drives
  recovery workflows.
- `health.status: :degraded` — the monitor observed the machine is
  not currently responding correctly. Drives the UI pill.

A machine can be `machine.status: :running, health.status: :degraded`
(operator wants it running; right now it's not working). Or
`machine.status: :degraded, health.status: :healthy` (provision had a
hiccup but the machine eventually came up fine). Read both columns,
not just one.

## Data flow

```
            ┌──────────────────────────────────────────────────┐
            │ HealthMonitor (single GenServer in supervisor)  │
            │   :tick every 30s (jittered first tick)          │
            │   for each running machine, in parallel:         │
            └─────────────┬────────────────────────────────────┘
                          │
            ┌─────────────┴──────────────┐
            ▼                            ▼
   ┌─────────────────────┐     ┌─────────────────────────┐
   │ L1: adapter probe   │     │ L2: runtime probe       │
   │  - Docker:          │     │  - Memories:            │
   │    `docker inspect` │     │    mcp_call(tools/list) │
   │    .State.Health    │     │    via cached OAuth     │
   │  - Fly:             │     │  - Harnesses:           │
   │    GET machines/:id │     │    auth'd gateway HTTP  │
   │    checks[]         │     │                         │
   └──────────┬──────────┘     └────────────┬────────────┘
              │                             │
              └──────────────┬──────────────┘
                             ▼
            ┌──────────────────────────────────────┐
            │ HealthDerivation.derive/1 (pure)     │
            │   {l1, l2, prev_status,              │
            │    consecutive_failures}             │
            │   →  %{status, reason, layer}        │
            └─────────┬────────────────────────────┘
                      │
                      ▼
            ┌──────────────────────────────────────┐
            │ Persistence (always)                 │
            │  UPDATE machine_health SET           │
            │    last_probed_at, consecutive_failures │
            └─────────┬────────────────────────────┘
                      │
                      ▼ (only on transition)
            ┌──────────────────────────────────────┐
            │  UPDATE machine_health SET status,   │
            │    reason, layer                     │
            │  INSERT machine_health_transitions   │
            │  Phoenix.PubSub.broadcast            │
            │    machine_health:<machine_id>       │
            └─────────┬────────────────────────────┘
                      │
                      ▼
            ┌──────────────────────────────────────┐
            │ HealthRecovery.recommend/1 (pure)    │
            │   → :none | :restart_app |           │
            │     :restart_machine | …             │
            │ V1: log only, do not execute         │
            └──────────────────────────────────────┘
```

## Where state lives

| State | Storage | Lifetime | Written by | Read by |
|---|---|---|---|---|
| **Current health status** | `machine_health` (Postgres row, 1:1 with `machines.id`) | Until machine destroyed (cascade delete) | Monitor on transition | LiveView mount, mix tasks, anything else |
| **Health transition history** | `machine_health_transitions` (append-only) | Until machine destroyed (cascade delete) | Monitor on transition | Operators during incidents, retrospectives |
| **Per-probe details** | Logger output, structured fields | Log retention (24h–7d typical) | Monitor every tick | `journalctl` / Fly logs / log aggregator |
| **Cached OAuth access tokens** | Monitor's GenServer state map | Until next deploy or 55-min TTL | Monitor on first probe per machine | Monitor on subsequent probes |
| **Reaper liveness** | Monitor's GenServer state (`last_tick_at`) | Process lifetime | `:tick` handler | `HealthMonitor.status/0`, `mix gbrain.healthcheck.status` |

**Postgres is the source of truth.** Phoenix.PubSub is *only* a
notification bus; no state lives in it.

## Hysteresis (when does the pill flip?)

Asymmetric — slow to enter `:degraded`, faster to leave:

- **Enter `:degraded`**: 3 consecutive non-`:healthy` derivations.
  Single transient probe failures don't transition the pill.
- **Recover `:degraded → :healthy`**: 2 consecutive `:healthy`
  derivations.
- **Counter behavior**: `consecutive_failures` increments per
  non-healthy tick, resets to 0 on a healthy tick.
  `consecutive_successes` is the mirror — increments per healthy
  tick, resets to 0 on non-healthy. Both columns live on
  `machine_health`.
- **The monitor passes the counters that already include this tick**
  to `derive/1` (so the function can compare against the threshold
  directly).
- **`:starting` doesn't recover hysteresis** — boot grace bypasses
  the streak check; the next healthy tick after `:starting`
  recovers immediately.

Why asymmetric: customers want to see "back up" fast (1 minute
recovery, not 1.5). Operators want to be *slow* to flag false
positives (3 minutes before alarm). 30s tick × these thresholds
matches that.

## Decision matrix — what `derive/1` returns

```
Inputs: l1 (machine), l2 (app), prev_status, consecutive_failures

Rule 1: l1 == :starting           → :starting (boot grace)
Rule 2: l2 == :not_paired         → :starting (pairing in progress)
Rule 3: l1 == :unhealthy          → :degraded (machine layer)
Rule 4: l1 == :unknown AND
        l2 == :unknown            → :unknown (no signal anywhere)
Rule 5: l1 == :healthy AND
        l2 == :ok                 → :healthy
Rule 6: l1 == :healthy AND
        l2 in [:degraded, :unreachable] AND
        consecutive_failures >= 3 → :degraded (app layer)
Rule 7: l1 == :healthy AND
        l2 in [:degraded, :unreachable] AND
        consecutive_failures < 3  → prev_status (still healthy if it was)
Rule 8: any other ambiguous       → prev_status (hold on to last known)
```

The `:layer` field on the result tells operators *which* layer caused
the current status — `:machine`, `:app`, `:both`, or `nil`.

## Boot timeline (what happens from `+ New Brain` click to green pill)

```
t=0       User clicks "+ New Brain", Stripe checkout completes
t=1       Memory row inserted; ProvisionMemory worker enqueued
t=2-5     MachineAdapter.create_volume + create_machine
t=5-15    Container boots (Postgres init + gbrain init + serve start)
t=15-18   Pairing dance: mothership reads bootstrap token from log,
          mints OAuth client_credentials, stores on memory_machines
t=18      Worker calls HealthMonitor.probe_now(machine_id) — out-of-band
          one-shot probe (don't wait for next tick)
t=18-19   First probe: L1 = :starting (still in grace), L2 = :not_paired
          (race possible if probe fires before pairing write commits)
t=19      Derive returns :starting, write health row with status=:starting
t=20-30   Subsequent ticks (or probe_now retry): L1 transitions to :healthy
          when grace expires; L2 transitions to :ok once mcp_call works
t=~30     First :healthy derivation, transition row inserted, PubSub
          broadcast, UI flips pill from "Starting up" to "Running"
```

UX target: pill goes green within ~30s of provision completion. Post-
provision one-shot probe avoids the worst case where you wait a full
30s tick after pairing finishes.

## Configuration: where each thing is set

### Per runtime image (Dockerfile)

Required for L1 probe to function:

```dockerfile
# Memory (gbrain runtime) → /health
# Harness (openclaw runtime) → /healthz
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/healthz || exit 1
```

The path differs by upstream: gbrain (Memory) exposes `/health`,
openclaw (Harness) exposes `/healthz`. Use whichever the runtime
actually serves; the L2 probe in `Memories.app_health/1` /
`Harnesses.app_health/1` matches.

**Principle: don't conflict with the framework's endpoint.** When
an upstream already serves a liveness route, probe it rather than
add our own at the same path or override it. Reserve our
`/gbrain/*` namespace for routes that don't exist upstream (notes,
cron) so the surfaces stay distinct and we never shadow a
framework's behavior.

If a runtime image lacks `HEALTHCHECK`, `Adapters.Docker.machine_health/2`
returns `:unknown` and the monitor logs a `WARN` line per probe.
Operator surface: `mix gbrain.brain.info` flags it as
"image missing HEALTHCHECK directive."

### Per Fly machine (adapter create_machine config)

```elixir
services: [
  %{
    ports: [...],
    checks: [
      %{
        type: "http",
        method: "GET",
        path: "/healthz",  # or "/health" for the gbrain runtime
        interval: "15s",
        timeout: "3s",
        grace_period: "30s"
      }
    ]
  }
]
```

Set in `Adapters.Fly.create_machine/2`. Same grace window as Docker
(30s) — chosen to cover gbrain's ~10s boot with margin.

### Mothership-side (config, env, application supervisor)

- Tick interval: **30s** (`HealthMonitor` module attribute, single
  source).
- Per-probe timeout: **10s** (hard limit via `Task.async_stream`).
- Max concurrency per tick: **16** simultaneous probes.
- OAuth token cache TTL: **55 minutes** (5-min margin against upstream
  60-min default).
- Hysteresis thresholds: **3** to degrade, **2** to recover.
- Stagger first tick: random `:rand.uniform(30_000)` ms to avoid
  cold-start storm on mothership restart.

These live as module attributes on `HealthMonitor`, not config-file
secrets. Change them in code if reality demands it.

## Lifecycle integration — when does the monitor probe?

The monitor inspects `machine.status` (lifecycle/intent) before each
probe and skips machines that aren't supposed to be running:

| `machine.status` | Probe? | Why |
|---|---|---|
| `:pending` | No | No machine yet |
| `:provisioning` | No | But ProvisionWorker calls `probe_now/1` on completion |
| `:running` | Yes | Normal case |
| `:degraded` | Yes | So we can detect recovery |
| `:upgrading` | Yes | Mid-recreate, probes track new container coming up |
| `:stopped` | No | Operator paused it |
| `:destroying` | No | Don't probe a vanishing machine |
| `:destroyed` | No | Row will cascade-delete |

When `machine.status` transitions away from "probe yes" to "probe no,"
the monitor's next tick stops touching that machine. No explicit
deregistration needed.

## OAuth token caching (L2 probe optimization)

L2 probes for Memory use OAuth `client_credentials`. Naive
implementation = mint a fresh token per probe = ~200 token mints/min
at fleet size. That's wasteful: tokens are valid for 1 hour.

Monitor caches per-memory-id:

```elixir
%{
  access_token: "gbrain_at_...",
  access_token_expires_at: ~U[2026-05-09 17:55:00Z],   # mint_time + 55m
  ...
}
```

Cache rules:

- **Mint** on first probe per machine.
- **Reuse** until 55 minutes after mint.
- **Refresh** on first probe after `expires_at`.
- **Invalidate on 401** from `/mcp`: re-mint, retry probe **once**.
  Avoid retry loops by treating second 401 as `:unreachable`.
- **Cache is monitor-internal.** `Memories.mcp_call/3` (used by Notes
  UI, external proxy) does NOT share this cache — those callers mint
  fresh per request, which is fine because they're not on the hot path.

## Recovery actions (V1 = alert-only)

`HealthRecovery.recommend/1` is a pure function that maps derived
state + attempt counts to a recommended action:

| Derived state | Attempts so far | Recommendation |
|---|---|---|
| `:healthy` or `:starting` | n/a | `:none` |
| `:degraded`, layer `:app` | 0 or 1 prior | `:restart_app` |
| `:degraded`, layer `:app` | 2+ prior | `:alert_operator` |
| `:degraded`, layer `:machine` | 0 or 1 prior | `:restart_machine` |
| `:degraded`, layer `:machine` | 2+ prior | `:recreate_machine` |
| `:unreachable` | n/a | `:alert_operator` |
| `:unknown` | n/a | `:none` (be conservative) |

**V1 does not execute these recommendations.** The monitor logs them:

```
[health] Memory 4 status=:degraded recommend=:restart_app reason="app degraded for 3 ticks"
```

Operators see them via `mix gbrain.brain.info` and run the action by
hand if appropriate. Auto-execution lands in a follow-up phase only
after the recommendations have been trustworthy in production for
weeks.

## UI translation layer

Internal status atoms ≠ user-facing labels. `GBrainWeb.Workspace.HealthPill`
is the single translation point:

| Internal `health.status` | UI text | Visual |
|---|---|---|
| `:healthy` | "Running" | green |
| `:starting` | "Starting up" | amber |
| `:degraded` | "Has problems" | orange |
| `:unreachable` | "Offline" | red |
| `:unknown` | "Status unknown" | grey |

If status changes, change the pill component, not the underlying atom.
Internal vocabulary stays tight; UI vocabulary stays approachable.

## Operator surface

### `mix gbrain.brain.info BRAIN=<id>`

Adds a "Health" section showing:

```
Health
  status                 healthy
  reason                 (none)
  layer                  (none)
  consecutive_failures   0
  last_probed_at         2s ago
  L1 (machine_health)    healthy
  L2 (app_health)        ok
  Reaper                 alive, last tick 4s ago
```

Same for `mix gbrain.harness.info`.

### `mix gbrain.healthcheck.status`

One-shot global view: is the monitor alive, when did it last tick,
how many machines did it probe, how many are degraded/unreachable.

```
Reaper                 alive
last_tick_at           2026-05-09 17:48:32 UTC
last_tick_age          7s
last_tick_duration     243ms
machines_probed        12
healthy                10
degraded               2
unreachable            0
```

If reaper hasn't ticked in >90s, `mix gbrain.healthcheck.status`
prints a loud warning — that's the system telling on itself.

## Failure modes the monitor catches

| Symptom | Pill shows | Likely cause |
|---|---|---|
| L1=`:unhealthy`, L2=`:unreachable` | `:degraded` (layer=`:both`) | Workload crashed; container's HEALTHCHECK CMD failing |
| L1=`:healthy`, L2=`:unreachable` (3+) | `:degraded` (layer=`:app`) | Workload running but specific service (gbrain serve) wedged; supervisord may have given up |
| L1=`:healthy`, L2=`:degraded` (3+) | `:degraded` (layer=`:app`) | App responding but not correctly — DB connection lost, dependency timing out, OAuth provider issue |
| L1=`:starting` for >30s | `:starting` indefinitely | Boot grace expired and Fly/Docker hasn't seen a single passing check — usually means the workload didn't bind its port. Check logs. |
| L1=`:unknown`, L2=`:unknown` | `:unknown` | No HEALTHCHECK directive in image OR adapter API down OR network partition |
| Reaper not ticking | `mix gbrain.healthcheck.status` warns | Monitor crashed silently. Supervisor should restart; if not, check application supervisor config |

For deeper debugging: `mix gbrain.brain.exec BRAIN=<id> -- <cmd>` to
inspect the container; logs via Fly/Docker for the per-probe details
that aren't in the DB.

## What this system does NOT do (deferred or explicitly out of scope)

- **Auto-recovery execution** — V1 is alert-only. Recommendations
  logged + surfaced; operators run actions.
- **Customer-visible notifications** — UI pill flip only. No email,
  no in-app banner. Notifications land in a separate phase with
  per-tenant prefs.
- **Multi-node monitor sharding** — Single monitor instance. If we
  ever run multiple BEAM nodes, shard by `hash(machine_id) % N` then.
- **Per-runtime probe cadence tuning** — Single 30s tick for all
  runtimes. Revisit if a runtime needs different.
- **Long-term metric retention** — Logs cover the 24h-post-incident
  window. Prometheus integration when/if we want longer.
- **Sub-second drop detection** — Polling is at 30s tick + 60s
  hysteresis (a real failure flips the pill within ~90s, not
  instantaneously). If sub-second matters later, that's the axis
  to revisit; weigh it against the operational simplicity of a
  single GenServer + a Postgres row.
- **Probe payload size caps** — Cap not enforced in V1. If a runtime
  ever returns a giant `/health` body that bloats logs, add a cap.
  Not worth designing around now.

## See also

- [`docs/plans/healthcheck.md`](plans/healthcheck.md) — scoping doc with
  implementation order and decision rationale.
- [`docs/architecture.md`](architecture.md) — where health fits in the
  layered architecture.
- [`docs/harness-failure-modes.md`](harness-failure-modes.md) — failure
  shapes the monitor surfaces.
- [`CLAUDE.md`](../CLAUDE.md) — Terminology, key modules, code rules.
