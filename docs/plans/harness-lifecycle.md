# Brain lifecycle state machine

> **Status:** notes, not a plan yet. Captured live during the staging
> bootable-brain push — we found that "what state is this harness in"
> is currently 5 signals with 4 different writers, and the UI tries
> to merge them into one status atom and gets it wrong.
>
> Goal: a single canonical lifecycle, written by one actor per
> transition, with the layered concerns (compute vs agent) modeled
> so the UI can surface "container is up but agent never booted"
> instead of just "Unreachable."

## Why this matters

While trying to land brain 5 on staging we hit the following sequence
of bugs, all surfaced as "Unreachable" in the UI:

  1. The arm64-on-amd64 image bug. Container crash-looped 10 times,
     restart cap exhausted, machine `stopped`. UI: "Unreachable."
  2. The `:443`-in-WebSocket URL bug. Container booted, agent ran,
     but the reverse-tunnel never connected (HTTP/2 + `wss://host:443`
     rejected by Fly's edge). UI: "Unreachable."
  3. The `Machine.status = :running` flip happens *before*
     `ensure_paired` runs. So during the pairing window the UI thinks
     the Harness is up *and* unreachable. UI: "Unreachable."
  4. The `socket error: {}` opaque stringification swallowed every
     diagnostic field for hours, so even `mix gbrain.harness.info`
     showed nothing. UI: still "Unreachable."

Every single one rendered identically to the user. Some were
3-second clears (pairing window), some required a code fix and a
runtime image rebuild. The UI couldn't tell them apart because the
domain model can't tell them apart.

## What "state" actually is today

Five overlapping signals, four different writers:

| Signal                                     | Writer                  | Means                                         |
| ------------------------------------------ | ----------------------- | --------------------------------------------- |
| Fly machine `state`                        | Fly platform            | `pending → started → stopped → destroyed`     |
| `Machine.status` (our DB column)           | `Adapters.Fly`/`Docker` | Set to `:running` after `create_machine` returns |
| Provision Oban job state                   | `Workers.ProvisionHarness`| `available → executing → completed/retryable/discarded` |
| `Machine.last_agent_at` (presence freshness) | `BrainAgentChannel`     | When the agent last checked in; >90s = stale  |
| `Machine.last_agent_status` (health)       | `BrainAgentChannel`     | `:ok` or `:degraded` from the agent itself    |

`derive_status/2` (`lib/gbrain/harnesses.ex:541`) merges these into one
atom: `:no_machine | :pending | :provisioning | :upgrading | :running |
:degraded | :unreachable | :stopped | :destroyed`. The merge logic
is brittle because the writers don't coordinate transitions.

### The specific bug from screenshot in the session

```
00:43:04  Creating volume…
00:43:05  Volume ready
00:43:05  Starting machine…
00:43:06  Machine started (e2862575be4218)        # adapter returns
00:43:06  Pairing mothership with agent…           # ensure_paired starts polling
                                                   # ⬆ Machine.status flipped to :running here
                                                   # ⬇ But the agent isn't checking in yet
…
00:44:36  UI says "Brain isn't responding"          # 90s presence threshold tripped
```

Cause: `persist_running_machine` (line 194 of `brains.ex`) flips
`Machine.status = :running` between `Machine started` and `Pairing…`.
The UI's `derive_status` then drops into `derive_running_machine_status`
which checks presence freshness and returns `:unreachable` because
`last_agent_at` is still nil.

## Layered lifecycles — what a real model looks like

There are at least *three* layered concerns, each with its own
transitions, that the current single-atom status is conflating:

### Layer 1: Compute (Docker / Fly / future provider)

```
unprovisioned
  → provisioning           (volume + machine being created)
  → started                (Fly says machine is "started")
  → unhealthy              (machine restart-looping; image broken;
                            entrypoint crashing — distinct from "agent
                            isn't checking in yet")
  → stopped
  → destroyed
```

The arm64 image bug is a `:unhealthy` state, not `:unreachable`.
Today nothing surfaces it — Fly Doctor says "machine restarting too
much" but our UI just stays on "Unreachable." We should poll Fly
machine state and stamp `:unhealthy` when restart count is past a
threshold OR when the machine sits in `stopped` after being asked
to start.

### Layer 2: Agent runtime (openclaw / future hermes)

```
agent_unstarted          (compute is up, but the gateway hasn't booted yet)
  → agent_booting        (entrypoint running migrations, loading plugins)
  → agent_ready          (gateway accepting requests on its bind socket)
  → agent_paired         (reverse-tunnel to mothership established)
  → agent_degraded       (gateway is reachable but reporting trouble —
                          stuck loop, OOM-imminent, openclaw self-reports)
  → agent_dead           (gateway process exited or never came up after
                          compute layer says started)
```

Note that `agent_paired` is the prerequisite for "the Harness is
usable from the UI" — that's what bridges into Layer 3.

### Layer 3: User-facing rollup

What the UI shows, derived from L1 + L2:

```
new                        ← L1=unprovisioned
provisioning               ← L1 ∈ {provisioning} OR L2 ∈ {agent_unstarted, agent_booting}
ready                      ← L1=started AND L2=agent_paired AND last_agent_status=:ok
trouble                    ← L1=started AND L2=agent_degraded
disconnected               ← L1=started AND L2=agent_dead
                              (this is the case where a real human probably
                               needs to act — distinguishable from the
                               brief "still booting" window)
unhealthy                  ← L1=unhealthy
                              (compute is broken — image bad, OOM, disk
                               full — operator action needed; UI should
                               not say "agent isn't responding")
stopped / destroyed        ← terminal
```

## Writers — one per transition

Each transition belongs to exactly one writer:

| Transition                              | Writer                      |
| --------------------------------------- | --------------------------- |
| `unprovisioned → provisioning`          | `Brains.enqueue_provision/1`|
| `provisioning → started`                | `Workers.ProvisionHarness`    after adapter `create_machine` succeeds |
| `provisioning → failed`                 | `Workers.ProvisionHarness`    on an irrecoverable error |
| `started → agent_paired`                | `BrainAgentChannel.join/3`  on first successful join |
| `agent_paired ↔ agent_degraded`         | `BrainAgentChannel`         from agent meta updates |
| `agent_paired → agent_dead`             | A reaper checking `last_agent_at` against threshold |
| `started → unhealthy`                   | A poller (or Fly webhook if it ever lands) watching machine restart loops |
| `* → stopped`                           | Explicit stop action        |
| `* → destroyed`                         | Explicit destroy action     |

Today every one of these is implicit — nobody owns them.

## Diagnostic gaps to close at the same time

While we're touching this, fix the surrounding observability:

  * `socket error: {}` lost every diagnostic field. The richer
    `stringify` shipped this session; same pattern needs auditing
    elsewhere (anywhere we `JSON.stringify` an Event-like object).
  * "Pairing mothership with agent…" is logged *before* pairing
    actually starts — it's the start of a poll. Log "pair attempt
    1/N" with the result so a tail of the log tells you whether
    pairing is making progress or stuck.
  * The brain detail page has no view for "compute up, agent never
    booted." Today it's just "Unreachable" with a stack trace
    leak (also fixed this session).
  * `mix gbrain.harness.info` is the only way to introspect a stuck
    brain, and it accidentally leaked into customer copy. Some
    of what it shows should be a per-harness admin tab in the UI.

## Open design questions

  * **One column or layered columns?** Single `Brain.lifecycle`
    enum is simpler to read; layered (`Brain.compute_state` +
    `Brain.agent_state`) keeps writer ownership clean.
    Recommendation: **layered** — the writers are distinct (adapter
    vs channel), and the UI rollup function is cheap.
  * **Where does "transient blip" vs "stuck" live?** Probably not
    in the lifecycle column — it's a function of *time spent in
    state*. The UI should treat anything <30s in a transitional
    state as fine, and only escalate language after that window.
  * **Per-agent-runtime extensions.** When hermes lands, its
    Layer 2 lifecycle won't be identical to openclaw's (different
    boot phases, different health signals). Lifecycle column
    should be per-runtime, not a single union. Either
    `openclaw_agent_state`/`hermes_agent_state` columns (per the
    "per-agent tables, not generic agent tables" rule) or a single
    `agent_state` whose enum varies by `Brain.agent`.
  * **Restart counters.** Fly tracks them; we don't. Pulling Fly
    machine state on a schedule (or hooking a webhook if available)
    is what bridges Layer 1's `:unhealthy` state. Cost: one extra
    GraphQL call per brain per minute, or an in-app reaper loop.
  * **What does a manual "reset" do to this state machine?**
    Today it deletes machine row + Fly app + re-enqueues. That's
    fine but it should clear all lifecycle columns to nil/initial
    in one atomic transaction — currently the columns lag.

## Order of operations when we pick this up

  1. Land the layered lifecycle columns (`compute_state`, `agent_state`)
     on `Harness` (or `Machine` — whichever survives the data-model-cleanup
     plan). Default values, no logic change yet.
  2. Make the provision worker write `compute_state` explicitly at
     each step. Backfill UI rollup to read it.
  3. Move `BrainAgentChannel`'s presence/health writes into
     `agent_state` transitions. The current `last_agent_at`/
     `last_agent_status` columns become **inputs** to the
     `agent_state` writer, not outputs of their own.
  4. Add a Layer 1 reaper (or webhook listener) that flips
     `compute_state = :unhealthy` on Fly restart-cap exhaustion.
  5. Rewrite `derive_status/2` as a pure function over the two
     state columns + agent staleness. Delete the implicit
     conflation logic.
  6. Rewrite the UI status copy against the new rollup atoms so
     each terminal state has a distinct, actionable message
     (and stop calling everything "Unreachable").

## Non-goals

  * Not changing the Oban worker structure beyond the writes it
    needs to do. Provision is still one worker, one job per brain,
    same retry semantics.
  * Not introducing a generic state-machine library. Two columns
    + a guard-clause writer per transition is simpler than a DSL.
  * Not exposing this to customers as raw atoms. The user-facing
    rollup stays human-friendly ("ready", "trouble", "disconnected")
    even if the underlying enums are `:agent_paired` etc.
