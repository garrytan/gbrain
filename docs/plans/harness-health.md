# Plan: Brain health monitoring — presence + fault tree on failure

**Status:** designed 2026-04-27. Cross-ref: [harness-control-channel.md](harness-control-channel.md) (the operator-role WS the mothership uses to call methods on a brain — distinct from the brain → mothership presence channel scoped here), [tenant-runtime.md](tenant-runtime.md) (machine lifecycle), [security-secrets.md](security-secrets.md) (where the per-harness auth tokens live).

## What we're solving

The UI status pill currently lies. The "Running" pill is derived from `machines.status` (set by Oban after `create_machine` returns) and a prose-matching heuristic on system messages in the chat stream (`gateway_flapping?`). Neither reflects whether the agent is actually doing useful work right now. We've already seen a brain whose container was up, gateway answered SYN-ACK, but the agent had timed out — pill said "Running," user got a timeout error.

The deeper need: brains have **autonomous obligations** (cron, webhooks, scheduled crawls). They have to be alive even when no human is looking, otherwise crons silently miss. A liveness signal that only fires when a LiveView is open isn't enough. And: a derived signal that depends on the mothership reaching into the harness's network is fragile — a network blip looks identical to a dead brain.

What we want:

1. **Sub-second UI feedback when the agent goes away.** The connection itself is the signal; we don't probe and wait for a timeout.
2. **Always-on liveness** — detect failures whether or not a human is watching, so we can act on them (auto-recovery later, surfacing now).
3. **Diagnostic depth on failure** — when liveness drops, know *what* broke (agent crashed? container exited? host gone?) and what to recover.
4. **Cluster-correct** — works on 1 node today, works across N Fly machines tomorrow without an architectural change.
5. **Cheap in steady state** — the 99% case where everything is fine should approach zero idle work.

## The architecture: presence as the spine

The brain's openclaw process holds a Phoenix.Channel connection to the mothership. While the channel is open, the Harness is **present** — tracked cluster-wide via `Phoenix.Presence`. When the channel drops (network gone, container exited, openclaw crashed), Phoenix's built-in channel heartbeat catches the absence and Presence broadcasts a `leave` diff within ~30s. LiveViews subscribed to the topic update immediately, on every node, with no polling.

When presence drops we don't *just* mark the brain unreachable in the UI — we drop into a **fault tree** to diagnose what actually broke and (later) recover it.

| Layer | When it runs | What it answers | Mechanism |
|---|---|---|---|
| **Presence** (the spine) | Always-on | "Is the agent's event loop processing? Can it reach us?" | Openclaw plugin holds a Phoenix.Channel; `Phoenix.Presence` tracks cluster-wide |
| **Fault tree** (on `leave` only) | Only when presence drops | "Why is it gone? What recovers it?" | Layered probes (agent WS → adapter status → host), exponential backoff |
| **Belt-and-braces sweep** (safety net) | Low cadence (5min Oban) | "Is presence lying? Did the channel zombie out?" | Operator-role WS `health` probe |

Presence is the primary signal. The fault tree only activates when presence says something is wrong. The sweep is a paranoid safety net for the rare "channel held open but agent hung" case.

## Why Phoenix.Presence — and where else it applies

Phoenix.Presence is a CRDT-backed, cluster-distributed registry for "who/what is currently connected." We're using it for brain agent liveness, but the same primitive is genuinely the right tool for several other problems on our roadmap. Worth documenting so we don't reinvent it elsewhere.

**Properties that matter:**

- **Cluster-correct out of the box.** A connection lands on node A; every node sees the entry. No `:global`, no Horde, no leader election. Works on 1 node and on N nodes identically.
- **Automatic on disconnect.** When a tracked process dies (or its connection drops), the CRDT removes the entry and broadcasts a `leave` diff. We don't write disconnect detection; Phoenix does.
- **Diff broadcasts.** Subscribers get joins/leaves/metadata-updates pushed; they don't poll. UI is reactive without us writing the reactive parts.
- **Open protocol.** Phoenix.Channel has clients in JS/TS, Go, Elixir, Rust, Python, and others. Anything that can speak the protocol can join the registry — we're not locked to a single language for participants.
- **Cheap.** Per-entry memory is small. Diff broadcasts are bounded by *change rate*, not by *fleet size*.

**Where else this primitive solves problems we'll hit:**

