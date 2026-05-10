# Phase 7 — Healthcheck system

> **Note (post-ship):** This is the original scoping doc, frozen as
> historical record. The shipped system differs in a few places —
> read [`docs/healthcheck.md`](../healthcheck.md) for the current
> state. Specifically: `HealthRecovery` (the pure recovery
> recommendation module) and the `mix gbrain.healthcheck.status` /
> `HealthMonitor.status/0` reaper-liveness surface were both cut as
> over-engineered after the audit. Recovery hysteresis was dropped
> too — recovery is single-tick at the 30s cadence. OAuth-token
> caching was removed from the L2 probe (which is now a plain
> `GET /health` / `GET /healthz` — no auth, no caching). The
> shipped doc explains the threat model that makes "no auth" safe.

## Context

Today we have one healthcheck path: the OpenClaw plugin pushes presence
to the mothership over a Phoenix.Channel. That works for one runtime —
OpenClaw — and falls apart the moment we introduce a second (Memory,
Hermes, anything else). The plugin is JS, custom, and tightly coupled
to OpenClaw's plugin system; replicating it per runtime is a maintenance
trap.

We need one healthcheck system that:

- Works for every runtime we host (OpenClaw, Memory, future) without
  per-runtime client code in each image.
- Works in dev (Docker) and prod (Fly) with the same code path.
- Distinguishes "the box is alive" from "the workload is doing its
  job," so recovery actions can be targeted to the actual failure.
- Is auth'd — random callers on the network can't probe a brain.
- Doesn't write a fuckload of data to the DB at steady state.
- Surfaces real-time-ish status in the workspace UI without polling
  the DB on every render.
- Gives operators a single place to look when something's red.

## Architecture

