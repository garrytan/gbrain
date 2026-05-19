# Plan: Unified chat stream — every event in one ordered, persisted, multi-viewer transcript

**Status:** designing 2026-04-28. Cross-ref: [harness-control-channel.md](harness-control-channel.md) (the WS protocol layer this plan builds on), [harness-health.md](harness-health.md) (per-harness subscriber lifecycle pattern this plan mirrors).

## What we're solving

Today the chat thread is a thin slice of what's actually happening. Person says something, brain says something back. Between those, the brain might fire a dozen tools, read files, query the web, hit skills — and the user sees nothing. A complex turn can take 30s+ with zero feedback. They sit on a blank composer, refresh, lose even the implicit "I sent something" state.

The constraint that drives the design: **anything visible in the chat must be part of one persisted, ordered stream that survives a refresh and looks the same to every viewer of that harness.** Person messages, assistant replies, system events ("brain didn't reply", "machine restarted"), and the agent's reasoning trail (tool calls, intermediate thoughts) all live in the same stream. They render differently, but they're stored the same way.

That framing simplifies a bunch of incidental questions ("where do reasoning events live?", "how does a refresh restore them?", "what if two tabs look at the same brain?") into one question: how do we make the chat stream the source of truth for *everything*?

## The shape

Today there's `openclaw_messages` — rows with `role: :user | :assistant | :system`, ordered by `inserted_at`, broadcast on the harness's PubSub topic when written. The chat LV loads them on mount, subscribes for live updates, and renders them as bubbles.

Extend the same row model to cover the new event kinds:

- `:user` — a person sent a message. Persists today.
- `:assistant` — the brain replied. Persists today.
- `:system` — the app injected a notice ("brain didn't reply: :no_endpoint_url"). Persists today.
- `:agent_event` — *new.* A reasoning event from openclaw: tool call, tool result, thinking delta. The payload is whatever openclaw sent us; the renderer decides what to show.

One table, one ordering, one fan-out. No parallel `openclaw_session_events` table. The chat thread *is* the stream.

### Schema delta

`openclaw_messages` today has `role`, `content`, `user_id`, `meta`, `inserted_at`. The minimum change:

- Extend the `role` enum (or rename it `kind`) to include `:agent_event`.
- Add `run_id` (string, nullable) so events from one agent run can group together — the renderer can collapse "5 tool calls" into one block if it wants.
- The `meta` column is already a map; agent events store their event type + payload there. No new columns for that — the renderer reaches into `meta` based on `kind`.

That's it for the schema. No new table, no parallel cascade-delete to manage, no two ordering systems to reconcile.

### Subscriber that turns gateway events into rows

One GenServer per brain holds a long-lived WS to the gateway, calls `sessions.messages.subscribe { sessionKey: "brain-#{id}" }`, and on each event frame inserts an `openclaw_messages` row with `kind: :agent_event` plus broadcasts it on the harness's existing PubSub topic. The same write path that already exists for `:user`/`:assistant`/`:system` messages — just a new kind feeding it.

Lifecycle: starts when the harness's machine reaches `:running`, stops on `:destroyed`. Reconnects on disconnect. Same shape as the brain-presence subscriber from [harness-health.md](harness-health.md) — this is a known pattern in the codebase.

### The agent-event contract — what every agent module hands to mothership

The chat stream is brain-scoped, not agent-scoped. Today's brain runs openclaw; tomorrow's may run hermes; the day after, both could be options. The chat UI must not need per-agent rendering code — otherwise every new agent integration becomes a frontend project. The fix is a normalized event shape that every agent module translates *into* before pushing to mothership.

```elixir
defmodule GBrain.AgentEvent do
  @moduledoc """
  One activity event in a harness's chat stream — translated by the
  agent module from its native event shape into this normalized form.
  """

  @type kind ::
          :tool_call     # agent invoked a tool. verb = "Reading taxcolp.ccctcc.us"
          | :tool_result # tool returned. verb = a one-line result summary
          | :thought     # intermediate reasoning. verb = the thought text
          | :status      # state change ("agent started", "waiting on tool", "aborted")
          | :other       # catchall for event types the translator doesn't classify

  @type t :: %__MODULE__{
          run_id: String.t() | nil,
          kind: kind(),
          verb: String.t(),  # the one-line user-facing description. Required.
          meta: map()        # agent-specific payload, opaque to the UI. Optional.
        }

  defstruct [:run_id, :kind, :verb, meta: %{}]
end
```

