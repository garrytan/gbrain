# Brain interactions as a timeline of typed events

Date: 2026-05-21

## Context

The current chat lives in `openclaw_messages` — one row per message, `role` (`:user | :assistant | :system`) + markdown `content`. The table was named under the assumption that the openclaw gateway would own the authoritative transcript on disk inside the harness, and the mothership DB would be a fast-render cache layered on top.

That model is wrong on two axes. (1) A claw session is a *turn loop* keyed by who's talking from where — it can't represent anything that isn't a turn: lifecycle events, approval prompts, presence pings, tool progress, scheduled-task fires, multi-user collaboration, sub-agent status, file shares. Telegram succeeds *because* Telegram (not the bot) is the source of truth; mapped onto us, the mothership DB must be the source of truth and openclaw must be a per-turn processor. (2) The product is closer to Linear's activity feed than Signal's message thread — AI and humans are doing collaborative work, and most things that happen aren't "someone said X." Existing `:system` text rows already model lifecycle / billing events informally, with the schema living in literal copy strings rather than columns.

## Decision

Brain interactions are a **timeline of typed events**, not a chat of messages.

1. **DB is canonical**; harness is a per-turn processor + working-materials store. Transcript ownership moves wholly to the mothership; openclaw is fed turn context per request.
2. **Events use delegated types** (Rails 6.1's term — "inverse of polymorphic"). A shell row in `events` holds position-on-timeline metadata: brain, actor (user_id | `:agent` | `:system`), event_type, occurred_at, thread_id, parent_event_id, edited_at, deleted_at. The typed payload lives in a per-type body table (`event_text_messages`, `event_approvals`, `event_credit_alerts`, `event_agent_lifecycles`, …). Each body has its own FKs, indexes, and state machine.
3. **Each event type has a LiveView renderer.** Static bodies use function components; stateful or live bodies use LiveComponents. Adding a new event type is a migration + body schema + renderer — nothing else changes.
4. **`GBrain.Agent` facade abstracts the agent runtime**, peer to `GBrain.Machines`. Application code calls `Agent.start_turn/2`, `Agent.cancel_turn/2`, `Agent.resolve_action/3`, `Agent.health/1`. The adapter underneath is `Agents.OpenClaw` today; future adapters (`Agents.Hermes`, `Agents.Custom`) plug in without touching anything above the facade. Boundary-enforced at compile time once landed.
5. **Mothership exposes an MCP server per brain** as the agent's read/write/notification view back into mothership state (brain name, chat events). Deferred past v1 unless a feature forces it sooner; the architectural placement is fixed now so we don't accidentally invent a parallel control channel later.

## Alternatives considered

- **JSONB `components` column on `messages`.** Add a `components :: jsonb[]` field; render based on shape. Rejected: every component's lifecycle (FKs to users, indexed expiry, state transitions, audit trail) is real relational data. Pushing schema into application code is the standard JSONB tax.
- **Polymorphic sub-table keyed by `kind`.** Single `message_components` table with a `kind` enum + JSONB or many nullable columns. Rejected for the same reason — JSONB with extra steps.
- **A `gbrain-web` channel plugin inside openclaw**, alongside Telegram / Slack / Discord, exposing a WebSocket the mothership connects to. Rejected because it puts authoritative chat state inside the runtime container, which forecloses multi-user / system-event / lifecycle / sub-agent use cases (claw sessions are turn loops, not chats). Telegram works *because* Telegram's servers hold the chat; the bot is just a turn-loop processor. We are the servers, not the bot.
- **Keep openclaw authoritative, layer richer UI on top.** Express timeline-shaped events via openclaw's session/transcript API. Rejected because openclaw cannot model events outside the turn loop, and every future event type would require an upstream openclaw change.

## Consequences

**Gain:**

- Schema enforces what `:system`-text-row hacks already imply. Existing awkward rows (credit alerts, lifecycle notes) get a real home with state machines and audit trails.
- New "things that happen to a brain" — sub-agent runs, tool consoles, file shares, schedule fires, integration syncs, approvals, secret asks — are one migration + body schema + renderer each. The architecture is stable under that growth.
- Swap-the-runtime is real. `Agents.OpenClaw` can be replaced or sit alongside `Agents.Hermes` / `Agents.Custom` without contexts or web caring.
- Multi-user collaboration is native — the actor lives on the event shell; attribution and audit fall out.
- Turn-context assembly is a clean SQL clause (`event_type = :text_message AND actor_kind IN (:user, :agent)`) rather than role-string parsing.

**Give up:**

- The existing `openclaw_messages` / `openclaw_chats` schema. Backfill into the new tables, atomic cutover in one deploy, drop the old tables in a follow-up irreversible migration.
- A little short-term velocity. New event types now need a migration + body schema + renderer; a JSONB blob would have been "edit application code." We trade roughly equivalent code volume for stronger guarantees.
- The pure "chat" mental model. UI copy can still say "chat" (it's familiar), but the underlying model is more general; teaching contributors the gap is a real cost.

**Constraints on future work:**

- No event holds plaintext secrets in its body. Secret-share events store a reference to a secrets-store row; values flow through the existing Secrets context, never through `events.*` tables. See `docs/secrets.md`.
- Application code touches the agent runtime through `GBrain.Agent` only. Direct calls into `Agents.OpenClaw` (or any future adapter) from contexts or web are a boundary violation, enforced by `:boundary` once the facade lands.
- Event types are additive. Removing one requires either renderer-side soft-deletion or a dated cleanup migration — historical timelines must keep rendering.
- The agent never reads event types outside the turn-context whitelist (currently `:text_message` with `actor_kind ∈ {:user, :agent}`). Approvals, lifecycle, credit alerts, and friends are display-only and never enter the prompt.
