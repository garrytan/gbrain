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
- **One writer, many subscribers.** Health is a system-level model,
  not a per-render concern. Recovery, alerts, billing, ops dashboards,
  and the LiveView pill all subscribe to the same persisted row +
  PubSub event stream. There is exactly one writer at a time per
  database (current guard: `Phoenix.Endpoint.server?/2` gates the
  monitor's child spec; future guard: Postgres advisory-lock leader
  election — see "Scaling roadmap").
- **Provider-neutral end to end.** L1 goes through `MachineAdapter`
  (Docker today, Fly today, bare metal or anything else tomorrow);
  L2 is plain HTTP. The mothership owns the prober — we never
  subscribe to a hosting provider's events as our primary signal.
- **No auto-recovery.** Monitor surfaces state; operators read it via
  `mix gbrain.brain.info` and run remediation by hand.

## The four status fields and what each one means

There are **four distinct status fields** in the system. They overlap
in the dictionary but mean different things in code. Operators see all
four; conflating them causes incidents.

| Field | Module | Atoms | What it answers |
|---|---|---|---|
| **L1: machine_health/2** | `MachineAdapter` callback | `:healthy`, `:unhealthy`, `:starting`, `:unknown` | "What does the platform say about this container/VM?" Docker daemon's verdict via `.State.Health.Status`, or Fly's check engine via `services.checks[].status`. |
| **L2: app_health/1** | runtime context (`Memories.app_health/1`, `Harnesses.app_health/1`) | `:ok`, `:degraded`, `:unreachable`, `:unknown` | "Did the runtime's anonymous liveness endpoint return what we expected?" Plain HTTP `GET` against the framework's own liveness route — `/health` for upstream gbrain (Memory), `/healthz` for openclaw (Harness). Network is the auth (Docker loopback in dev, Fly 6PN private in prod). Auth'd MCP/RPC stays on the actual data plane (notes, search, exec), not on liveness. |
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

## Architectural principles

These are the load-bearing rules. Bend any of them and the bug
classes they prevent come back.

### 1. Health is a model, not a render artifact

The persisted `machine_health` row is *the* source of truth for
"what's the system's view of this machine right now." The LiveView
pill is one of many subscribers; recovery workers, alert emails,
billing-pause logic, and ops dashboards all read the same row + the
same `{:health_change, derived}` PubSub events. **Don't probe
on-demand from a render path.** A pull-on-mount design starves every
non-rendering subscriber and re-introduces "what does N think
right now" inconsistency between actors.

### 2. Exactly one writer per database, ever

Multiple writers into the same model produces flap, lost transitions,
and contradictory broadcasts — the failure shape captured in
[`docs/harness-failure-modes.md`](harness-failure-modes.md) under
"Multiple HealthMonitors racing on the same DB."

Today's guard: `lib/gbrain/application.ex` only adds
`GBrain.HealthMonitor` to the supervisor children when
`Phoenix.Endpoint.server?/2` is true. `mix run -e ...`, mix tasks,
and the test env (`server: false`) don't start a duplicate.

That guard handles "accidentally booted the OTP app for a oneliner"
but not "two `phx.server` processes against the same DB" (which
will happen when we run multiple BEAMs for HA). The future guard
(advisory-lock leader election) is in the scaling roadmap below.

### 3. Provider-neutral end to end

Dev runs Docker. Today's prod runs Fly. Tomorrow may run bare metal,
Kubernetes, Hetzner, anything. The probe abstraction must hold:

- **L1** goes through `MachineAdapter.machine_health/2` — adapter
  decides how to ask the platform. New providers add a new adapter.
- **L2** is plain HTTP `GET /health` (or `/healthz`) over the
  private network — every platform has private networking; no
  provider-specific calls.
- **We never subscribe to a hosting provider's event stream as our
  primary health signal.** Tempting at scale (Fly emits machine
  state changes; could just listen) — and explicitly rejected,
  because it locks us to one provider for the most-touched piece
  of operational machinery. If a future optimization wants to feed
  *into* our writer from a Fly event stream, that's fine —
  same writer, same row, same broadcast — but the probe path must
  still work without it.

### 4. PubSub carries notifications; Postgres carries state

`Phoenix.PubSub` events (`{:health_change, derived}`) tell
subscribers "something changed, go re-read." They don't carry state
themselves and they're not durable. A subscriber that missed an
event because it was starting up just reads the current row on
mount. **Don't optimize this by stuffing state into the event** —
the state churn between two events with two PubSub-stale subscribers
is unbounded; the row is bounded.

