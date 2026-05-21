# Harness control: the harness ↔ mothership surface

## What this is

The harness control surface is the canonical Elixir API for everything that flows between a brain's harness (the runtime container where the agent lives) and the mothership (this app). Two-way: harness-initiated requests like "ask the user to approve this," "deliver this secret," "rename this brain," and mothership-initiated pushes like "user resolved an approval," "your name changed," "user is typing."

It sits on top of the timeline data model — see [`docs/decisions/0001-brain-timeline-model.md`](decisions/0001-brain-timeline-model.md). Most operations land as typed events in the timeline; some are purely transient (presence pings, query reads).

In practice it's the chat substrate. When we add new kinds of interactions — file shares, approvals, secret asks, sub-agent reports, scheduled-task fires, tool consoles — each is an event type that rides this substrate. The architecture's job is to make adding one a checklist, not an architecture decision.

## The shape

**One Elixir surface, multiple transports.**

- `GBrain.HarnessControl.<Capability>` — capability modules. Pure Elixir. No transport awareness. Tests hit these directly.
- `GBrainWeb.Channels.HarnessControlChannel` — Phoenix Channel transport. Trusted (the plugin runs in the harness container; per-harness token authenticates the connection once).
- `GBrainWeb.Channels.HarnessPresence` — Phoenix Presence on top of the channel for plugin-connected + user-viewing tracking.
- `GBrainWeb.MCP.*` (future) — MCP server transport. Agent-discoverable tools. Delegates to the same capabilities.
- LiveView handlers, Oban jobs, internal code — call capability modules directly. No wire crossing.

```
        ┌────────────────────────────────────────┐
        │  GBrain.HarnessControl.<Capability>    │
        │                                        │
        │  approvals, brain, chat, secrets,      │
        │  lifecycle, tools, files, billing,     │
        │  schedule, sub_agents, integrations,   │
        │  presence                              │
        │                                        │
        │  Pure Elixir. Plain functions. Each    │
        │  method first calls Authorization,     │
        │  then performs its work, then Audit.   │
        └────────────────────┬───────────────────┘
                             │
        ┌────────────────────┼────────────────────┐
        ▼                    ▼                    ▼
   HarnessControl-       HarnessPresence       MCP server
   Channel               (online tracking)     (future)
   (trusted plugin       on top of the         agent-discoverable
    RPC)                 channel               tools
        │                    │                    │
        └─────────── per-harness auth ────────────┘
                (proxy token in connect params)
```

## The four patterns

Every operation reduces to one of these. Lock the patterns down; the operations fall out.

### request-await

Harness asks; mothership routes to the human via LiveView; the resolution comes back to the caller. Used whenever a human decision or value is required before the harness can proceed.

Examples: approvals (yes/no), secrets (paste a value), BYOK token entry, choice prompts (pick one of N), file picks (which file?), confirmations (any button click).

API shape: `request/3` returns `{:ok, %{action_id, ...}}`; `await/2` blocks on PubSub for the resolution; `resolve/3` is called from the LiveView when the user clicks. Timeouts + expiry handled by `RequestAwait`. The body row's state machine (`:pending → :approved | :denied | :provided | :expired`) is the durable record.

### mutation

Atomic write + broadcast; idempotent on retry; observable. Used when the caller is asking mothership to change its own state in a specific way that doesn't require human input.

Examples: rename brain, update brain settings, set chat-thread name, mark message edited or deleted, archive a chat.

API shape: returns `{:ok, updated}` or `{:error, typed_reason}`.

### emission

Append-only event into the timeline; renders in LiveView via the event-type renderer; never enters the agent's prompt context. Used when the harness wants to tell the user something happened — without that something becoming part of the conversation.

Examples: tool-progress chunks, lifecycle events, file-share notifications, sub-agent status updates, credit-alert pings, scheduled-task fires, integration sync results.

API shape: `emit_<thing>/3` returns `{:ok, %Event{}}`.

### query

Read-only; consistent point-in-time; cacheable. Used when the harness needs to learn something about mothership state.

Examples: get brain name, list recent chat, get active user in chat, get plan info, get credit status.

API shape: `get/1`, `list_*/2`. No side effects.

## The actor model

Every API method takes `actor:`. Same method behaves differently per actor. Trust is enforced **inside** the capability module, never at the transport.

