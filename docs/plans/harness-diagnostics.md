# Plan: Brain diagnostics — health-check the compute layer, not just the agent

> **Status:** plan, 2026-04-28. Captured after the staging
> bootable-brain push where five separate boot bugs all rendered as
> "Unreachable" in the UI and we had no tool to look at the Fly
> machine itself. Cross-ref: [harness-health.md](harness-health.md) (the
> always-on agent presence channel) and
> [harness-lifecycle.md](harness-lifecycle.md) (the layered state model
> these signals feed).

## What we're solving

When a brain looks broken, today we have signals from two layers:

  1. The agent (openclaw) via the L2 health probe — "did `/healthz`
     return 200 with `ok: true` on the last tick."
  2. The lifecycle DB column (`Machine.status`) — what the
     mothership *intended* the machine to be doing (`:running`,
     `:upgrading`, `:stopped`).

We have **nothing about the compute layer** — the Fly machine itself.
If the machine crash-loops at boot (broken image, bad entrypoint,
missing env), every signal we have collapses to "agent isn't checking
in" which we render as "Unreachable." We can't tell the operator
"your image won't start," so we end up symptom-chasing through the
agent layer for hours.

The actual gap, plain:

  * No on-demand probe that asks Fly "what state is this machine in
    and why."
  * No mix task to run that probe from a laptop without remoting in
    and reading logs.
  * No surfacing of the result in the UI when the Harness is unhealthy
    — the user-facing copy stays generic.

## What this slice ships

Three pieces, smallest first:

  1. `Harnesses.compute_health/1` — pure read of Fly's Machines API for
     this harness's machine. Returns a tagged tuple the UI + mix tasks
     consume.
  2. Mix tasks for diagnosing brains by id from a laptop — built on
     top of `compute_health/1` and the existing `Harnesses.exec/2`.
  3. Wire the result into the chat error pane and the brain detail
     header so "Brain crashed at boot" replaces "Unreachable" in the
     specific case the probe identifies it.

Out of scope here (separate plans own them):

  * The lifecycle column refactor — see [harness-lifecycle.md](harness-lifecycle.md).
  * Auto-recovery (reprovision on boot crash) — listed there too.
  * The always-on agent presence channel itself — already shipped in
    [harness-health.md](harness-health.md) v1.

## Lessons from the staging push

Five distinct bugs, all surfaced as "Unreachable":

| # | Bug | What confirmed it | Fix |
|---|-----|-------------------|-----|
| 1 | arm64 image pushed to amd64 Fly hosts | `Exec format error (os error 8)` in machine logs; restart cap exhausted | `--platform linux/amd64` pinned in `RuntimeImages.publish/2` |
| 2 | Mothership hit Flycast on the wrong port | TCP connect timeout to `<app>.flycast:8787` from an iex on the running mothership | `Adapters.Fly.@gateway_port` was `8787` (random); openclaw gateway listens on `18789`. Renamed + matched |
| 3 | Local `openclaw gateway health` had no auth token | `unauthorized: gateway token missing` in supervisord log | Entrypoint sets `gateway.remote.token` to the same `$GATEWAY_AUTH_TOKEN` it sets for the server |
| 4 | Heartbeat probed the gateway by shelling out (~18s cold start) | `gateway_ok` always false even when gateway was up — 5s probe timeout always tripped | `health.ts` now hits the loopback HTTP endpoint at `127.0.0.1:18789/health` directly (~22ms) |
| 5 | First-boot `/data/.openclaw` landed root-owned, gbrain user couldn't mkdir under it | `mkdir: cannot create directory '/data/.openclaw/agents': Permission denied` | Entrypoint runs as root, chowns `/data`, drops to `gbrain` via `su` |

All five were real. None were locatable from the UI in finite time
because we had no compute-layer probe.

### One change I made that I have not actually verified is needed

While debugging the WS link from the brain plugin to the mothership, I
swapped Phoenix's default `globalThis.WebSocket` (Node 22's undici) for
the `ws` package — the speculation was that undici's HTTP/2-capable
dispatcher was being rejected by Fly's edge during the upgrade. I read
undici's source to support the theory, but I never proved the original
transport actually failed in a state where everything else was right.
By the time I ran the WS link end-to-end, port + auth + ownership were
also fixed. The pin may be dead weight.

