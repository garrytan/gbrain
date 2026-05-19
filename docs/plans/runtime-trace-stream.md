# Plan: Network-streamable runtime trace for the chat UI

**Status:** parked 2026-04-29. Likely picked up next week. Cross-ref:
[agent-reasoning-stream.md](agent-reasoning-stream.md) (the related,
*persisted* event stream for tool calls and thoughts; the trace described
here is *ephemeral* live IO and complements it),
[harness-control-channel.md](harness-control-channel.md) (the WS protocol
this would extend),
[openclaw-protocol.md](../openclaw-protocol.md) (the upgrade procedure
for adding a new openclaw method).

## What we're solving

When a user sends a non-trivial prompt, the brain may run for tens of
seconds while it executes tools, thinks, and assembles a reply. The
chat UI today shows:

- A "thinking" bubble (good — landed 2026-04-29 as part of the chat
  redesign in this branch).
- The discrete agent events that openclaw publishes via
  `sessions.messages.subscribe` (good — these become the bubble's
  expandable "steps").

What's missing for power users / operators / a developer staring at
their own brain:

- The *ambient* runtime IO. The agent's stdout/stderr. What process
  it spawned, what it printed mid-execution, the noise that doesn't
  rise to a discrete "event" but is exactly what you want to read
  when something feels stuck.

We want a "Show trace" affordance in the chat UI: a togglable side
pane that live-tails this stream, console-style.

## What we tried, and why it was wrong

The first cut (commit pulled before merge, see this branch's history
for the diff) added a trace pane backed by `GBrain.Harnesses.LogStreamer`.
That module already broadcasts log lines on the harness's PubSub topic;
the chat LV already subscribes; the not-ready pane already renders
those lines via `<.setup_log>`. So plumbing was almost free — drop in
a side pane, render the existing `:log` assign.

The flaw is in the source, not the plumbing:

- `LogStreamer`'s Docker path spawns a `Port` to `docker logs -f` and
  reads stdout from the local Docker daemon socket
  (`lib/gbrain/harnesses/log_streamer.ex:120-141`). That works on a
  developer's laptop and **nowhere else**: it depends on the
  mothership host having direct daemon access to the host running the
  brain container. Cross-host = no. Multi-tenant scale = no.
- `LogStreamer`'s Fly path doesn't stream stdout at all — it polls
  `Fly.Machines.get_status/1` every 2s and broadcasts state
  *transitions* (`log_streamer.ex:155-187`). The docstring already
  flags this: "Real container log streaming via Fly's logs API is a
  Phase 3 follow-up."

So the trace pane shipped a dev-only experience dressed up as a
product feature. On staging/prod (Fly) the pane would have rendered
empty forever. That's worse than not having the affordance —
"Waiting for runtime output…" with no output ever arriving is
actively misleading.

The directive that crystallized the constraint:

> "Whatever you choose it can't go through Docker. It MUST be done
> over a network if this is done at scale, and it's possible to
> stream IO over a socket."

That is the right framing. A trace stream that only works with one
adapter is not a trace stream.

## The architecture this calls for

The mothership already speaks one network-portable, adapter-neutral
protocol with the brain: the openclaw gateway WS. We use it for:

- Synchronous calls (`agent`, `health`, `skills.status`)
- Long-lived subscriptions (`sessions.messages.subscribe`)

A runtime trace is just another long-lived subscription. The shape we
want, agent-side:

```
mothership                     gateway (in brain container)
─────────                      ─────────────────────────────
  ws.subscribe                  → registers listener
    method = "runtime.io.subscribe"
    params = { sessionKey?, fromSeq? }
                                ← {type:"event", event:"runtime.io",
                                    payload:{
                                      stream: "stdout"|"stderr",
                                      ts, seq, line: "..."
                                    }}
                                ← (one frame per line, indefinitely)
  ws.unsubscribe                → drops listener
```

The mothership wraps this with one new module —
`GBrain.OpenClaw.RuntimeTraceSubscriber` — that mirrors the shape of
`GBrain.OpenClaw.SessionSubscriber` but persists nothing. Lines are
broadcast on the harness's PubSub topic as `{:brain_event, :trace, line}`
and consumed only by chat LVs that have the trace pane open.

Adapter-neutrality falls out for free: every adapter's brain runs the
same openclaw image, exposes the same WS, speaks the same method.
Docker, Fly, future Kubernetes — the mothership doesn't know or care.

## What we'd need before implementing

The plan is gated on one upstream decision: **does openclaw expose a
runtime IO subscribe method?** Three branches.