- **Machine / host presence** (deferred from this slice). A second channel topic, e.g., `brains:<id>:machine`, owned by a runtime supervisor outside the openclaw process. Same Phoenix.Presence machinery, different reporter. The LV combines both at render time. (See "Open questions" for what would own that channel.)
- **Future agents.** When `:hermes` or another agent lands, it joins a parallel presence topic. The mothership doesn't care which agent reports; the topic naming carries the agent kind.
- **Org member chat presence.** "Who from your team is also looking at this harness right now" — same machinery, different topic.
- **Worker / job runner liveness.** If we ever run our own background worker pool outside Oban (long-running streaming jobs, voice sessions, etc.), they can self-report presence on a `workers:<kind>:<id>` topic and the mothership knows what's currently alive.

The shared rule: anything where the question is **"is X alive right now and how do I find out the moment it isn't"** is a presence problem.

## Topic composition: function, not string munging

Topic names are strings, but they're not freely-formed strings. The shape `brains:<id>:agent` is a contract between the brain plugin, the channel join handler, the auth check, the LV subscriber, and the Presence module. Spelling it as a string in five places is a bug factory.

**Rule:** every topic in this system is composed by a function on the Presence module that owns it. Callers never concatenate.

```elixir
defmodule GBrain.Brains.AgentPresence do
  use Phoenix.Presence, otp_app: :gbrain, pubsub_server: GBrain.PubSub

  @doc "Canonical topic for a brain's agent presence."
  @spec topic(integer()) :: String.t()
  def topic(brain_id) when is_integer(brain_id), do: "brains:#{brain_id}:agent"

  @doc "Parse a topic back to its harness_id, or :error."
  @spec brain_id_from_topic(String.t()) :: {:ok, integer()} | :error
  def brain_id_from_topic("brains:" <> rest) do
    case String.split(rest, ":") do
      [id_str, "agent"] ->
        case Integer.parse(id_str) do
          {id, ""} -> {:ok, id}
          _ -> :error
        end
      _ -> :error
    end
  end

  def brain_id_from_topic(_), do: :error
end
```

Channel `join/3`, the LV subscriber, and the auth socket all call `AgentPresence.topic(brain_id)` — never inline strings. When we add `:machine` later, the second module owns its own `topic/1` and the pattern stays consistent. The brain-side plugin can't call our Elixir module, but it carries a corresponding helper in its own source so neither side embeds the literal.

## Data model

The truth source is split between Presence (in-memory CRDT, ephemeral) and DB columns (durable history, last-known-good when no LV is open and for the cached sidebar render).

```
machines
  ...
  last_agent_at         utc_dt    last successful presence join or meta update
  last_agent_status     enum      :ok | :degraded | :unreachable | :unknown
                                    derived from presence + agent meta
  last_agent_latency_ms int       most-recent server_received_at - client_sent_at
                                    (network + clock-skew indicator; useful as
                                     a per-harness trend, not an absolute number)
  consecutive_failures  int       resets on successful presence diff
```

`machines.status` (the lifecycle enum: `:pending → :provisioning → :running → :degraded → :stopped → :destroyed`) is unchanged — it tracks the **operator's intent**, not real-time health. The new columns track **observed reality**. The two compose at render time:

```
render_status =
  case machines.status do
    :running -> derive_from_presence(brain) || last_agent_status
    other    -> other  # provisioning, stopped, destroyed render directly
  end
```

The LV's preferred source is live presence (subscribed via diff); the DB columns are the cached fallback for cold-mount renders before the first diff lands.

## Brain side: openclaw plugin

Openclaw exposes a real plugin SDK (`openclaw/plugin-sdk/*`). We ship a small native plugin as part of the gbrain-runtime image; openclaw loads it from the in-image install path on gateway start.

**Why a plugin, not a sidecar:** the plugin runs *inside* the openclaw gateway process. Plugin alive ⇔ gateway alive ⇔ agent capable of being responsive. End-to-end signal — the channel-zombie case (transport up, agent hung) is impossible at the plugin layer. A separate sidecar process couldn't make the same guarantee.

**Layout.** Treated as a monorepo package — same anatomy as something we'd publish to npm, just kept local under `packages/`. Package name in `package.json` is `@gbrain/openclaw-to-gbrain-host` (publishable identity matches local path). The `openclaw-` prefix follows openclaw's bundled-plugin naming (`acpx`, `voice-call`, etc.) — no `-plugin-` infix.