**The recording function** mothership exposes — the only thing agent modules call to push events into the stream:

```elixir
# in GBrain.Harnesses (or a thin AgentControl wrapper)
@spec record_agent_event(Brain.t(), AgentEvent.t()) ::
        {:ok, Message.t()} | {:error, Ecto.Changeset.t()}
def record_agent_event(%Brain{} = brain, %AgentEvent{} = event) do
  # 1. Insert openclaw_messages row: kind=:agent_event, content=event.verb,
  #    run_id=event.run_id, meta=event.meta
  # 2. Phoenix.PubSub.broadcast on the brain topic
  # 3. Return the inserted row
end
```

That's the entire contract for "an agent does a thing and the chat reflects it." Persistence, multi-viewer fan-out, refresh-survival — all delivered by mothership; the agent module never touches PubSub or the DB directly.

**Per-agent translators.** Each agent has a small module whose only job is mapping native events to `AgentEvent`s. For openclaw:

```elixir
defmodule GBrain.OpenClaw.EventTranslator do
  @doc """
  Translate one openclaw gateway event frame into zero-or-more
  AgentEvents. Returning `[]` is fine — some frames are noise we
  don't surface in chat (heartbeats, internal state ticks).
  """
  @spec translate(map(), String.t() | nil) :: [AgentEvent.t()]
  def translate(%{"event" => "session.tool", "payload" => p}, run_id) do
    [%AgentEvent{
       run_id: run_id,
       kind: :tool_call,
       verb: tool_verb(p),    # "Reading taxcolp.ccctcc.us" — agent-specific verb formatter
       meta: p
     }]
  end

  # ... clauses for session.message, session.tool_result, etc.

  def translate(_, _), do: []  # unknown / unhandled = skip
end
```

The translator is the only openclaw-specific piece the chat path touches. A future hermes integration adds `GBrain.Hermes.EventTranslator` with the same shape; mothership doesn't change.

**Verbs are the agent module's responsibility.** No central "what does a fetch tool look like" registry. The verb string belongs to the agent that emitted the event; if openclaw's `fetch` tool produces "Reading X" and hermes's `web.get` produces "Fetching X", that's fine — both render as one line in the same UI. Translators degrade to a generic verb for unknown event kinds (e.g. `verb: "Working…"`, `kind: :other`) so an unfamiliar event still ticks the activity feed without crashing or rendering raw payload.

**The UI never branches on agent type.** It branches on `kind` (which determines the icon / treatment) and renders `verb` as the line text. That's the entire surface the chat needs to know.

### Refresh = the same query

Because every kind of message is in the same table, the existing `Brains.list_messages/2` (which the LV already calls on mount) just starts returning agent events too. The render branches on `kind` to decide bubble vs ghost-line vs status pill. There's no separate "load events for the latest run" code path.

A user who refreshes mid-reasoning gets the same thread they had before refresh, including all events received so far. A second viewer arriving on the URL loads from the same query, sees the same picture. Live updates fold in via PubSub the same way.

### Crash recovery

This is the part the user explicitly called out. Two layers of recovery:

1. **Mothership crashes.** Subscriber dies. When mothership comes back, lifecycle wiring restarts subscribers for every harness in `:running` state. Events emitted during the outage are gone from our view — but openclaw still has them on the gateway side. On subscriber start, also call `sessions.preview` (or `chat.history` — depending on which one returns events vs. just transcripts) to backfill any rows we missed since the last `inserted_at` we recorded for that harness. Best-effort; if backfill fails or isn't possible, we log a "missed events during outage" system message into the stream so the gap is visible rather than silently invisible.

2. **Subscriber crashes alone (gateway / network blip).** Reconnect with backoff. Same backfill-from-gateway pattern on reconnect. The gap is small; backfill closes it.