1. **Yes, already** — we missed it in the protocol survey. Wrap it in
   `packages/openclaw_gateway/`, build the subscriber + the LV pane,
   ship. Smallest path. **This is the first thing to check before
   investing further.**
2. **No, but the openclaw maintainers would accept a PR** — write the
   spec (frame shape above), implement upstream, then do (1).
   Coordination cost; depends on their roadmap.
3. **No and won't happen upstream** — add a sidecar to
   `docker/runtimes/openclaw/` that tails the agent's stdout/stderr
   and publishes it on a separate WS endpoint we expose alongside the
   gateway. New `packages/openclaw_runtime_trace/` package wraps the
   client. More moving parts but unblocks us without external
   coordination.

(1) and (3) are both implementable inside this repo + the runtime
image. (2) requires an upstream conversation we haven't had.

## What stays from this branch

The trace pane was pulled, but two adjacent fixes that this work
exposed *did* land and remain:

- **Event translator overhaul** (`lib/gbrain/open_claw/event_translator.ex`)
  — drops transport noise (`health`/`tick`/`presence`), drops
  `chat`/`agent`-lifecycle events (duplicate of the synchronous reply
  or not user-facing), and stops the catchall from polluting the
  chat with "Working…" rows. Lights up the `agent + stream:tool`
  case the moment openclaw starts emitting tool events that way.
- **Chat UI: thinking bubble** (`lib/gbrain_web/live/workspace/brain_chat_live.ex`)
  — consecutive agent events collapse into one expandable bubble per
  run. The trace pane was meant to live next to this; the bubble
  works fine on its own.

Combined, these mean: when the trace pane comes back, the chat
*already* shows useful steps. The pane adds the lower-level firehose
on top of the structured trail, not as a replacement for it.

## Milestones (when we pick this up)

1. **Survey openclaw v3 for an existing IO subscribe method.** Read
   the gateway source / docs. Output: branch decision (1, 2, or 3
   above). One sitting.
2. **Spec the wire shape.** Either ratify what openclaw already
   exposes, or write the spec for the new method/sidecar. Document
   in `docs/openclaw-protocol.md` alongside the existing methods
   table.
3. **Wrap it in `packages/openclaw_gateway/`** (or a sibling
   `packages/openclaw_runtime_trace/` if branch 3). One new public
   function: `subscribe_runtime_io(url, token, params, listener_pid,
   opts)` returning `{:ok, sub_pid}` and forwarding
   `{:gateway_event, frame}` messages. Tests with a fake WS server.
4. **`GBrain.OpenClaw.RuntimeTraceSubscriber` GenServer**, mirroring
   `SessionSubscriber`'s shape: per-harness registry, exponential
   reconnect, lifecycle-driven start/stop. Broadcasts
   `{:brain_event, :trace, line}` on the harness's PubSub topic. Tests
   exercise reconnect + drop on adapter teardown.
5. **Chat LV: trace pane behind a toggle.** Same UI as the pulled
   version (right-side console, monospace, newest at top), but now
   lazy: don't subscribe the pane until the user opens it,
   unsubscribe when they close it. Avoids paying the WS cost for
   every chat session a multi-viewer org has open.
6. **Auth + scopes.** Runtime IO is sensitive (could leak credentials
   the agent passes to spawned tools). Subscription should require
   `operator.read` at minimum and possibly a new `runtime.trace`
   scope so we can grant trace access independently of chat access
   later. Decision deferred to milestone 2.

## Open questions

- **Is the trace per-harness or per-session?** A brain hosts multiple
  sessions concurrently (the openclaw concept of "session" — one
  conversation thread). Should one chat LV's trace pane see only the
  IO for *that* session, or for the whole brain process? Per-session
  is more readable; per-harness is simpler to subscribe to. Probably
  per-session, but spec should say so explicitly.
- **Backpressure and rate limiting.** A misbehaving tool could spew
  megabytes of stdout. The subscriber needs a bytes-per-second cap
  and a "trace truncated — N lines dropped" indicator in the UI.
- **Backfill on connect.** If the mothership re-subscribes after a
  reconnect, do we want the last N lines replayed, or only new ones?
  Replay is nicer for users but doubles complexity; openclaw would
  need a small ring buffer. Default to "new only" if undecided.
- **Sensitive content.** Same concern as above re scope: the agent
  may run shell commands that print API keys to stderr. Consider
  whether the trace pane needs an opt-in per-harness admin setting,
  not just a UI toggle.
- **Fly logs API as a fallback path?** If branches (1) and (2) are
  blocked, we could short-term use Fly's logs API for Fly-adapter
  brains (and accept the asymmetry) instead of the sidecar in (3).
  Probably not worth it — the asymmetry is exactly what got us into
  trouble the first time.