```
packages/openclaw-to-gbrain-host/
  src/
    index.ts             plugin entry — definePluginEntry
    channel.ts           wraps `phoenix` npm Channel client + reconnect
    heartbeat.ts         30s tick; reads `openclaw gateway health`; emits update_meta
    topic.ts             topic(brainId) helper — mirrors GBrain.Brains.AgentPresence.topic/1
  test/                  bun test — see "Tests for the package" section
  package.json           { "name": "@gbrain/openclaw-to-gbrain-host", "private": true, ... }
  README.md              what + why + env contract
```

The Dockerfile COPYs this into the runtime image at build time:

```dockerfile
COPY packages/openclaw-to-gbrain-host /opt/openclaw-plugins/openclaw-to-gbrain-host
RUN cd /opt/openclaw-plugins/openclaw-to-gbrain-host && bun install --production
```

Future runtime images (GPU variant, headless variant, microVM image) consume the same package by COPY-ing from the same path. No vendoring, no submodules.

**Env contract.** All from the mothership's `Harnesses.provision/1` → adapter env. Plugin fails fast if any are missing.

| Var | Set by | Purpose |
|---|---|---|
| `BRAIN_ID` | already passed | Identifies the brain in `phx_join` |
| `GATEWAY_AUTH_TOKEN` | already passed | Per-harness auth (reused from operator-role channel) |
| `GBRAIN_HOST_URL` | **NEW** — passed by `Harnesses.provision/1` | `ws://host.docker.internal:4300` (dev) or `wss://gbrain.fly.dev` (prod) |

**Behavior.**

```
on plugin startup:
  socket = new Socket(`${GBRAIN_HOST_URL}/socket/brain-agent`, {
    params: { token: GATEWAY_AUTH_TOKEN, brain_id: BRAIN_ID },
    reconnectAfterMs: backoffWithJitter,
  })
  socket.connect()

  channel = socket.channel(topic(BRAIN_ID), {})
  channel.join().receive("ok", () => log("agent presence joined"))

  every 30s:
    health = await runOpenclawGatewayHealth()
    channel.push("update_meta", {
      seq: nextSeq(),
      client_sent_at_ms: Date.now(),
      last_agent_tick_at: nowIso(),
      gateway_ok: health.ok,
    })
```

The Phoenix `Socket` already handles channel-level heartbeats (built-in) and reconnect backoff. We just configure jitter on top of its `reconnectAfterMs` to avoid reconnect storms after a mothership deploy.

## Mothership side: socket + channel + presence

**Files.**

```
lib/gbrain/harnesses/agent_presence.ex     Phoenix.Presence module + topic/1
lib/gbrain_web/channels/
  brain_agent_socket.ex                 Phoenix.Socket — auth handshake
  brain_agent_channel.ex                Phoenix.Channel — joins + presence track + meta updates
```

**Endpoint registration** in `lib/gbrain_web/endpoint.ex`:

```elixir
socket "/socket/brain-agent", GBrainWeb.BrainAgentSocket,
  websocket: [check_origin: false]   # brains aren't browsers; origin check is meaningless
```

**`BrainAgentSocket.connect/3`** validates the per-harness token. Connect params carry `token` and `harness_id`; we look up `openclaw_credentials` by `harness_id`, compare tokens with `Plug.Crypto.secure_compare/2`, and `assign(socket, :brain_id, brain_id)` on success. Mismatch returns `:error` (drops the connection).

**`BrainAgentChannel.join(topic, _params, socket)`** verifies the brain_id parsed from `topic` matches the brain_id assigned in the socket — defense-in-depth against a brain trying to squat another brain's topic with its own valid token. Then `AgentPresence.track(socket, "brain:#{brain_id}", initial_meta)`. Returns `{:ok, socket}`.

**`handle_in("update_meta", payload, socket)`** validates the payload shape (small allow-list of keys), stamps `server_received_at_ms` on receipt, computes `latency_ms = received - client_sent_at`, then `AgentPresence.update(socket, "brain:#{brain_id}", &Map.merge(&1, payload_with_latency))`. Updates also write to `machines.last_agent_*` columns so cold mounts have a cached value.