**Action:** treat this as a known speculation. As part of v1 below,
revert the `ws` pin in `link.ts` on a branch and verify the link still
joins on staging. If it does, the pin comes out and the comment
explaining "Fly rejects undici" goes with it. If it doesn't, we've
learned something concrete and the comment becomes a real reason — but
"I read the source and it could happen" is not a reason.

## The probe: `Harnesses.compute_health/1`

Pure function (modulo the one Fly API call). Takes a brain struct
preloaded with `:machine`, returns one of:

```elixir
@type compute_health ::
        {:ok, %{state: :started, restart_count: integer(), image_ref: String.t(),
                events: [event()]}}
      | {:crash_looping, %{restart_count: integer(), exit_code: integer() | nil,
                            last_event: event(), events: [event()]}}
      | {:stopped, %{since: DateTime.t() | nil, last_event: event()}}
      | {:missing, %{reason: :no_machine_row | :machine_not_in_fly}}
      | {:error, term()}

@type event :: %{type: String.t(), status: String.t(), source: String.t(),
                 timestamp: DateTime.t(), exit_code: integer() | nil,
                 oom_killed: boolean()}
```

### What it actually calls

Fly's Machines API exposes everything we need on the machine record
itself:

  * `GET /v1/apps/<app>/machines/<id>` returns the machine's `state`,
    `image_ref`, `events` array (last ~50 events with type/status/
    source/timestamp/exit_code/oom_killed), and `checks` results.

That's the whole probe. One HTTP GET. The classifier:

  * `state == "started"` AND last event isn't a crash → `:ok`
  * `events` contains ≥ 3 `exit` events of type `crash` within last
    60s → `:crash_looping` (compute the restart count from the
    events stream; Fly stops restarting after 10)
  * `state in ["stopped", "stopping"]` → `:stopped`
  * 404 on the machine → `:missing` with reason `:machine_not_in_fly`
  * `brain.machine == nil` → `:missing` with reason `:no_machine_row`

The Docker dev adapter gets a parallel implementation that reads
`docker inspect` — same return shape, populated from `State.Status`,
`State.RestartCount`, `State.ExitCode`, `State.OOMKilled`. Adapter-
specific event lists from `docker inspect` are thin (Docker doesn't
keep a typed event log on the container record itself), but the
top-level tag is what callers need.

### Where it lives

`lib/gbrain/harnesses.ex` — `compute_health/1` is a context function. It
calls a new `MachineAdapter` callback `inspect_machine/2` that returns
the raw provider blob; the adapter-neutral classifier sits in
`Harnesses`. This keeps the boundary rule (`GBrainWeb` and
`GBrain.OpenClaw` never reach into `GBrain.Infra` directly).

The adapter callback is read-only. It does **not** start, stop, or
mutate anything. Naming it `inspect_machine/2` (vs. `get_status/2`
which already exists and returns just the state atom) so the two
don't collapse — `inspect_machine/2` is the rich blob,
`get_status/2` stays the lightweight existing call.

## The mix tasks

All take `HARNESS=<id>` in the env, same convention as the existing
`gbrain.brain.*` tasks. Each prints terse, copy-pasteable output.

### `mix gbrain.harness.compute` *(new)*

The thing we needed last week. Prints the full result of
`Harnesses.compute_health/1` in human-readable form:

```
── Compute (fly) ──────────────────────────────────────────────
  state              crash_looping
  restart_count      10 (cap reached)
  image_ref          registry.fly.io/gbrain-runtime-openclaw:abc123@sha256:…
  recent events
    2026-04-28T18:42:11Z  exit         (exit_code=1, oom=false)
    2026-04-28T18:42:09Z  start
    2026-04-28T18:41:58Z  exit         (exit_code=1, oom=false)
    2026-04-28T18:41:56Z  start
    …
  diagnosis          machine has hit Fly's restart cap. Logs show
                     `Exec format error` — the image arch likely
                     doesn't match the host. Try `mix gbrain.runtime.publish`
                     and reset the brain.
```