| actor               | what it is                                                | trust |
|---------------------|----------------------------------------------------------|-------|
| `:plugin`           | trusted code inside the harness container                | high  |
| `:agent`            | calls coming through claw's MCP host (i.e., from the LLM)| **low** |
| `{:user, %User{}}`  | a human acting through LiveView                          | "their org permissions" |
| `:system`           | mothership-internal code (LV handlers, Oban, webhooks)   | full |

**Default-deny for unknown actor/op pairs.** The `Authorization` helper holds the policy table; every capability method's first line is an `authorize/3` call.

Examples of how the same method behaves per actor:

- `Brain.rename` with `:plugin` → allowed; the plugin is trusted in-container code.
- `Brain.rename` with `:agent` → routed through `Approvals.request/3` first; the agent has to ask the user.
- `Secrets.deliver` with `:agent` → rejected. The agent never sees secret values.
- `Secrets.deliver` with `{:user, _}` → allowed. The user is pasting their own secret in LiveView.
- Anything with `:system` → allowed; internal callers have full access.

Trust lives in one module. Adding a new transport never opens new privilege paths — `actor: :agent` flows through `Authorization` whether it arrived via MCP, Channel, or anywhere else.

## Module layout

```
lib/gbrain/harness_control/
  authorization.ex        actor → capability → permitted?
  audit.ex                audit-row + observability tagging
  idempotency.ex          key-based idempotent execution
  request_await.ex        request-await pattern engine

  approvals.ex            request/3, await/2, resolve/3
  brain.ex                get/1, rename/3, settings/2, archive/2
  chat.ex                 send_as_agent/3, list_recent/2, edit/3, ...
  secrets.ex              deliver/3, list_refs/1, revoke/2
  lifecycle.ex            emit/3
  tools.ex                emit_started/3, emit_progress/3, ...
  files.ex                share/3, request_pick/3
  billing.ex              emit_credit_alert/3, get_credit_status/1
  schedule.ex             emit_cron_fired/3, request_change/3
  sub_agents.ex           emit_spawned/3, emit_status/3
  integrations.ex         emit_sync_completed/3, request_oauth_grant/3
  presence.ex             list_users_in_chat/1, track_typing/3, ...

lib/gbrain_web/channels/
  harness_control_socket.ex      per-harness auth; assigns :harness
  harness_control_channel.ex     routes wire messages → capability calls
  harness_presence.ex            Phoenix.Presence for online tracking

lib/gbrain_web/mcp/ (future)
  server.ex                      MCP session + capabilities
  tools/                         one file per agent-facing tool
```

Two trees, one boundary. Anything in `gbrain_web/` is a transport; never holds business logic. Anything in `gbrain/harness_control/` is reachable from any transport plus internal callers.

## Shared helpers

The shared helpers are what make capabilities consistent without macros. Capability modules call them by name.

### `Authorization`

Policy table mapping actor → operation → permitted?. Default-deny. Returns `:ok` or `{:error, :forbidden}`.

```elixir
case Authorization.authorize(actor, :brain_rename, harness) do
  :ok -> proceed
  {:error, :forbidden} -> {:error, :forbidden}
end
```

Capability methods always call this as the first step. If it returns an error, the method short-circuits.

### `RequestAwait`

Pattern engine for request→human→response capabilities. Knows nothing about specific event types — capability modules pass in their event-type atom, body module, and identifying parameters.

Mechanically: writes a row via the caller's `create_<type>/2`, subscribes to `"harness_control:<capability>:<action_id>"` on `GBrain.PubSub`, blocks (with timeout) until `{:resolved, action_id, state}` arrives. Returns `{:ok, state}` or `{:error, :timeout}`.

The resolver (LiveView event handler) calls `RequestAwait.resolve/4` which flips the row's state and broadcasts on the same topic.

### `Audit`

One log line + (eventually) one row per state-changing operation. Records `actor`, `op`, `harness_id`, redacted payload, timestamp. Never writes values from secret fields — capability modules pass already-redacted payloads.

```elixir
Audit.record(harness, actor, :brain_rename, %{from: harness.name, to: new_name})
```

For v1 the helper logs via `Logger.info` with a structured tag and captures unexpected raises through `Sentry`. A queryable `harness_control_audit` table can be added later without changing capability call sites.

### `Idempotency`

Wrapper for any method the caller might retry. Accepts an optional `:idempotency_key`; same key → same result, no duplicate row.

```elixir
Idempotency.with_key(opts[:idempotency_key], fn -> work() end)
```

## Adding a new event type

The recipe. Each step is a small additive change in a known file. CI invariants (below) catch what you skip.