3. **Gateway loses state too.** Now we genuinely can't recover. The system message says so. The next user message starts a new run and the trail resumes from there.

The principle: openclaw is the canonical source for what happened; we're a fast-render, multi-viewer cache. When we diverge, openclaw wins on next sync. This is exactly the rule [`lib/gbrain/open_claw.ex`](../../lib/gbrain/open_claw.ex) already states for chat transcripts. Extending it to events keeps the rule consistent.

### Render

Inline in the chat thread, ordered by `inserted_at`, grouped by `run_id`. Events render inside a `<details>` collapsed by default — the casual user gets the magic-helper experience, anyone who wants to see the trail clicks to expand.

```
[Brad: 09:21] Are property taxes up to date for 111 Bear Ridge?

  ▸ Working… reading taxcolp.ccctcc.us           (collapsed: spinner + most-recent verb)
  
[Brain: 09:22] I found the lookup tools! ...
```

Expanded, the same block shows every event:

```
  ▾ Used 5 tools · 12s                            (after completion)
       Read /data/.openclaw/workspace/...
       Searched skills inventory
       Fetched taxcolp.ccctcc.us/lookup/
       …
```

The `<summary>` changes with the run state without requiring the user to expand it:

- **Running**: spinner + most-recent event verb ("Working… reading sources"). Updates as new events arrive. Gives users who never expand a non-zero signal that the Harness is doing real work, not just sitting.
- **Completed**: static summary ("Used 5 tools · 12s") so the trail block doesn't disappear from the conversation but doesn't dominate visually either.
- **Failed / aborted**: state shown in the summary so the failure is visible without expanding.

Visual treatment for the expanded events: smaller, lower-opacity, monospaced for the action verb. Stays visible after the run completes — it's part of the conversation, just collapsed by default.

This split — magic by default, watchable on click — also defers two concerns to when they matter:

- **Translation of raw events to user-friendly verbs** becomes a power-user nicety, not a prerequisite. Casual users never see the raw stuff.
- **Tool-arg privacy in multi-viewer mode** still matters (the arg is persisted regardless of UI), but it only renders when someone explicitly expands. Buys us time to land redaction policy before it bites.

### Steering (later, but designed in now)

When we add the ability to interrupt a run mid-flight, the obvious place is a "stop" affordance next to the busy indicator. Mechanically that's another event in the same unified stream — a `:steer` kind flowing user → brain, persisted alongside the events it's interrupting, broadcast to all viewers so everyone sees the abort happen. The unified-stream design supports this without restructuring; it's a future PR, not a future redesign.

## Complexity and maintenance

What's novel vs. what we already have a pattern for:

| Piece | Already a pattern? | Maintenance cost |
|---|---|---|
| One GenServer per brain, registry-keyed, supervised | Yes — brain agent presence works exactly this way | Low — one more child under an existing supervision tree |
| WS subscribe-and-forward (vs. our current one-shot `OpenclawGateway.call`) | No — the lib only does request/response today | Medium — extending the lib widens its API surface; future openclaw protocol changes touch one more code path |
| Persisting events as `openclaw_messages` rows with a new `kind` | Yes — same table, same broadcast, same load query | Low — no schema fork; the row count goes up, but `openclaw_messages` was always going to grow |
| Lifecycle hook on machine status transitions | Yes — same pattern as the presence subscriber start/stop | Low |
| Backfill on reconnect via `sessions.preview` | No — we don't currently call any history method | Medium — depends on the gateway method behaving deterministically; if it doesn't, recovery is best-effort |
| Pruning old rows | We don't prune chat rows today, but at higher event volume we'll need to | Medium — adds an Oban worker + a knob; deciding what "old" means is a product call |

**The complexity that bites is the subscriber lib extension and the backfill semantics.** Everything else is "more of an existing pattern." The first one is unavoidable for any version of this — even the most minimal "show me tool calls live" requires it. The second is unavoidable specifically for the refresh-and-crash-recovery requirement; without backfill, refresh after an outage shows a gap.

**The maintenance burden** is mostly the `openclaw_messages` row growth. Today it's bounded by how often a person types; with agent events it's bounded by how chatty the agent is. Need a pruning strategy and a rough cap on payload size per row.

