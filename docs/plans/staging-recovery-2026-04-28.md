# Staging brain recovery — what was wrong with brains 1-4 and how state management changed

**Status:** notes from the staging push 2026-04-28/29. Brains 1-4 were
not responding when we walked into this; this doc captures (a) why
each was down, (b) the recovery procedure, and (c) the changes to
the state model so future failures of the same kind self-heal or
surface clearly.

## What was wrong, brain by brain

All four were stuck in distinct shapes that all *rendered* as
"Unreachable" in the UI. The diagnostic mix tasks shipped earlier
this session (`mix gbrain.harness.compute`, `mix gbrain.harness.netcheck`,
`mix gbrain.harness.info` — see [harness-diagnostics.md](harness-diagnostics.md))
gave us per-layer visibility for the first time.

| Brain | Fly machine | Stored `endpoint_url` | Real failure | Recovery |
|-------|-------------|------------------------|--------------|----------|
| 1     | started     | `:8787` (stale port)   | Old runtime image (`4e15d3ad…`); plugin can't connect to mothership; gateway closes inbound WS upgrade | `recover_runtime/1` — destroyed + recreated on current `:latest`; volume preserved |
| 2     | started     | `:8787` (stale port)   | Same as 1 *plus* Flycast IP missing — DNS returned `:nxdomain` | `recover_runtime/1`; `do_recreate` now calls `ensure_app/1` first which re-allocates Flycast IP |
| 3     | started     | `:8787` (stale port)   | Same as 1 | `recover_runtime/1` |
| 4     | started     | `:8787` (stale port)   | Same as 1 | `recover_runtime/1` |
| 5     | started     | `:18789` (correct)     | Healthy — created after the port fix | (none — already healthy) |

Two distinct rot patterns surfaced:

  * **Port drift in `endpoint_url`.** A mothership-side fix
    (`@gateway_port` 8787 → 18789) didn't propagate to existing brain
    rows; the column kept the value stamped at provision time.
    Affects mothership → brain RPC. Surfaced as `:ws_upgrade_error`
    or HTTP `:closed`.
  * **Stale runtime image inside the container.** The runtime image
    has been rebuilt many times since these brains were provisioned
    (port fix, IPv6 DNS fix, sessions.subscribe field rename, gateway
    auth token, /data ownership). Brains carry their original image
    by digest forever — `:latest` resolves only at provision time.
    Surfaced as opaque `socket error: {}` from the in-container
    plugin (it ran a pre-formatter version), and as a closed inbound
    WS upgrade.

There's a third pattern that's *adjacent* but didn't break brains
1-4: **stale device pairing after a mothership redeploy** — the
mothership writes a fresh device keypair on every release, and the
brain's previously-approved pairing is stale. SessionSubscriber
would spin in `NOT_PAIRED` backoff forever. Already fixed earlier
in this session in `SessionSubscriber.open_subscription` (calls
`ensure_paired/1` before each subscribe attempt; idempotent).

## Recovery procedure (what we actually ran)

For each broken brain, on the staging mothership:

```elixir
b = GBrain.Harnesses.with_runtime(GBrain.Harnesses.get(brain_id))
GBrain.Harnesses.recover_runtime(b)
```

`recover_runtime/1` is a thin wrapper that:

  1. Logs a `:recovery_worker` event row on the timeline with
     `reason: "runtime recovery initiated"` so an operator can later
     tell "this transition was a deliberate recovery."
  2. Calls `recreate_machine/1`, which:
     a. Atomically transitions `Machine.status` to `:upgrading`
        (CAS — second concurrent caller bails with
        `:concurrent_upgrade`).
     b. Destroys the existing container (volume preserved).
     c. Calls `adapter.ensure_app/1` — idempotent. On Fly this
        re-checks Flycast IP allocation + custom 6PN, which is what
        fixed brain 2's missing IP. No-op on Docker.
     d. `adapter.create_machine/2` with the plan's current image
        ref (`gbrain-runtime-openclaw:latest`), which Fly resolves
        fresh — guaranteed to pick up the latest published digest.
     e. Re-stamps `external_id` + `endpoint_url` in `persist_running_machine`.
     f. `ensure_paired/1` to redo pairing handshake.