```
□ migration              priv/repo/migrations/<ts>_add_<type>_body.exs
                         (new body table + indexes)
□ body schema            lib/gbrain/timeline/<type>.ex
□ event_type enum        lib/gbrain/timeline/event.ex
                         (+1 atom in @event_types)
□ body dispatcher        lib/gbrain/timeline.ex
                         (body_module/1: +1 clause)
□ creator                lib/gbrain/timeline.ex
                         (create_<type>/2)
□ renderer               lib/gbrain_web/components/timeline_components.ex
                         (function component for static bodies)
                         OR lib/gbrain_web/live/workspace/event_<type>_live.ex
                         (LiveComponent for interactive / streaming bodies)
□ renderer dispatcher    timeline_event/1: +1 def clause
□ capability             lib/gbrain/harness_control/<capability>.ex
                         (new module OR new method on existing one)
□ channel handlers       lib/gbrain_web/channels/harness_control_channel.ex
                         (handle_in("<capability>.<verb>", ...) → capability)
□ boundary export        lib/gbrain.ex
                         (export the body schema and the capability)
□ tests                  test/gbrain/timeline/<type>_test.exs
                         test/gbrain/harness_control/<capability>_test.exs
                         test/gbrain_web/channels/<capability>_test.exs
```

### Pattern picking

Match the new event type to one of the four patterns to know what shape your capability has:

- **request-await** — capability delegates to `RequestAwait` for the engine. Body has a state machine.
- **mutation** — capability writes + broadcasts. Returns the updated record.
- **emission** — capability writes + broadcasts. Returns `{:ok, event}`. Append-only.
- **query** — capability runs a Repo query. No side effects.

### Worked example: adding `:tool_run` (hypothetical)

End-to-end illustration. Pattern: emission. Capability: `HarnessControl.Tools`.

```elixir
# 1. Migration.
defmodule GBrain.Repo.Migrations.AddToolRunBody do
  use Ecto.Migration

  def up do
    create table(:timeline_tool_runs) do
      add :tool, :string, null: false
      add :target, :string
      add :status, :string, null: false, default: "running"
      add :started_at, :utc_datetime_usec, null: false
      add :completed_at, :utc_datetime_usec
      add :output_summary, :text
      timestamps(type: :utc_datetime_usec)
    end
  end

  def down, do: drop table(:timeline_tool_runs)
end

# 2. Body schema.
defmodule GBrain.Timeline.ToolRun do
  use Ecto.Schema
  import Ecto.Changeset
  # fields, changesets per the standard pattern
end

# 3. event_type enum (lib/gbrain/timeline/event.ex):
@event_types ~w(text_message approval credit_alert agent_lifecycle tool_run)a

# 4. body dispatcher (lib/gbrain/timeline.ex):
defp body_module(:tool_run), do: ToolRun

# 5. creator (lib/gbrain/timeline.ex):
def create_tool_run(brain, attrs) do
  body_cs = ToolRun.changeset(%ToolRun{}, attrs)
  do_create(brain, :tool_run, body_cs, attrs)
end

# 6. renderer (LiveComponent — tool runs stream).
defmodule GBrainWeb.Workspace.EventToolRunLive do
  use GBrainWeb, :live_component
  # ...
end

# 7. renderer dispatcher (lib/gbrain_web/components/timeline_components.ex):
def timeline_event(%{event: %Event{event_type: :tool_run}} = assigns) do
  ~H"""
  <.live_component module={EventToolRunLive} id={"event-#{@event.id}"}
                   event={@event} harness={@harness} />
  """
end

# 8. capability (lib/gbrain/harness_control/tools.ex):
defmodule GBrain.HarnessControl.Tools do
  alias GBrain.HarnessControl.{Audit, Authorization}
  alias GBrain.Timeline

  def emit_started(harness, attrs, opts) do
    actor = Keyword.fetch!(opts, :actor)

    with :ok <- Authorization.authorize(actor, :tool_run_emit, harness),
         {:ok, event} <- Timeline.create_tool_run(harness, attrs) do
      Audit.record(harness, actor, :tool_run_emit, %{tool: attrs.tool})
      GBrain.Harnesses.Events.broadcast_timeline_event(harness, event)
      {:ok, event}
    end
  end

  # emit_progress, emit_completed similar
end

# 9. channel handlers (lib/gbrain_web/channels/harness_control_channel.ex):
def handle_in("tools.run.started", payload, socket) do
  socket.assigns.harness
  |> HarnessControl.Tools.emit_started(payload, actor: :plugin)
  |> reply(socket)
end

# 10. boundary export (lib/gbrain.ex):
Timeline.ToolRun,
HarnessControl.Tools,

# 11. tests at each surface.
```

