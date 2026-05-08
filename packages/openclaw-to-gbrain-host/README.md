# `@gbrain/openclaw-to-gbrain-host`

OpenClaw plugin that connects a brain runtime to the **GBrain Host** —
the central control-plane app that owns every brain in a fleet
(<https://github.com/overtonxyz/gbrain>).

## Why this plugin exists

GBrain Host is a Phoenix LiveView app. It manages provisioning,
billing, the chat UI, and a real-time view of every brain in an org.
The brains themselves run OpenClaw inside a Docker container (or a
microVM in production).

To show a brain as "alive" in the Host's UI, the Host needs to know
each brain's runtime is running and the agent's event loop is
processing. There are two ways to know that:

1. **Poll** every brain on a timer. Wastes work most of the time, has
   detection latency floors, requires the Host to reach into each
   brain's network.
2. **Hold a connection open from each brain to the Host.** While the
   connection is up, the brain is alive — the connection's existence
   is the signal. When the connection drops, the brain is gone within
   seconds. (Phoenix.Channel + Phoenix.Presence handles this natively
   and cluster-correctly.)

This plugin is option 2. It runs **inside the OpenClaw gateway
process**, opens a WebSocket to the Host, and holds it.

> Crucial: because it runs *inside* the gateway, "plugin alive"
> implies "gateway alive" implies "agent's event loop processing." If
> OpenClaw crashes, the connection drops in the same kernel tick.
> There's no separate sidecar process that could lie to the Host.

## What gets sent

Every 30 seconds the plugin pushes a small `update_meta` message:

```json
{
  "seq": 142,
  "client_sent_at_ms": 1714248712345,
  "last_agent_tick_at": "2026-04-27T22:51:14Z",
  "gateway_ok": true
}
```

The Host stamps `server_received_at_ms` on receipt and records
`latency_ms = server_received - client_sent`. (Approximate RTT plus
clock skew — useful as a per-brain *trend*, not as an absolute.)

`gateway_ok` is the result of running `openclaw gateway health`
locally. `false` here while the connection is still up means the
agent is hung but the transport is fine — the Host renders that as
`:degraded` distinct from `:unreachable`.

## What does NOT happen here

- **No polling.** The plugin doesn't probe anything outside its own
  process. The Host doesn't probe the brain.
- **No tools.** The plugin doesn't expose anything the agent can
  invoke. Future work may add an MCP-style tool channel over the
  same wire, but as of this version the connection is one-way push
  for liveness only.
- **No secrets exposed.** The auth token is read from env, never
  logged. The metadata broadcast cluster-wide on the Host side is
  operational only — versions, timestamps, the `gateway_ok` flag.

## Required environment

The Host sets all of these when it provisions a brain. In a
self-hosted setup, your runtime image's entrypoint must pass them
through.

| Var | Purpose |
| --- | --- |
| `HARNESS_ID` | Positive integer. Identifies this brain to the Host. |
| `GATEWAY_AUTH_TOKEN` | Per-brain shared secret. Same value OpenClaw already uses to authorize inbound operator-role WS calls from the Host — different direction, same secret. |
| `GBRAIN_HOST_URL` | Base WS URL of the Host. e.g. `ws://host.docker.internal:4300` in dev, `wss://gbrain.fly.dev` in production. No trailing slash, no path. |

Missing any of these = the plugin logs a warning and gives up.
OpenClaw itself keeps running; the Host's UI just shows this brain
as offline until the env is fixed and the gateway is restarted.

## Wire format

Phoenix.Channel over WebSocket. Endpoint: `<GBRAIN_HOST_URL>/socket/brain-agent`.

Connect params: `{ token, harness_id }` — validated by the Host's
`BrainAgentSocket.connect/3` against `openclaw_credentials`.

Topic: `harnesses:<id>:agent` — composed via `topic(harnessId)` in
[`src/topic.ts`](src/topic.ts). The Host has a matching helper at
`GBrain.Brains.AgentPresence.topic/1`. **Both sides MUST stay in
sync** — round-trip tests on each side pin the format from their
perspective; if they ever disagree the wire is broken.

## Topic, two implementations: why a function on each side

The topic format `harnesses:<id>:agent` is a contract. We deliberately
*do not* let either side spell it as a string at the call site.
Each side has a `topic(harnessId)` function, with tests that pin the
output. A topic-format change forces both sides' tests to update
together, which forces the wire change to be deliberate.

## Running the tests

```bash
cd packages/openclaw-to-gbrain-host
bun install
bun test
```

CI runs the same suite as a hard-gate job — see
[`docs/plans/brain-health.md → Tests for the package`](../../docs/plans/brain-health.md)
for what's covered. A red package suite blocks the merge regardless
of which file changed.

## I'm reading source in a deployed brain — what is this and can I delete it?

You're looking at this plugin probably because something in
`docker exec gbrain-bN /bin/bash` led you here, or `openclaw plugins
list` showed it, or supervisord shows the plugin loaded.

**Don't delete it.** It is the brain's only way of telling the
GBrain Host "I'm alive." If you remove or disable it, the Host's UI
will show this brain as offline even though OpenClaw itself is
running fine. End users will see "Unreachable" pills in their
dashboard.

If you actually want to disconnect this brain from the Host (e.g.
you're moving from managed hosting to fully self-hosted with a
different control plane), unset the `GBRAIN_HOST_URL` env var on the
container. The plugin sees the missing var and skips startup
cleanly, no error.

## Future work

This connection is currently presence + heartbeat only. The plan in
[`docs/plans/brain-health.md`](../../docs/plans/brain-health.md)
outlines what gets layered on top later:

- **Event channel.** Brain-emitted events (`cron.fired`,
  `skill.installed`, `finding`) flow over the same connection into
  the Host's "what your brain has been doing" UI. Schema-locked
  registry, rate-limited per event type.
- **Fault tree on disconnect.** When this connection drops, the
  Host falls back to layered probes (operator-role WS health → adapter
  status → host probe) to diagnose what specifically broke.
- **Recovery hooks.** The fault tree's demotion edges drive
  recovery jobs (exec-restart agent, recreate container, replace
  host) — automatic where it's safe.

None of those are wired in this version. Adding them is purely
additive — the wire and the auth and the topic format don't need to
change.