The gateway readiness timeout (~30s) trips for fresh containers in
the current runtime image because each `openclaw config set` in the
entrypoint takes ~70s — see [Open issues](#open-issues) below.
The recovery still works: machine is created, status is `:running`,
endpoint is stamped. Pairing completes once the entrypoint finishes.

## State-management changes that codify all this

The MVP shipped this session:

### `Harnesses.Lifecycle` — single owner per Machine.status transition

Every `Machine.status` write now goes through one of:
`mark_provisioning`, `mark_running`, `mark_degraded`, `mark_upgrading`,
`mark_stopped`, `mark_destroyed`. Each function:

  * Validates the transition graph via the existing
    `Machine.transition_changeset` (no separate state machine
    encoding — the changeset is the source of truth).
  * Inserts a `machine_transitions` row carrying *who* fired the
    transition (`source` enum: `:provision_worker | :brains |
    :agent_channel | :compute_reaper | :operator | :recovery_worker
    | :repair_worker`) and *why* (free-form `reason` string).
  * Broadcasts the new status on the harness's pubsub topic.

No transition log entry without a real state change.

### `machine_transitions` — append-only history table

One row per transition (or important event). On `delete_all` cascade
from `machines`. Indexed on `(machine_id, occurred_at)`. Surfaced via:

  * `Lifecycle.timeline(brain, limit: 50)` — newest-first.
  * `mix gbrain.harness.info HARNESS=<id>` — `Timeline` section shows the
    last 8 transitions inline alongside `Compute` and `Derived
    status` sections.

The reasoning win: a brain's history is now a single SQL query, not
a grep across scattered `Logger.info` lines. An LLM reading the
timeline can spot "this harness went provisioning → running at 03:42,
then `[recovery_worker]` running → upgrading at 06:12" without
needing the full session log.

### Two recovery primitives, ordered cheap-first

Layered so the operator picks the lightest tool:

  * `Harnesses.repair_endpoint(brain)` — re-stamp `endpoint_url` from
    the adapter's *current* config, no machine destruction. Used
    when only mothership-side rot has invalidated the URL (port
    change, hostname format change). Logs a `:repair_worker` event
    on the timeline. Cost: one DB write + one ensure_paired.
  * `Harnesses.recover_runtime(brain)` — full `recreate_machine/1` with
    a `:recovery_worker` event tag prepended to the timeline.
    Replaces the container; volume preserved; idempotent
    `ensure_app` re-allocates Flycast IP if needed. Use when the
    container itself is wedged.

Each writes its own row on the timeline so a future reader can see
"endpoint repaired (URL only)" vs "container recovered (full
restart)" — different recovery surface, different blast radius.

### `MachineAdapter` callbacks added

  * `endpoint_for(name, opts)` — pure restamp source. Implementation
    on Fly: `<app>.flycast:18789`. On Docker: `127.0.0.1:<host_port>`.
    Used by `repair_endpoint/1`.
  * `inspect_machine(machine_id, opts)` — adapter-neutral snapshot
    used by `compute_health/1`. (Shipped earlier this session.)

Both are read-only — no mutation paths added to the adapter
behaviour.

### `do_recreate` self-heals via `ensure_app`

Previously `recreate_machine/1` skipped `ensure_app/1` because it
assumed the app's invariants (Flycast IP, custom 6PN) were already
correct. Brain 2 had drifted (Flycast IP was missing). `do_recreate`
now calls `ensure_app/1` before `create_machine/2` — idempotent on
Fly, no-op on Docker.

## Open issues (followups)

### Entrypoint is slow — `openclaw config set` is ~70s per call

**The blocker that prevented brains 1-4 from finishing recovery in
this session.** The entrypoint runs ~7 `openclaw config set`
invocations (model, gateway.mode, gateway.bind, gateway.auth.mode,
gateway.auth.token, gateway.remote.token, discovery.mdns.mode,
plugins.allow, plugins.load.paths, skills.allowBundled) plus
`openclaw mcp set`. In the current runtime image (digest
`3b148dd4…`) each call takes ~70 seconds — total entrypoint time
~10 minutes before supervisord even starts. Brain 5's older image
(digest `bab24fad…`) was much faster, so this looks like a
regression in openclaw's CLI cold-start somewhere between those
two builds.

After triggering `recover_runtime` on brains 1-4, the machines were
recreated correctly (new external_id, new image, new endpoint URL,
all stamped on the timeline) but their gateways never became
responsive within the session because the entrypoints were still
mid-config-chain. Pairing fails with `:gateway_readiness_timeout`
and the gateway can't accept inbound HTTP/WS yet.

**Brains 1-4 will come up on their own** as their entrypoints
finish (~10-15 min after this session ended). Then the existing
`SessionSubscriber.ensure_paired/1` loop self-heals the rest.

Fix shape: write `openclaw.json` directly from a template in one
shot (single jq call), bypassing the per-call node cold-start
entirely. The current `openclaw config set` chain becomes one
file write. Worth its own slice — separate from state management.

### Endpoint port stamped at provision time creates rot

The current model: `Harnesses.provision/1` reads the adapter's port at
provision time and stamps `endpoint_url`. If we change the port, all
existing brains carry the stale URL forever until manually repaired.
`repair_endpoint/1` is the manual fix; a sweep that runs it
automatically when the adapter's `endpoint_for/2` disagrees with the
stored `endpoint_url` would be the durable solution.

Fix shape: `Harnesses.audit_endpoint_drift` (paralleling
`audit_tenant_drift`) — list brains whose stored URL doesn't match
`adapter.endpoint_for/2`, repair them. Run as an Oban cron at low
cadence.

### Runtime image upgrade has no first-class transition

A "runtime image upgrade" today is `recreate_machine/1` plus a
manual reasoning-step about why the image changed. The timeline
shows `:upgrading → :running` but doesn't carry the digest delta.
Could put `metadata: %{"from_digest" => "...", "to_digest" => "..."}`
on the transition row when we know both — useful for debugging
"this harness was last on digest X" questions.

### `Harnesses.audit_tenant_drift` still calls `Fly.Safety` directly

The adapter audit (#79) didn't land yet. `Harnesses.audit_tenant_drift`
imports `GBrain.Infra.Adapters.Fly.Safety` from the context, which
violates the boundary rule "context is provider-neutral." Want to
pull that into `Adapters.Fly.audit_drift` and have the context
delegate. Tracked as task #79.