Eleven steps. Each one is small. Adding a request-await event type (e.g., file pick) follows the same recipe; the capability module delegates to `RequestAwait` for the engine.

## Invariants enforced by CI

A small test module pins the recipe. Failing one of these blocks the PR.

- Every `Event.event_type` has a `Timeline.body_module/1` clause. (Forgot step 4.)
- Every `Event.event_type` has a `TimelineComponents.timeline_event/1` clause that renders a synthetic event without crashing. (Forgot step 6 or 7.)
- Every body schema is exported from the GBrain boundary. (Forgot step 10.)

Tests live in `test/gbrain/timeline/invariants_test.exs`. Adding new invariants is welcomed — the recipe should enforce itself.

## Wire shape

Both transports use JSON-RPC-flavored framing so method names line up across them.

```
PHOENIX CHANNEL
─────────────
join("harness_control:<harness_id>", %{"token" => "..."})

→ {"method": "approvals.request", "params": {"prompt": "...", "expires_in": 1800}}
← {"result": {"action_id": "appr_...", "state": "approved"}}

mothership-initiated push:
← {"method": "brain.renamed", "params": {"name": "Sage"}}    # one-way notification


MCP SERVER (future)
─────────────
tools/call { "name": "approvals.request", "arguments": {...} }
→ {"content": [{"type": "text", "text": "<result json>"}]}

notifications/brain/renamed {"name": "Sage"}
```

Method names match across transports. Both have one-shot request/response and one-way notification. Capability modules don't know which transport is talking to them; they just return data and let the transport translate.

## Anti-patterns

Things that look tempting but break the architecture. CI doesn't always catch them — call them out in code review.

- **Transport logic in capability modules.** No `Phoenix.PubSub`, no socket pushes, no JSON encoding inside `HarnessControl.*`. Capabilities decide; transports translate.
- **Business logic in transports.** No `Repo.insert`, no policy checks, no state machines in `HarnessControlChannel` or MCP handlers. Dispatch + reply.
- **Macros for capability boilerplate.** Plain function calls. Each capability is self-describing and grep-able. The repetition is the point — newcomers don't need to learn what `use Capability` injects.
- **Skipping the actor check.** Every capability method's first non-pattern-match line is `Authorization.authorize/3`. Default-deny.
- **Secret values in event bodies.** Never. Reference-only. The five-layer defense in [`docs/secrets.md`](secrets.md) applies to every value that touches a tenant; secret-share capability stores the *reference* in the timeline, the *value* flows directly via the channel push and into the existing Secrets context.
- **Actor checks in transports.** Always in `Authorization`. Transports pass `actor:` through.
- **Skipping audit on state changes.** Every state-changing operation records via `Audit.record/4`.

## Catalog

Capabilities in flight or anticipated. Reference for "where does this thing go?" Add a row when you add a capability; remove a row when you remove one.

| capability       | methods                                                          | pattern(s)              |
|------------------|------------------------------------------------------------------|-------------------------|
| `Approvals`      | request, await, resolve                                          | request-await           |
| `Secrets`        | deliver, list_refs, revoke                                       | request-await + mutation|
| `Brain`          | get, rename, settings, archive                                   | query + mutation        |
| `Chat`           | send_as_agent, list_recent, edit, delete, react, set_thread_name | emission + mutation + query |
| `Lifecycle`      | emit_event                                                        | emission                |
| `Tools`          | emit_started, emit_progress, emit_completed, emit_console_chunk  | emission                |
| `Files`          | share, request_pick                                              | emission + request-await|
| `Billing`        | emit_credit_alert, get_credit_status                             | emission + query        |
| `Schedule`       | emit_cron_fired, request_change                                  | emission + request-await|
| `SubAgents`      | emit_spawned, emit_status, emit_completed                        | emission                |
| `Integrations`   | emit_sync_completed, request_oauth_grant                         | emission + request-await|
| `Presence`       | list_users_in_chat, list_plugins_connected, track_viewing, track_typing | live state       |

## Related docs

- [`docs/decisions/0001-brain-timeline-model.md`](decisions/0001-brain-timeline-model.md) — the underlying data model. Read first.
- [`docs/secrets.md`](secrets.md) — five-layer secret defense; `Secrets` capability extends it.
- [`docs/architecture.md`](architecture.md) — broader system map.
- [`docs/testing.md`](testing.md) — testing rules; capability tests follow them.