The diagnosis sentence is computed from the event tags by a small
match (`Enum.find` on event type/status/exit_code) — nothing fancy,
just the four or five patterns we've seen so we don't have to read
events to know what "crash_looping plus exit_code=1" means.

### `mix gbrain.harness.netcheck` *(new)*

Diagnoses the path between the mothership and the brain. Runs from
the mothership process (so it sees the same network the LiveView
sees), not from the laptop:

```
── Network (brain 5) ──────────────────────────────────────────
  endpoint_url       ws://gbrain-b5.flycast:18789
  dns                gbrain-b5.flycast → fdaa:0:abcd::3 (3ms)
  tcp connect        :18789 → ok (12ms)
  ws upgrade         101 Switching Protocols (28ms)
  ws frame           ping → pong (4ms RTT)
```

If the chat hangs, this tells you immediately whether DNS resolves,
the port is reachable, the upgrade negotiates, and the gateway
echoes a ping. Each step that fails reports the wire-level error
verbatim. No retry; one shot.

The implementation is dumb on purpose:

  * DNS via `:inet.gethostbyname/1` (or `:inet.getaddrs/2` for v6).
  * TCP via `:gen_tcp.connect/3` with a 5s timeout.
  * HTTP `GET /health` over Req — the gateway already exposes this
    on 18789 (it's what the openclaw plugin's heartbeat probe hits).
    A 200 with `{"ok":true}` confirms the path is healthy end-to-end.

We deliberately do *not* try the WS upgrade here. Mint.WebSocket
isn't a dep, and "did the WS upgrade negotiate" is exactly the case
that wasted a week of speculation in the staging push — if HTTP works
on the same port, WS works. The actual WS link is exercised by the
agent presence channel; if that's failing while HTTP succeeds, that's
a real signal worth a separate investigation, not something to bake
into a generic netcheck.

It runs over the mothership's HTTP client config, so private 6PN
and Flycast routing are exercised end-to-end.

### `mix gbrain.harness.info` *(extend existing)*

Adds a `── Compute ──` section between `Machine` and `Derived
status`, populated from `compute_health/1`. So one `info` run shows:

  * Harness row
  * Machine row (DB-side)
  * **Compute** (Fly-side) — new
  * Derived status
  * Gateway health (in-container)
  * Recent tasks
  * Active sessions

That's a top-to-bottom view of every layer in <2s. The diagnosis
sentence from `compute` shows up here so a single `info` call usually
points you at the right layer without running the per-layer task.

### What's intentionally not new

  * `mix gbrain.harness.ask` — already exists, sends a chat message via
    `Harnesses.exec/2` and returns the agent's reply. Already covers
    end-to-end "send a message and check it on the other side."
  * `mix gbrain.harness.exec` — already exists.
  * No `mix gbrain.harness.fly` shelling out to `flyctl`. The Mix task
    surface is provider-neutral — it talks to whatever
    `MachineAdapter` the brain was provisioned with — so a brain
    running on Docker locally and a brain on Fly use the same task
    set.

## UI surfaces

Two places consume `Harnesses.compute_health/1`. Both call it on demand
(when the user hits a state worth showing), not on a poller. The
result is cached for 30s per brain to keep the click-to-render fast
and to keep us from hammering Fly's API from the LV process tree.

### Chat error pane

When chat fails today the pane reads "Brain isn't responding" with no
specifics. The new path:

  * On a chat send that errors, call `Harnesses.compute_health/1`.
  * Render a copy variant per tag:

    | Tag | Headline | Body |
    |-----|----------|------|
    | `:ok` | "Agent isn't responding" | "The brain's container is up but the agent didn't reply. Try again — if it keeps happening, reset the brain." |
    | `:crash_looping` | "Brain crashed at boot" | "Your brain's container failed to start. This is usually a runtime image problem; resetting the Harness or contacting support is the next step." |
    | `:stopped` | "Brain is stopped" | "Click 'Start' to bring it back online." |
    | `:missing` | "Brain has no machine yet" | (already covered by provisioning copy) |
    | `:error` | "Couldn't reach the harness's host" | "We couldn't read the harness's status from the host platform. Try again in a minute." |