**Why the channel module lives under `lib/gbrain_web/channels/`** and not `lib/gbrain/`: a Phoenix.Channel is a web-layer concern (it's a WS endpoint, parallel to controllers/LiveViews) and should not import from `GBrain.Infra`. It calls into `GBrain.OpenClaw.Credential` for auth lookup — that's already exported. Boundary stays clean.

## Fault tree: what happens when presence drops

When `Phoenix.Presence` emits a `leave` for a brain, that's the trigger to drop into deeper probes. The fault tree is a state machine; each level has its own probe and cadence, and exponential backoff so a dying host doesn't get hammered.

| Level | Probe | Default cadence | Promote when | Backoff |
|---|---|---|---|---|
| 0 — agent healthy | (presence is the probe) | continuous | n/a (top) | — |
| 1 — agent down | Operator-role WS `health` | 30s | agent passes → climb to 0 | 30s × 2^k, cap 5m |
| 2 — container down | `MachineAdapter.status/2` | 60s | container passes → climb to 1 | 60s × 2^k, cap 15m |
| 3 — host gone | Fly machines API ping | 5m | host returns → climb to 2 | 5m × 2^k, cap 1h |

For the Docker dev adapter, levels 2 and 3 collapse — Docker daemon is host-and-container at once, and `docker inspect` answers both. The level set is per-adapter; the promotion/demotion engine doesn't change.

**Recovery hooks** sit at each demotion edge. Out of scope for the v1 slice — detect + report only — but the natural insertion points are clear:

- 0 → 1 (agent died, container alive): `RecoverAgent` job exec-restarts inside the container.
- 1 → 2 (container died, host alive): `RecoverMachine` job calls adapter `start_machine`, falling back to recreate.
- 2 → 3 (host gone): on Fly, replace machine on a different host.

## Belt-and-braces sweep

A low-cadence Oban Cron job catches the rare case where presence says "alive" but the agent is hung. The plugin lives inside the gateway process, so this case is genuinely rare — but a paranoid safety net costs almost nothing and pays off the one time it matters.

- `Brains.HealthcheckSweep` worker, scheduled `*/5 * * * *`.
- Finds brains with `machines.status == :running` AND presence-tracked AND `last_agent_at` older than 2min.
- Runs operator-role WS `health` for each. Discrepancies (presence says alive, sweep says dead) get logged + `last_agent_status` corrected.

5min cadence is deliberate — this is a paranoid safety net, not the primary signal. If we tune it more aggressively we've recreated polling.

## Tests for the package

The `@gbrain/openclaw-to-gbrain-host` package owns its own test suite so it stays honest independently of the Elixir suite. Bun ships a built-in test runner; the package's `package.json` carries `bun test` as the entry. Tests live in `packages/openclaw-to-gbrain-host/test/`.

Coverage that matters:

1. **Connect + join with valid creds → joined event fires.** Drives a real WS server (Bun's built-in WebSocket server is enough for tests; we replay the Phoenix channel handshake at the byte level rather than depending on Elixir).
2. **Heartbeat tick → server receives `update_meta` with the expected payload shape.** Drives a fake clock (`bun:test` has timer mocks), asserts the push payload has all required fields and types.
3. **Disconnect → reconnect with backoff + jitter.** Force-close the WS, fast-forward the clock, assert reconnect happens within the expected window.
4. **Topic helper round-trip.** `topic(brainId)` parses back to the same `brainId` via the partner Elixir helper's behavior — pinned by string equality against fixtures the Elixir side also tests against (so a topic-format change has to update both sides explicitly).
5. **Token redaction in logs.** The plugin must never log `GATEWAY_AUTH_TOKEN` even on errors. Assert no log line contains the token bytes.

CI runs the package suite as a dedicated job in `.github/workflows/ci.yml`:

- Step: `cd packages/openclaw-to-gbrain-host && bun install --frozen-lockfile && bun test`
- Hard gate (red build on failure), same tier as `mix test`.
- Triggered on any change under `packages/openclaw-to-gbrain-host/**` AND on every PR to main (so a PR that breaks the package can't merge even if it doesn't touch the package's files directly — e.g. the topic format changing on the Elixir side).

## Migration story

Order matters because the existing UI and `gateway_flapping?` regex are load-bearing in the current codebase.

1. **Schema first.** Add the new `machines` columns. Migration is reversible.
2. **Channel + plugin in dev.** Build the WS endpoint, the Channel module, the Presence module, the openclaw plugin. Verify a brain in dev establishes presence, sends heartbeats, the disconnect path fires `leave` within the channel heartbeat window.
3. **Render derivation.** Update `BrainSidebar.Components` to derive from `(machine.status, presence_for(brain), last_agent_*)`. Feature-flag the new derivation per-LV at first to verify behavior side-by-side with the existing pill.
4. **Drop `gateway_flapping?`.** Delete the prose-matching code, the chat-stream subscription that drives it, the system-message-pattern regex set.
5. **Fault tree (separate slice).** Build the layered probe machinery, hook to `presence_diff` on `leave`.
6. **Belt-and-braces sweep (separate slice).** Oban Cron at 5min.
7. **Recovery hooks (separate slice each).** Each demotion edge becomes its own recovery job with its own scoping doc once we trust the detection layer.

## Milestones

### v1 — Brain agent presence (this slice)

What ships in v1:

- Schema migration: 4 columns on `machines`.
- `GBrain.Brains.AgentPresence` (Phoenix.Presence + `topic/1`, `brain_id_from_topic/1`).
- `GBrainWeb.BrainAgentSocket` + `BrainAgentChannel`.
- openclaw plugin in `packages/openclaw-to-gbrain-host/`.
- `Harnesses.provision/1` passes `GBRAIN_HOST_URL` via adapter env.
- `BrainSidebar.Components` derives status from presence; drop `gateway_flapping?`.
- Tests at every layer:
  - `AgentPresence.topic/1` round-trip property test (topic ↔ brain_id).
  - Channel test: join with valid token = ok; join with mismatched harness_id = error; bad token = error.
  - Plugin tests in `bun test`: connect + join → joined event; heartbeat tick → server receives `update_meta`; disconnect → reconnect with backoff.
  - LV render tests for each derived state.

**Acceptance:** From iex on the running mothership, `AgentPresence.list("brain:3")` shows brain 3 with metadata. Stop the harness's container; presence list empties within ~30s; sidebar pill flips to `:unreachable` in every open tab on every node, no refresh.

### v2 — Fault tree (deferred)

When presence says `leave`, drop into level 1; on continued failure, demote through levels with backoff. Detect-only; recovery is its own slice.

### v3 — Belt-and-braces sweep (deferred)

5min Oban cron polls operator-role `health` for any Harness whose presence says alive but `last_agent_at` is stale.

### Future — machine/host presence channel (deferred)

Second presence topic, owned by something that runs *outside* the openclaw process — a runtime supervisor in Go on the harness's host, or a Fly-side reporter. Same Phoenix.Presence machinery; LV combines agent + machine presence at render time.

### Future — recovery hooks (deferred, one slice per axis)

`RecoverAgent`, `RecoverMachine`, `ReplaceHost`. Each is its own scoping doc.

## Open questions

- **Reconnect storms after a deploy.** Mothership restart → all N brains reconnect. Phoenix scales to 100k+ connections; the cost is in our DB write rate during the reconnect burst. Plugin should add jitter to its reconnect backoff (±20%) to spread the storm over ~30s.
- **What does the user see during an outage?** If the mothership is down when the brain boots, the plugin reconnects with backoff forever; that's correct. But the *user* sees the cached `last_agent_status` from before the outage in the sidebar. Fine in practice; flag if it surprises operators. (Could add a cluster-wide "any connections at all in the last N minutes" derived signal in the LV to render a banner.)
- **Clock skew in the latency metric.** Brain and mothership clocks aren't precisely synced inside containers. The latency number is approximately RTT + skew, not pure RTT. Useful as a per-harness trend, not as an absolute. If we ever want true RTT, server echoes the timestamp and the brain computes the round-trip — refinement, not v1.
- **Auth replay if a token leaks.** The plugin sends the per-harness token on every connect. Token rotation: today we re-use across `recreate_machine`. Worth rotating per recreate at some point — `entrypoint.sh` already rewrites `openclaw.json` on every boot, so the cost is low.
- **Who owns the future machine/host presence channel?** Open: a tiny Go binary in the runtime (likely path), a Fly-side metadata reporter, or supervisord itself with a hand-written client. Decide when v2 of this work lands.
- **Presence metadata size discipline.** Presence broadcasts metadata cluster-wide. We must not put anything user-private in it. Today the metadata is operational only (versions, timestamps, ok flags); enforce that with a code review rule rather than a runtime check.