Two probes, three pure functions, one orchestrator. The platform owns
L1 ("is the machine alive?") because it's already polling /health for
its own purposes. The mothership owns L2 ("is the workload doing its
job from our perspective?") because only it has the auth'd channel and
deeper knowledge of what "working" means.

```
                 ┌─────────────────────────────────────────────────┐
                 │ HealthMonitor (GenServer, single instance)      │
                 │   :tick every 30s                                │
                 │   for each running machine in parallel:          │
                 └────────────────┬────────────────────────────────┘
                                  │
                ┌─────────────────┴─────────────────┐
                ▼                                   ▼
   ┌────────────────────────┐         ┌──────────────────────────┐
   │ L1: machine_health/2   │         │ L2: app_health/1         │
   │ (adapter callback)     │         │ (runtime context)        │
   │                        │         │                          │
   │ Docker: parse          │         │ Memory: mcp_call(         │
   │   docker inspect       │         │   tools/list)            │
   │   .State.Health.Status │         │ Harness: gateway HTTP    │
   │ Fly: read services.    │         │   call (auth'd)          │
   │   checks[].status      │         │                          │
   └─────────┬──────────────┘         └──────────┬───────────────┘
             │                                   │
             └────────────────┬──────────────────┘
                              ▼
              ┌───────────────────────────────────────┐
              │ HealthDerivation.derive/1 (pure)      │
              │   {l1, l2, prev_state, failures} →    │
              │     %{status, reason, layer}          │
              └────────────────┬──────────────────────┘
                               ▼
              ┌───────────────────────────────────────┐
              │ HealthRecovery.recommend/1 (pure)     │
              │   derived → :none | :restart_app |    │
              │   :restart_machine | :alert_operator  │
              └────────────────┬──────────────────────┘
                               ▼
              ┌───────────────────────────────────────┐
              │ Persist + broadcast (only on change)  │
              │   memory_health/harness_health row    │
              │   memory_health_transitions append    │
              │   PubSub broadcast to LiveView        │
              │   Logger.info every probe (always)    │
              └───────────────────────────────────────┘
```

V1 ships **alert-only** for recovery — `recommend/1` returns recommendations,
the monitor logs them, `mix gbrain.brain.info` surfaces them, but no
auto-actions fire. Build the muscle memory; turn on automatic execution
later when the recommendations have been trustworthy in production for
weeks.

## Locked decisions

These are the calls we made during planning so implementation doesn't
re-litigate them. Each one is the *default*; revisit only if production
data tells us otherwise.

### Hysteresis thresholds

Asymmetric — slower to enter `:degraded`, faster to leave:

- **Enter `:degraded`** after **3 consecutive non-`:healthy` derivations**.
- **Exit `:degraded` → `:healthy`** after **2 consecutive `:healthy`
  derivations**.
- `consecutive_failures` counter resets to 0 on any `:healthy`
  derivation; otherwise increments by 1 per tick.
- `:starting` ticks are **not failures** (boot grace) — they neither
  increment `consecutive_failures` nor count toward recovery.
- The counter operates on the *derived* status (post-combine), not on
  raw probe results. So a single L2 failure during L1=`:starting`
  doesn't increment, because derivation already returned `:starting`.

### Status atom vocabulary (locked, do not drift)

Four distinct status fields exist; each has its own atom set. The
duplicate `:degraded` between machine.status and health.status is
intentional — they mean different things (intent vs observation) and
the docs are loud about it.

| Field | Module | Atoms | Meaning |
|---|---|---|---|
| **L1 — `machine_health/2`** | adapter | `:healthy`, `:unhealthy`, `:starting`, `:unknown` | Platform's own check result |
| **L2 — `app_health/1`** | runtime context | `:ok`, `:degraded`, `:unreachable`, `:not_paired`, `:unknown` | Mothership's auth'd probe result |
| **Derived `health.status`** | `HealthDerivation` | `:healthy`, `:degraded`, `:starting`, `:unreachable`, `:unknown` | Combined truth — what the UI shows |
| **Lifecycle `machine.status`** | unchanged from existing | `:pending`, `:provisioning`, `:running`, `:degraded`, `:upgrading`, `:stopped`, `:destroying`, `:destroyed` | Operator/worker intent |

L2 returns `:ok` (not `:healthy`) on purpose — it signals "the *probe*
succeeded," distinct from L1's `:healthy` ("the *machine* passed its
check"). Derived status is the user-facing word.

### Lifecycle integration

Monitor decides whether to probe a machine based on `machine.status`
(lifecycle), not health:

| `machine.status` | Probe? |
|---|---|
| `:pending` | No |
| `:provisioning` | No (but ProvisionWorker calls `HealthMonitor.probe_now/1` on completion for the one-shot first probe) |
| `:running` | Yes |
| `:degraded` | Yes (so we can detect recovery) |
| `:upgrading` | Yes (mid-recreate, expect transient unhealthy) |
| `:stopped` | No |
| `:destroying` | No |
| `:destroyed` | No |

`memory_health` row cascade-deletes with the machine row (FK
`on_delete: :delete_all`). No long-term retention; transitions table
keeps the history.

### Probe ordering — parallel, not serial

L1 and L2 fire in parallel for each machine via `Task.async_stream`
inside `tick_one/2`. Both are awaited up to the per-probe timeout (10s);
whichever returns first or both return together feed
`HealthDerivation.derive/1`. A timed-out probe contributes its layer's
`:unknown` value, which derivation handles as "no signal."

Why not serial-with-short-circuit (L1 first; skip L2 if L1 unhealthy)?
Two reasons: (1) L1 is essentially free (one cached field on the
adapter side) — saving its 10ms by skipping it isn't worth the extra
branching; (2) we *want* to know whether L2 is reachable even when L1
is unhealthy, because the conflict ("Fly says unhealthy but mcp_call
returns :ok") is itself a signal worth seeing.

### Token caching for L2 probes

OAuth `client_credentials` access tokens get cached per-memory-id in
the monitor's GenServer state:

```elixir
%{state_by_machine: %{
  memory_id => %{
    access_token: token,
    access_token_expires_at: ~U[...],   # mint_time + 55 minutes
    consecutive_failures: 0,
    last_probed_at: ...,
    ...
  }
}}
```

- **Mint** on first probe; cache for 55 minutes (5-min margin against
  the 1-hour upstream TTL).
- **Refresh proactively** at the next probe tick after `expires_at`.
- **Invalidate on 401** from `/mcp`: re-mint, retry probe **once**.
- **Cache is monitor-internal only.** `Memories.mcp_call/3` (used by
  Notes UI, external proxy) keeps its current behavior of minting
  fresh per call. The monitor's cache is its own optimization, not a
  shared concern.

### `consecutive_failures` semantics

- Counts consecutive ticks where derivation returned status ≠ `:healthy`.
- Resets to 0 on any `:healthy` derivation.
- `:starting` does not increment (it's not a failure).
- Persisted on `memory_health.consecutive_failures` so it survives a
  monitor (or mothership) restart. The monitor's in-memory state is
  populated from the DB on its first tick after restart for each
  machine.
- Read by `HealthDerivation` to apply hysteresis; read by
  `HealthRecovery` to apply attempt-count thresholds.

### Recreate / volume-preserve behavior

`mix gbrain.brain.recreate` (and the harness equivalent) replaces the
container while preserving the volume. Health-state behavior:

- The `memory_health` row **stays** through recreate. `consecutive_failures`
  is preserved.
- During recreate, `machine.status` flows `:running → :upgrading → :running`.
  Monitor keeps probing through `:upgrading`.
- The new container's L1 will be `:starting` for the boot grace window
  (~30s); derivation returns `:starting` regardless of L2 during that
  window.
- After grace + first successful probe, `consecutive_failures` resets
  on the first `:healthy` derivation.

This preserves the "did this brain actually recover?" signal across
recreates — a brain that flaps healthy/degraded across multiple
recreates is more diagnostic than one whose counter resets to 0 each
time.

### Where to write things down

This plan covers **what we're building**. The reference doc covers
**how it works once built**. The two are different audiences:

- **`docs/plans/healthcheck.md`** (this file) — scoping, decisions,
  implementation order. Read once, then archived.
- **`docs/healthcheck.md`** — reference: state diagrams, contract,
  status atoms, transition rules. Lives forever; update when behavior
  changes.
- **`CLAUDE.md`** — Terminology disambiguation, key modules, code
  rules. Updated for high-level facts.
- **`docs/architecture.md`** — where health state lives in the layered
  picture. Short addition.
- **`docs/harness-failure-modes.md`** — failure shapes the new
  monitor can surface, plus pre-existing failure modes that now have
  different evidence paths.

All four ship together with this phase.

## Components

### 1. Adapter callback — `MachineAdapter.machine_health/2`

```elixir
@callback machine_health(machine_id, opts) ::
  {:ok, :healthy | :unhealthy | :starting | :unknown}
  | {:error, term()}
```

Each adapter implements it natively:

- **`Adapters.Docker.machine_health/2`** — parses `docker inspect`'s
  `.State.Health.Status` field. Returns `:starting` during the
  Dockerfile's `--start-period`, `:healthy` once the configured
  `HEALTHCHECK CMD` passes, `:unhealthy` after `--retries` failures,
  `:unknown` if the container has no HEALTHCHECK directive (which
  means we forgot to add one — fail loudly in `mix gbrain.brain.info`).
- **`Adapters.Fly.machine_health/2`** — reads the `checks` array from
  Fly Machines API. Returns the same atom set.

The check itself is configured in the runtime image, not the adapter:

```dockerfile
# docker/runtimes/gbrain/Dockerfile + docker/runtimes/openclaw/Dockerfile
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/health || exit 1
```

```elixir
# Adapters.Fly.create_machine/2 includes:
checks: [%{type: "http", path: "/health", interval: "15s",
           timeout: "3s", grace_period: "30s"}]
```

`grace_period` of 30s covers gbrain's ~10s boot (Postgres init + gbrain
init + serve start) with margin. If a future runtime needs longer,
override per-image. `curl` is already in both runtime images.

### 2. Runtime context — `app_health/1`

```elixir
# Per-runtime behavior — already-implicit pattern, just formalize it
@callback app_health(machine_or_runtime_struct) ::
  {:ok, :ok | :degraded | :unreachable | :not_paired | :unknown}
  | {:error, term()}
```

- **`GBrain.Memories.app_health/1`** — calls
  `mcp_call(memory, "tools/list", %{})`. Returns `:ok` on 200,
  `:degraded` on non-200 with valid auth, `:unreachable` on transport
  error, `:not_paired` if `internal_client_id` is nil (boot window).
- **`GBrain.Harnesses.app_health/1`** — calls the existing auth'd
  gateway endpoint. Returns the same shape.

Auth uses each runtime's existing data plane — OAuth client_credentials
for Memory, the channel-stamped token for OpenClaw. No new auth surface.

### 3. Pure derivation — `GBrain.HealthDerivation`

```elixir
defmodule GBrain.HealthDerivation do
  @moduledoc "Pure: combine L1 + L2 + history into derived status."

  @type input :: %{
    l1: :healthy | :unhealthy | :starting | :unknown,
    l2: :ok | :degraded | :unreachable | :not_paired | :unknown,
    consecutive_failures: non_neg_integer(),
    prev_status: atom() | nil
  }

  @type output :: %{
    status: :healthy | :degraded | :starting | :unreachable | :unknown,
    reason: String.t() | nil,
    layer: :machine | :app | :both | nil
  }

  @spec derive(input()) :: output()
  def derive(%{l1: :starting}),
    do: %{status: :starting, reason: "machine boot grace", layer: :machine}

  # Suppress L2 contribution while L1 says :starting OR app says :not_paired.
  # Pairing happens after machine is up but before first usable state.
  def derive(%{l2: :not_paired}),
    do: %{status: :starting, reason: "pairing in progress", layer: :app}

  def derive(%{l1: :unhealthy}),
    do: %{status: :degraded, reason: "machine unhealthy", layer: :machine}

  def derive(%{l1: :unknown, l2: :unknown}),
    do: %{status: :unknown, reason: "no signal from either layer", layer: :both}

  def derive(%{l1: :healthy, l2: :ok}),
    do: %{status: :healthy, reason: nil, layer: nil}

  # Hysteresis: a single bad L2 probe doesn't transition to :degraded.
  # Require 3 consecutive failures.
  def derive(%{l1: :healthy, l2: bad, consecutive_failures: n})
      when bad in [:degraded, :unreachable] and n >= 3,
    do: %{status: :degraded, reason: "app #{bad} for #{n} ticks", layer: :app}

  def derive(%{l1: :healthy, l2: bad, prev_status: :healthy})
      when bad in [:degraded, :unreachable],
    do: %{status: :healthy, reason: "transient blip; not yet degraded", layer: nil}

  # Default conservative: stay where you were if you can't tell.
  def derive(%{prev_status: prev}) when not is_nil(prev),
    do: %{status: prev, reason: "ambiguous signals; holding", layer: nil}

  def derive(_),
    do: %{status: :unknown, reason: "no priors", layer: :both}
end
```

Pure function. Zero I/O. Trivial to unit-test the matrix.

### 4. Pure recovery recommendation — `GBrain.HealthRecovery`

```elixir
defmodule GBrain.HealthRecovery do
  @moduledoc "Pure: derived state → recommended action atom."

  @type action ::
    :none | :restart_app | :restart_machine | :recreate_machine | :alert_operator

  @spec recommend(map()) :: action()
  def recommend(%{status: status}) when status in [:healthy, :starting], do: :none

  def recommend(%{status: :degraded, layer: :app, restart_app_attempts: n}) when n >= 2,
    do: :alert_operator

  def recommend(%{status: :degraded, layer: :app}), do: :restart_app

  def recommend(%{status: :degraded, layer: :machine, restart_machine_attempts: n}) when n >= 2,
    do: :recreate_machine

  def recommend(%{status: :degraded, layer: :machine}), do: :restart_machine

  def recommend(%{status: :unreachable}), do: :alert_operator

  def recommend(_), do: :none
end
```

V1 monitor behavior: log the recommendation, **do not execute**. Operator
runs the action via mix task. Auto-execution lands in a follow-up phase
after the recommendations have proven trustworthy.

### 5. `GBrain.HealthMonitor` — orchestrator

Single GenServer. Ticks every 30s. Holds in-memory per-machine state
(consecutive_failures, last_probed_at, cached access tokens, restart
attempt counters). Persists state changes to DB; logs every probe
attempt; broadcasts on transitions.

```elixir
defmodule GBrain.HealthMonitor do
  use GenServer

  @tick_interval :timer.seconds(30)
  @probe_timeout :timer.seconds(10)

  def start_link(_), do: GenServer.start_link(__MODULE__, %{}, name: __MODULE__)

  def init(_) do
    # Stagger initial tick to avoid cold-start storm.
    Process.send_after(self(), :tick, :rand.uniform(@tick_interval))
    {:ok, %{state_by_machine: %{}, last_tick_at: nil, last_tick_duration_ms: nil}}
  end

  def handle_info(:tick, state) do
    started = System.monotonic_time(:millisecond)

    machines = list_runnable_machines()

    machines
    |> Task.async_stream(&tick_one(&1, state),
         max_concurrency: 16, timeout: @probe_timeout, on_timeout: :kill_task)
    |> Stream.run()

    duration = System.monotonic_time(:millisecond) - started

    :telemetry.execute([:gbrain, :health, :tick],
      %{duration_ms: duration, machine_count: length(machines)},
      %{}
    )

    Process.send_after(self(), :tick, @tick_interval)
    {:noreply, %{state | last_tick_at: DateTime.utc_now(), last_tick_duration_ms: duration}}
  end

  # Public reaper-liveness probe — used by `mix gbrain.brain.info`.
  def status do
    GenServer.call(__MODULE__, :status)
  end

  def handle_call(:status, _from, state) do
    fresh? = state.last_tick_at &&
             DateTime.diff(DateTime.utc_now(), state.last_tick_at) < 90
    {:reply, %{alive: true, last_tick_at: state.last_tick_at, fresh: fresh?,
               last_tick_duration_ms: state.last_tick_duration_ms}, state}
  end
end
```

Implementation notes folded into the file:

- **Cold-start storm**: random jitter on first tick (line 9 above).
- **Reaper liveness**: `HealthMonitor.status/0` exposed for `mix
  gbrain.brain.info`. Stale (>90s since last tick) = alarm.
- **Per-machine timeout**: `Task.async_stream` with hard 10s
  per-probe ceiling. Slow brains can't block others.
- **Telemetry**: `:gbrain.health.tick` and `:gbrain.health.probe` emitted
  with structured measurements + metadata. Enables Grafana/log-based
  observability later without code changes.

### 6. Schema

Three tables per runtime — `memory_*` and `harness_*`. (Per-runtime
tables, not polymorphic, per existing pattern.)

```elixir
# memory_machines  — already exists
# Provisioning facts, mostly stable. No new columns from this phase.

# memory_health  — NEW
schema "memory_health" do
  belongs_to :machine, GBrain.Memories.Machine
  field :status, Ecto.Enum,
    values: ~w(healthy degraded starting unreachable unknown)a,
    default: :unknown
  field :reason, :string
  field :layer, Ecto.Enum, values: ~w(machine app both)a  # which layer caused current status
  field :consecutive_failures, :integer, default: 0  # persisted across deploys
  field :last_probed_at, :utc_datetime_usec  # for staleness queries
  timestamps(type: :utc_datetime_usec)
end

# memory_health_transitions  — NEW, sparse, append-only
schema "memory_health_transitions" do
  belongs_to :machine, GBrain.Memories.Machine
  field :from_status, :string
  field :to_status, :string
  field :reason, :string
  field :layer, :string
  field :at, :utc_datetime_usec
  field :payload, :map  # snapshot of probe results at transition
  timestamps(type: :utc_datetime_usec)
end
```

Mirror schema on `harness_*`. Both runtimes share the same shape.

**Write rules** (all in `Memories.record_health_change/2`):

- On every tick: write `last_probed_at` + `consecutive_failures` to
  `memory_health` (cheap: two columns, one row, trivial UPDATE — and
  required so `consecutive_failures` survives a deploy).
- On status change: also write `status`, `reason`, `layer` + insert a
  `memory_health_transitions` row.
- Never: write per-probe payload as a row. Logs only.

So the chatty-write concern is bounded: at steady-state-healthy, every
tick is a 2-column UPDATE on one row. No transitions inserts. No log
spam to DB.

## Mitigations folded in (the gaps from the discussion)

Each gap from the design conversation, with where it's handled:

**1. machine.status (intent) vs health.status (observation) disambiguation.**
Two separate columns on different tables. `memory_machines.status` =
operator/lifecycle intent (we want this running). `memory_health.status`
= observation (this is what we're seeing). They can disagree; the UI
shows the health-derived pill. Documented in CLAUDE.md update under
"Schema/concept dictionary."

**2. L2 grace period during L1=:starting.** Handled in
`HealthDerivation.derive/1`: when L1 is `:starting`, the function
returns `:starting` without consulting L2. Boot window doesn't trigger
false `:degraded`.

**3. Not-yet-paired first-tick state.** `Memories.app_health/1`
returns `:not_paired` when `internal_client_id` is nil; derivation
treats this as `:starting` (same UX as boot grace). Pairing completion
in `Memories.Pairing.ensure_paired/1` doesn't need to wake the monitor;
next tick picks up the new state.

**4. Token caching for L2 probes.** Monitor's per-machine state holds
`{access_token, expires_at}`. Fresh mint on first probe; reuse until
55min mark; refresh on 401. Reduces upstream `/token` traffic by
~99%. Implementation lives in `HealthMonitor.cached_token/2` —
the `Memories.app_health/1` impl asks for it through there, not
through `mcp_call` which still mints fresh by default.

**5. Persist `consecutive_failures` across deploys.** It's a column
on `memory_health`, written on every tick. Monitor restart reads
the value back into in-memory state on first tick after restart so
the count survives.

**6. UI translation layer.** `GBrainWeb.Workspace.HealthPill` (a
function component) takes the internal `status` atom and renders
user-friendly text + color: `:healthy → "Running"`, `:starting →
"Starting up"`, `:degraded → "Has problems"`, `:unreachable → "Offline"`,
`:unknown → "Status unknown"`. Internal jargon never leaks to customers.

**7. OpenClaw plugin migration.** Two-step:
   - **Phase 7a**: monitor lands as the source of truth for *Memory*
     only. OpenClaw's existing channel presence keeps running for
     OpenClaw status. Both populate `*_health.status` (channel via the
     existing presence-update path; monitor via probes).
   - **Phase 7b** (separate PR): `Harnesses.app_health/1` calls the
     OpenClaw gateway directly via auth'd HTTP; monitor takes over for
     OpenClaw too; channel's presence-reporting role is removed; channel
     stays for any other plugin features. UI reads from
     `harness_health` regardless of source.

**8. Customer notifications.** **Deferred.** V1 surfaces health changes
as UI pill + activity log only. No email, no in-app banner. Notifications
land in a follow-up phase that includes notification preferences,
quiet hours, and channel selection.

**9. Provisioning → first-probe one-shot.** `ProvisionMemory` /
`ProvisionHarness` workers send `HealthMonitor.probe_now(machine_id)`
on completion. Monitor picks it up out-of-band, does one probe,
writes results. Status pill flips from `:provisioning` to a real value
within seconds of the success page rather than at the next tick (up
to 30s later).

**10. Monitor self-telemetry.** `:telemetry.execute([:gbrain, :health,
:tick], %{duration_ms, machine_count}, %{})` per tick;
`[:gbrain, :health, :probe]` per machine with `%{l1, l2, status,
duration_ms}`. `HealthMonitor.status/0` returns reaper liveness for
`mix gbrain.brain.info` to surface ("Reaper: alive, last tick 4s
ago, 12 machines probed"). Stale reaper (>90s without a tick) is its
own degraded state.

## Implementation order (sub-phases)

Each sub-phase ends in a green CI commit. Order matters because later
phases depend on earlier ones.

### 7.1 — Schema + adapter callback

- Migration: add `memory_health`, `memory_health_transitions`,
  `harness_health`, `harness_health_transitions` tables.
- Add `machine_health/2` to `MachineAdapter` behaviour.
- Implement in `Adapters.Docker` (parse `.State.Health.Status`) and
  `Adapters.Fly` (read `checks[].status`).
- Add `MachineAdapterStub.machine_health/2` for tests.
- Tests: adapter implementations against fixtures.

### 7.2 — Pure logic modules

- `GBrain.HealthDerivation` with full unit-test matrix.
- `GBrain.HealthRecovery` with full unit-test matrix.
- No I/O, no GenServer, no DB — pure functions only.

### 7.3 — Runtime context probes

- `Memories.app_health/1` calling `mcp_call(tools/list)`.
- `Harnesses.app_health/1` calling auth'd gateway HTTP.
- Both return the standard `app_health` atom set.
- Tests: stub the HTTP layer, verify each probe's translation.

### 7.4 — Runtime image healthcheck configs

- Add `HEALTHCHECK` directive to `docker/runtimes/gbrain/Dockerfile`.
- Add `HEALTHCHECK` directive to `docker/runtimes/openclaw/Dockerfile`.
- Update `Adapters.Fly.create_machine/2` to include the `checks`
  block.
- Re-build runtime images: `mix gbrain.runtime.build`.
- Verify: `docker inspect <container>` shows `Health.Status`.

### 7.5 — Monitor GenServer + persistence

- `GBrain.HealthMonitor` with `:tick`, jitter, `Task.async_stream`,
  per-probe timeout.
- `Memories.record_health_change/2` + `Harnesses.record_health_change/2`.
- Add `HealthMonitor` to the application supervisor.
- Telemetry events.
- Tests: fake adapter + fake runtime probes, verify state machine
  transitions through the full pipeline.

### 7.6 — UI + LiveView wiring

- `GBrainWeb.Workspace.HealthPill` translation component.
- `MemoryNotesLive`, `MemoryLive`, `OrgDashboardLive` subscribe to
  `"memory_health:#{id}"` / `"harness_health:#{id}"` PubSub topics on
  mount.
- LiveView mount: read current health from DB.
- LiveView `handle_info({:health_change, derived}, socket)`: re-render
  pill.
- Provision worker calls `HealthMonitor.probe_now(machine_id)` on
  completion.

### 7.7 — Operator surface

- `mix gbrain.brain.info` adds health section: status, reason, layer,
  last_probed_at, consecutive_failures, monitor liveness.
- `mix gbrain.harness.info` gets the same.
- New `mix gbrain.healthcheck.status` task: shows `HealthMonitor.status/0`
  output (alive, last_tick_at, fresh?) — quick "is the reaper happy?"
  query.
- Recovery recommendations are surfaced but not auto-executed: monitor
  logs `"would have recommended: :restart_app for memory 4"` on each
  tick where a non-`:none` action is recommended.

### 7.8 — OpenClaw plugin deprecation (separate PR after 7.1–7.7)

- `Harnesses.app_health/1` switches to direct auth'd HTTP.
- Channel presence handler in mothership stops writing to
  `harness_health`.
- Channel keeps running for other plugin features (notes streaming,
  whatever).
- UI reads from `harness_health` regardless of source.

## Verification

End-to-end smoke (Docker dev):

```bash
# 1. Build runtime image with HEALTHCHECK
mix gbrain.runtime.build gbrain

# 2. Provision a memory; wait for monitor to probe
BRAIN=N mix gbrain.brain.info  # expect: status=healthy, reason=nil

# 3. Stop the gbrain workload inside the container (simulate crash)
docker exec gbrain-gbrain-mN supervisorctl stop gbrain-serve

# 4. Wait through hysteresis (3 ticks × 30s = 90s)
sleep 95
BRAIN=N mix gbrain.brain.info  # expect: status=degraded, layer=app

# 5. Recover the workload
docker exec gbrain-gbrain-mN supervisorctl start gbrain-serve
sleep 35
BRAIN=N mix gbrain.brain.info  # expect: status=healthy

# 6. Stop the container itself
docker stop gbrain-gbrain-mN
sleep 35
BRAIN=N mix gbrain.brain.info  # expect: status=degraded, layer=machine
```

For Fly: same probe progression, replace `docker exec` with
`mix gbrain.brain.exec` to crash the workload, replace `docker stop`
with `fly machine stop`. Same results.

Tests:
- Pure function modules: full matrix unit tests for derivation +
  recovery.
- Adapter callbacks: against fixtures (canned `docker inspect` JSON,
  canned Fly API responses).
- Runtime context probes: stub HTTP, verify mapping.
- Monitor: with `MachineAdapterStub` + a stub runtime probe, drive
  the GenServer through transitions and verify state.
- LiveView render tests for the pill component (translation correctness).

## Open follow-ups (V1 known omissions, documented in plan so we don't
forget)

- **Auto-recovery execution.** V1 is alert-only. Auto-execution lands
  after recommendations have been trustworthy for weeks in production.
- **Customer notifications.** UI pill only; email/in-app/digest comes
  later as its own surface with quiet-hours + per-customer prefs.
- **Long-term metrics retention.** Logs handle 24h post-incident
  window; Prometheus/equivalent integration when we want trend graphs.
- **Probe payload size limits.** Cap `last_health_payload` to ~8 KB; if
  a runtime returns a giant /health, truncate. Easy follow-up if it
  bites us; not worth designing for now.
- **Audit of would-be recoveries.** V1 logs the recommendation. If
  operators want a queryable history ("show me recoveries the
  strategist would have triggered last 7 days"), add a
  `health_recovery_recommendations` append-only table — defer until
  asked.

## Scaling roadmap (1k → 10k brains)

The current shape (single `HealthMonitor`, 30s tick,
`max_concurrency: 16`) overruns its own cycle around a few hundred
brains: 10k × ~100ms ÷ 16 ≈ 62s per tick, before any flake. The
*model* — one writer, persisted row, PubSub broadcast, many
subscribers — does not change. The *internals of the writer* do.
Each milestone is independently shippable; subscriber semantics are
preserved at every step.

This is the long-form companion to the same roadmap in
[`docs/healthcheck.md`](../healthcheck.md#scaling-roadmap). That
section is the contract operators read; this section is the
implementation thinking and the trade-offs.

### Milestone 1 — Postgres advisory-lock leader election

`HealthMonitor.init/1` opens a dedicated long-lived Postgrex
connection (separate from Ecto's pool — Ecto checks connections in/
out per query, advisory locks would release immediately). Calls
`pg_try_advisory_lock(<stable_int_key>)`:

- **Lock acquired** → leader; schedule first tick; tick body runs.
- **Lock NOT acquired** → standby; stay alive (don't crash the
  supervisor); periodically retry (e.g., every 5s); skip tick body.

The lock auto-releases when the connection drops, so a crashing or
shutting-down leader hands off cleanly within seconds. No coordination
service required. Works on any Postgres-backed deploy (dev, Fly,
self-hosted) and is the same answer whether we're running 1 BEAM or
50.

**What this milestone fixes**:

- Today's `Phoenix.Endpoint.server?/2` guard handles "boot-time
  duplication" (mix tasks, oneliners). It does **not** handle "two
  `phx.server` BEAMs in HA" — advisory lock does.
- Multi-region replicas, blue/green deploys, rolling restarts —
  all become safe by construction.

**What this milestone doesn't fix**: throughput. Still one ticker.

**Estimated cost**: a couple hundred lines, mostly the standby state
machine + lock-retry timer. Test with two BEAMs against a shared
test DB.

### Milestone 2 — Sharded probe pool

The leader stops doing probes inline and instead supervises N
`HealthMonitor.Worker` GenServers. Each worker:

- Owns the slice `machine_id mod N`. Each worker reads only its slice
  from `Machines.list_runnable/0` (filter by hash mod).
- Has its own tick schedule (jittered to avoid synchronized DB load).
- Writes the same `machine_health` rows + same PubSub events.

`N` defaults to ~`min(System.schedulers_online() * 2, 32)` — tune
from real cycle-time data. The leader's only remaining job: run
elections, supervise workers, optionally rebalance shard assignments
(though hash-based sharding doesn't usually need rebalancing).

**Why hash-mod and not work-stealing**: hash-mod is stable
(machine X always probes on the same worker; logs and metrics group
naturally) and stateless (workers can crash and restart without
coordination). Work-stealing would let an active worker drain
slower neighbors but adds a queue + coordination surface that
isn't worth it at this scale.

**Why supervised GenServers and not a `Task.Supervisor` pool**:
GenServers carry per-worker state (last cycle time, in-progress
probes, tick schedule) that's awkward to thread through ad-hoc
tasks. A worker is the unit of "I own this slice."

### Milestone 3 — Adaptive cadence

Cycle time scales linearly in N machines. Probe count scales linearly
too — but most of those probes are wasted on brains that have been
healthy for hours. Tier the cadence:

- **Hot** (probe every 30s): currently `:degraded`, `:starting`,
  `:upgrading`, or had any transition in the last 5 min.
- **Warm** (probe every 2 min): `:healthy` for <1h.
- **Cold** (probe every 10 min): `:healthy` for >1h.
- **Active-viewer override**: if a LiveView is currently subscribed
  to `machine_health:<id>`, treat as Hot regardless of tier. Use
  `Phoenix.PubSub.Local.subscribers/3` or a dedicated presence
  registry to count.

**Why this works**: the user-perceived cost of "the monitor took 90s
to notice my brain went down" only matters for brains the user is
*currently looking at*, which the override handles. For everything
else, 10-minute resolution on steady-state failures is fine and
reduces probe traffic ~10×. A brain that flips degraded for a few
seconds and recovers shouldn't even surface to the UI; that's
already handled by the 3-tick degrade hysteresis.

**Operational concern**: the "warm/cold" status needs a
`:healthy_since` timestamp on the row. Cheap addition, makes the
classification a one-column read.

### Milestone 4 — Dedicated Finch pool + batched writes

Two operational tweaks that don't change semantics but matter at
sustained 200+ req/s:

**Dedicated Finch pool for probes.** Today probes share Req's
default Finch pool with everything else (token exchange, MCP
proxying, anything Req-flavored). At sustained ~200 req/s of L2
probing, the pool exhausts and L2 starts returning
`{:error, :no_connection_available}` — which the classifier maps to
`:unreachable`. That's a false positive caused by *us*, not the
brain. Configure a named pool (`:health_probe`) sized for measured
peak throughput; route the L2 probe through it explicitly.

**Batched per-tick writes.** Each tick currently issues N per-row
`UPDATE machine_health` queries plus the per-row dance for
transitions. Replace the "no status change" updates with a single
`UPDATE machine_health SET last_probed_at = data.t,
consecutive_failures = data.cf FROM (VALUES …) AS data(machine_id,
t, cf) WHERE machine_health.machine_id = data.machine_id`. One
round-trip per shard worker per tick instead of N. The
status-changing path (the rare case) stays per-row so transitions +
PubSub broadcasts don't get tangled with the bulk path.

### Explicitly rejected designs

Recorded so the next round-trip discussion can short-circuit.

#### Pull-on-LiveView-mount

Probe inline when a LiveView mounts; no persisted row, no GenServer.
Rejected because:

- Health is a system-level concern (recovery, alerts, billing,
  ops dashboards) — pull-on-render starves every non-rendering
  subscriber.
- Workspace dashboard fans out to ~100 brains per page render = 100
  probes per dashboard load.
- Cache wouldn't help: the cache is just the row we already have,
  but with worse semantics (no transition history, no broadcast).

This was tempting at small scale and gets demonstrably worse as we
grow. Don't revisit unless the model itself changes.

#### Subscribe to Fly's machine event stream

"Fly is already running L1+L2 every 30s; subscribe to their event
stream and skip our own probing." Rejected because:

- Dev is Docker. Bare metal and other clouds may follow. Fail one
  provider's API contract → the entire health system breaks. Fails
  the provider-neutrality principle (see CLAUDE.md, the project's
  feedback memory `feedback_provider_neutral.md`, and
  [`docs/architecture.md`](../architecture.md)).
- We'd need an equivalent path for every other adapter we add.
  That's not "stop probing" — it's "implement health two more
  times."

**Acceptable variant** (orthogonal to this rejection): if at some
future point we want a *faster-than-polling* signal source for the
Fly-hosted slice, we can feed Fly events *into* our writer as
additional probe data. The writer stays canonical, the row format
doesn't change, the Docker/bare-metal path still works without it.

#### Multiple HealthMonitor instances writing concurrently

Already happened in dev. Failure shape captured in
[`harness-failure-modes.md`](../harness-failure-modes.md) under
"Multiple HealthMonitors racing on the same DB." The
`Phoenix.Endpoint.server?/2` boot-time guard plus advisory-lock
leader election (Milestone 1) make this structurally impossible.