### 5. Status atoms are typed; don't pass strings or guess

Four distinct vocabularies (table at top of this doc). The crash
that produced the "joke" UI failure earlier was a `status_pill`
called with the *raw* `:healthy` atom instead of the *derived*
`:running`. Internal atoms and customer-facing labels live behind
explicit translation functions; if you find yourself doing
`to_string/1` on a status atom outside the translation layer,
something's wrong.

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
   │    `docker inspect` │     │    GET /health          │
   │    .State.Health    │     │  - Harnesses:           │
   │  - Fly:             │     │    GET /healthz         │
   │    GET machines/:id │     │                         │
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
            └──────────────────────────────────────┘
```

## Where state lives

| State | Storage | Lifetime | Written by | Read by |
|---|---|---|---|---|
| **Current health status** | `machine_health` (Postgres row, 1:1 with `machines.id`) | Until machine destroyed (cascade delete) | Monitor on transition | LiveView mount, mix tasks, anything else |
| **Health transition history** | `machine_health_transitions` (append-only) | Until machine destroyed (cascade delete) | Monitor on transition | Operators during incidents, retrospectives |
| **Per-probe details** | Logger output, structured fields | Log retention (24h–7d typical) | Monitor every tick | `journalctl` / Fly logs / log aggregator |

**Postgres is the source of truth.** Phoenix.PubSub is *only* a
notification bus; no state lives in it.

## Hysteresis (when does the pill flip?)

One-sided: slow to enter `:degraded`, fast to leave.

- **Enter `:degraded`**: 3 consecutive non-`:healthy` derivations.
  Single transient probe failures don't transition the pill —
  protects operators from false alarms.
- **Recover `:degraded → :healthy`**: first `:healthy` tick. With a
  30s probe cadence, brief flicker is a 30s aesthetic blip, not
  worth dual-counter machinery.
- **Counter behavior**: `consecutive_failures` increments per
  non-healthy tick, resets to 0 on a healthy tick. The monitor
  passes the counter value that already includes this tick, so
  `derive/1` compares directly against `@degrade_threshold`.

## Decision matrix — what `derive/1` returns

```
Inputs: l1 (machine), l2 (app), prev_status, consecutive_failures

Rule 1: l1 == :starting           → :starting (boot grace)
Rule 2: l1 == :unhealthy          → :degraded (machine layer)
Rule 3: l1 == :unknown AND
        l2 == :unknown            → :unknown (no signal anywhere)
Rule 4: l1 == :healthy AND
        l2 == :ok                 → :healthy (recovers from any prior bad state)
Rule 5: l1 == :healthy AND
        l2 in [:degraded, :unreachable] AND
        consecutive_failures >= 3 → :degraded (app layer)
Rule 6: l1 == :healthy AND
        l2 in [:degraded, :unreachable] AND
        consecutive_failures < 3  → prev_status (still healthy if it was)
Rule 7: any other ambiguous       → prev_status (hold on to last known)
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
          mints OAuth client_credentials, stores on the memory row
          (used later for actual MCP data calls — not for liveness)