## Should we do it

The UX problem is real, the constraint that everything be persisted+multi-viewer rules out cheap shortcuts (like a transient in-LV indicator), and most of the pieces re-use patterns the codebase already has. The two genuinely new pieces (subscriber lib API, backfill semantics) are unavoidable for any version that meets the stated requirements, so there's no honest "smaller version" to suggest.

If we choose to skip: the chat stays as it is — a black box during reasoning. The alternative is "show *something* during the wait" via a polling RPC, but that's a different feature with a different UX, doesn't satisfy the multi-viewer requirement cleanly, and adds load to the gateway every few seconds per open chat tab. Not a real fallback.

## Milestones

Each milestone is mergeable on its own with tests passing. Order chosen so the user-visible payoff comes as early as possible.

### M1 — Add `:agent_event` kind to `openclaw_messages`
Migration extending the role enum (or renaming to `kind` and migrating data). Add nullable `run_id`. Existing chat code untouched. New schema test pins the enum values.

### M2 — Subscriber API on `OpenclawGateway`
Extend the lib so a caller can open a long-lived WS, send a subscribe-style method, and receive event frames as messages to a process. Tests in the package against a stub gateway: subscribe, simulated events arrive at the listener, unsubscribe / connection-close cleans up.

### M3 — `SessionSubscriber` GenServer + supervisor + lifecycle
GenServer per brain, Registry-keyed, started on `:running`, stopped on `:destroyed`. On each event: insert an `openclaw_messages` row with `kind: :agent_event` and broadcast on the brain topic. Reconnect with backoff. Test: provision a brain (stub adapter), simulate gateway events, assert rows + broadcasts. Destroy brain, assert subscriber terminates.

### M4 — Render path
LV picks up `:agent_event` rows from the existing `Brains.list_messages/2` and renders them inline in the thread, grouped by `run_id`, between user message and assistant reply. Refresh-survives test: load chat, simulate events, mount a fresh LV against the same brain, assert events render.

### M5 — Backfill on reconnect
On subscriber start (cold or after disconnect), call `sessions.preview` (or whatever method returns historical events) and merge events that aren't already in the table. If backfill itself fails, write one `:system` row noting the gap. Test against a stub gateway that returns events newer than the last seen `inserted_at`.

### M6 — Pruning + ops
Oban worker to keep row count bounded — strategy TBD (probably "events older than N days, kept only if tied to a recent run"). Mix task `gbrain.harness.events <id>` for ad-hoc dumps, fitting the `gbrain.harness.*` family. Doc note in `docs/harness-debug.md`.

## Open questions

1. **Does `sessions.messages.subscribe` replay from-the-beginning or only stream forward?** Determines whether backfill is a separate concern or comes free with subscribe. Test against a real gateway before locking M2's API.

2. **Is `:agent_event` one role or several?** Could split into `:tool_call`, `:tool_result`, `:agent_thinking` if the renderer treats them very differently. Current plan: one role with the event type in `meta`, decided by the renderer. Revisit if the renderer code gets gnarly.

3. **Should a person's typing show up live in the stream too?** Today other viewers don't see "Brad is typing…" until the message is sent. Out of scope for this plan but the unified-stream framing makes it natural — a `:typing` event kind, transient, not persisted. Park for now.

4. **Backfill strategy when the gateway has lost the events.** Detection: `sessions.preview` returns nothing for the run. Fallback: write a single `:system` row for the gap. Open question: do we *also* mark the surrounding agent reply somehow so the user knows part of the trail is missing? Probably yes — small visual hint near the message.

5. **Row volume bound.** A chatty agent could write many events per second. Need a rough cap — either coalesce in the subscriber before insert (less granular but cheaper), or rate-limit per brain. Defer to M6 with telemetry from M3 in hand.

## Out of scope

- Replaying old runs as live ("watch this previous turn unfold"). Static render only.
- Cross-brain timelines / org-wide activity feeds. One brain's events stay on one brain's topic.
- Editing events from the UI. Read-only mirror.
- Real-time rich previews (screenshot of fetched page, table from a query). Events carry text summaries; rich previews can come later.