The headlines are user-facing copy. None of them say "Unreachable."

### Brain detail header

Same call, same copy variants, but rendered as a banner above the
Details/Logs expander when `compute_health` returns anything other
than `:ok`. The current pill stays — the banner is additive. A
"Re-check" link in the banner clears the 30s cache and re-runs the
probe so an operator can verify a fix landed.

## Tests

  1. `compute_health/1` classifier — pure-function tests against
     captured Fly responses. Cover each tag (`:ok`,
     `:crash_looping`, `:stopped`, `:missing`, `:error`).
  2. Adapter callback `inspect_machine/2` — the Fly adapter test
     stubs the Req client and asserts the GET path + the parse of
     a real Fly response payload (saved in a fixture).
  3. Docker adapter — a shell-out fake (same pattern as the existing
     `Adapters.DockerTest`) returns canned `docker inspect` JSON for
     each tag; assert the classifier returns the same tags as the Fly
     case.
  4. `mix gbrain.harness.compute` — runs against an in-memory adapter
     fake; asserts the printed output contains the tag + diagnosis
     sentence per case.
  5. `mix gbrain.harness.netcheck` — exercises against a local TCP/WS
     test server fixture (start a `Cowboy` listener in `setup`,
     point the task at it). Each failure mode (DNS NXDOMAIN, TCP
     refused, 4xx upgrade, no pong) gets a case.
  6. UI: render tests for the chat error pane and brain detail
     banner per tag. The render asserts on the headline string
     (the contract that lives in the table above).

## Migration story

  1. Add `inspect_machine/2` to `MachineAdapter` behaviour. Default
     implementation in each adapter calls the existing read endpoint
     and returns the raw blob.
  2. Add `Harnesses.compute_health/1` calling the new callback +
     classifying. Tests at the classifier layer.
  3. Add `mix gbrain.harness.compute` and `mix gbrain.harness.netcheck`.
     Extend `mix gbrain.harness.info`.
  4. Wire the result into the chat error pane (small edit to
     `BrainChatLive` — replace the `agent_silent_pane` body with the
     tag-driven copy). Wire into the brain detail banner.
  5. Revert the `ws`-transport pin in `link.ts` on a separate branch.
     Push to staging, reset a brain, watch the link establish (or
     not). If it joins, drop the pin and the comment. If it
     doesn't, the comment in `link.ts` becomes a real explanation
     with a captured-payload reproduction.

Each step is a separate commit; (1)–(3) ship independently of (4),
(4) ships independently of (5).

## Open questions

  * **Cache horizon.** 30s is a guess. If operators are clicking
    "Re-check" obsessively that's a tell that 30s is wrong; lower it
    to 5s. If we never see them click it, raise the TTL or drop the
    button.
  * **Crash-looping threshold.** "≥3 exit events in 60s" is a guess
    too. Fly's restart cap is 10; we want to flag *before* the cap
    so the UI shows trouble while restarts are still happening.
    Calibrate against real failures we record post-launch.
  * **Diagnosis sentences.** The list of patterns is what we've
    seen. New failure modes will need new patterns. Keep the
    fallback ("compute layer reports trouble; check `mix
    gbrain.brain.compute`") generic and harmless so an unknown
    pattern degrades gracefully.
  * **Permissions.** `mix gbrain.harness.netcheck` runs from a
    developer's laptop attached to staging via `mix
    gbrain.console`. It needs the mothership's Fly credentials. We
    already have those in the encrypted credentials file; no new
    secret surface.
  * **Should this be a poller instead?** Tempting, but a poll on
    every harness costs us a Fly API call per brain per cadence, and
    the agent presence channel already gives us a "something's
    wrong" trigger. Keep this on-demand; if the lifecycle plan
    later wants a Layer 1 reaper, that's its decision.

## Non-goals

  * Not auto-recovering crashed machines. That's the lifecycle
    plan's territory.
  * Not building a generic "diagnose anything" pane in the UI. The
    chat error pane and brain detail banner are the only two places
    a real user encounters this.
  * Not replacing the agent presence channel. That stays the
    primary "is the agent doing anything" signal; this slice is
    purely about the compute layer underneath it.