t=18      Worker calls HealthMonitor.probe_now(machine_id) — out-of-band
          one-shot probe (don't wait for next tick)
t=18-19   First probe: L1 = :starting (still in grace), L2 = :unreachable
          if /health isn't up yet
t=19      Derive returns :starting, write health row with status=:starting
t=20-30   Subsequent ticks (or probe_now retry): L1 transitions to :healthy
          when grace expires; L2 transitions to :ok once /health responds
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
- Hysteresis: **3 ticks** to degrade. Recovery is single-tick (any
  `:healthy` derivation flips the pill back).
- Tick reschedule happens at the **start** of `handle_info(:tick, ...)`,
  before any work that can raise. A transient crash on tick N still
  gets tick N+1 queued at the right interval (the supervisor restarts
  the GenServer and `init/1` schedules a fresh first tick).
- **Single-writer guard**: `lib/gbrain/application.ex` adds
  `GBrain.HealthMonitor` to the supervisor children only when
  `Phoenix.Endpoint.server?/2` returns true (set by `mix phx.server`
  / `PHX_SERVER=true`). Mix tasks, `mix run -e ...`, and the test
  env (`server: false`) don't start a duplicate. This handles
  "accidentally booted the OTP app" but not "two `phx.server`
  processes against the same DB" — the advisory-lock milestone in
  the scaling roadmap closes that gap.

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

## Recovery

There is none — operators read the status via `mix gbrain.brain.info`
and run remediation by hand (`mix gbrain.runtime.upgrade HARNESS=N`,
`mix gbrain.harness.exec` to poke at the gateway, etc.). Adding a
recovery layer is design space; until we have weeks of production
data showing the monitor's signals are trustworthy enough to drive
automated action, this stays manual.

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
```

Same for `mix gbrain.harness.info`.

## Failure modes the monitor catches

| Symptom | Pill shows | Likely cause |
|---|---|---|
| L1=`:unhealthy`, L2=`:unreachable` | `:degraded` (layer=`:both`) | Workload crashed; container's HEALTHCHECK CMD failing |
| L1=`:healthy`, L2=`:unreachable` (3+) | `:degraded` (layer=`:app`) | Workload running but specific service (gbrain serve) wedged; supervisord may have given up |
| L1=`:healthy`, L2=`:degraded` (3+) | `:degraded` (layer=`:app`) | App responding but not correctly — DB connection lost, dependency timing out, OAuth provider issue |
| L1=`:starting` for >30s | `:starting` indefinitely | Boot grace expired and Fly/Docker hasn't seen a single passing check — usually means the workload didn't bind its port. Check logs. |
| L1=`:unknown`, L2=`:unknown` | `:unknown` | No HEALTHCHECK directive in image OR adapter API down OR network partition |

For deeper debugging: `mix gbrain.brain.exec BRAIN=<id> -- <cmd>` to
inspect the container; logs via Fly/Docker for the per-probe details
that aren't in the DB.

## Threat model — what L2 protects (and what it doesn't)

The L2 probe is **unauthenticated**: a plain `GET /health` (Memory) or
`GET /healthz` (Harness) over the private network. It returns
`{"status":"ok"}` and nothing else — no tenant data, no secrets, no
state-modifying operations. Trading auth for liveness is deliberate.

**What this means in practice:**

- **Cross-tenant probing is uninteresting.** A compromised tenant
  hitting another tenant's `/health` learns one bit ("is it up") and
  changes nothing. Not a confidentiality breach, not a privilege
  escalation. The data plane (MCP for Memories, openclaw RPC for
  Harnesses) is where auth matters and is gated separately —
  bearer-token via `MemoryProxy` for Memories, OpenClaw's protocol
  auth for Harnesses.
- **The mothership is the only intended caller.** L1 is enforced by
  the platform (Docker daemon / Fly proxy). L2 is enforced by network
  topology — the probe runs on a private 6PN address (Fly) or the
  Docker bridge (dev). External traffic doesn't reach `/health`
  because the route isn't exposed in any public service definition.
- **Don't add tenant data to `/health` later.** If a future change
  needs to surface tenant-scoped info ("how many notes does this
  brain have"), put it on an authenticated route, not on the liveness
  endpoint. The contract here — unauthenticated, content-free — is
  what makes "no auth" safe.
- **DoS isn't a meaningful concern at this layer.** The mothership
  ticks every 30s and probes 16 in parallel; the per-machine load is
  one HTTP request twice a minute. A tenant that wanted to DoS its
  *own* `/health` is already paying for the cycles. A tenant that
  wanted to DoS a sibling's `/health` would cross the platform's
  per-machine network rate limits before doing damage.

If the platform's tenant isolation breaks (one tenant can route to
another's private IP), this assumption falls apart — but then so
does *every other private call between mothership and machine*, and
the L2 probe is the least of the problems. The fix lives at the
platform layer, not in the probe.

## Scaling roadmap

The current shape — single `HealthMonitor` GenServer ticking every
30s, probing every runnable machine via `Task.async_stream(max_concurrency: 16)`
— works for tens of brains. It does not work for thousands. The
math: at 10k brains × ~100ms per probe ÷ 16 concurrent = ~62s per
tick, already overrunning the 30s cadence before any flake.

The model (one writer, persisted row, PubSub broadcast, many
subscribers) does not change as we scale; the writer's *internals*
do. Each milestone preserves the contract every subscriber depends
on. Implement in order; each one is independently shippable.

### Milestone 1 — Leader election via Postgres advisory lock

**Goal**: make "two writers" structurally impossible across any
number of BEAMs sharing a database.

`HealthMonitor.init/1` opens a dedicated long-lived connection
(separate from Ecto's pool — `Postgrex.start_link/1`) and calls
`pg_try_advisory_lock(<stable_int_key>)`. If it gets the lock, it's
the leader and ticks. If not, it stays alive (so the supervisor
doesn't restart-loop), retries the lock periodically, and skips the
tick body. Lock releases automatically when the connection drops, so
crashing or shutting down the leader hands off cleanly.

**What this fixes**: dueling-monitor flap during deploys, accidental
dual-boot, multi-region replicas, future HA configurations. Works
identically on Docker, Fly, bare metal — Postgres is the
synchronization point, not the platform.

**What it doesn't fix**: throughput.

### Milestone 2 — Sharded probe pool

**Goal**: keep cycle time bounded as we grow past a few hundred
machines.

The leader replaces its inline `Task.async_stream` with N supervised
worker GenServers (`HealthMonitor.Worker.{1..N}`). Each worker owns
the slice `machine_id mod N` and ticks its slice on its own schedule.
N defaults to a fraction of `System.schedulers_online()`; tune by
measured cycle time, not guess. Workers write the same
`machine_health` row format and broadcast the same PubSub events —
no subscriber notices.

**What this fixes**: linear scaling. 10k brains across 32 workers
fits in a 30s window comfortably.

### Milestone 3 — Adaptive cadence

**Goal**: stop wasting probes on brains that have been steady-state
healthy for hours.

Tier rules (illustrative, tune from data):

- **Hot**: `:degraded`, `:starting`, `:upgrading`, or has had a
  transition in the last 5 min — probe every 30s.
- **Warm**: `:healthy` for <1h — probe every 2 min.
- **Cold**: `:healthy` for >1h — probe every 10 min.
- **Currently-viewed override**: any brain a LiveView is currently
  subscribed to (PubSub presence) gets bumped to "hot" regardless of
  its tier, so a user staring at a brain sees fresh data. Drops back
  to its computed tier when no one's watching.

10× less work without worse UX where it matters.

### Milestone 4 — Dedicated Finch pool + batched writes

**Goal**: don't share the app's HTTP pool with probes; don't write N
rows per tick when one bulk update will do.

- **Finch**: a dedicated probe pool sized for our actual rate
  (peak ~200 req/s in a sharded 10k-brain setup). Default Req pool
  exhausts well below that and starts hitting "no_connection_available"
  failures the L2 classifier maps to `:unreachable`.
- **Batched writes**: per-tick, the leader collects all
  `(machine_id, last_probed_at, consecutive_failures)` updates and
  issues a single `UPDATE … FROM (VALUES …)` against
  `machine_health`. The status-changing UPDATE + transition INSERT
  + PubSub broadcast still happen per-machine on actual transitions
  (rare), so no subscriber semantics change.

### Explicitly rejected approaches (and why)

These came up; they're wrong for this system. Recorded so the next
discussion doesn't re-litigate.

- **Pull on LiveView mount.** "Just probe when someone looks at it"
  starves recovery, alert, and billing subscribers. Fails the
  "one model, many subscribers" principle. Also fans out badly:
  workspace dashboard at scale renders ~100 brains → 100 probes per
  page load, with no benefit to non-render code paths.
- **Subscribe to Fly's machine event stream as our health signal.**
  Tempting at scale (we're paying for Fly's checks already) and
  rejected hard: dev is Docker, future deploys may be bare metal /
  K8s / something else. Fails the provider-neutrality principle.
  Acceptable variant: feed Fly events *into* our writer as a
  faster-than-polling signal source — but the probe path must still
  work without it.
- **Multiple HealthMonitor instances racing on the same DB.**
  Already happened today. Tracked in
  [`harness-failure-modes.md`](harness-failure-modes.md). The
  Phoenix.Endpoint.server? guard + advisory lock are the answers.

## What this system does NOT do (deferred or explicitly out of scope)

- **Auto-recovery execution** — V1 is alert-only. Recommendations
  logged + surfaced; operators run actions.
- **Customer-visible notifications** — UI pill flip only. No email,
  no in-app banner. Notifications land in a separate phase with
  per-tenant prefs.
- **Per-runtime probe cadence tuning** — Single 30s tick for all
  runtimes. Revisit if a runtime needs different. (See "Adaptive
  cadence" in the scaling roadmap for the cross-runtime version.)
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
