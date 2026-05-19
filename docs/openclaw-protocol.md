# OpenClaw protocol coupling

GBrain talks to brains over OpenClaw's gateway WebSocket protocol.
This doc captures **which version we speak**, **every method we
call**, and **how to upgrade** when OpenClaw moves the protocol.

## What we speak

- **Protocol versions accepted: v3 + v4.** We advertise
  `minProtocol: 3, maxProtocol: 4` so the same mothership talks to
  both openclaw 2026.4.x (v3) and 2026.5.x (v4) gateways during
  runtime image roll-forward. Pinned in
  `packages/openclaw_gateway/lib/openclaw_gateway.ex` as
  `@min_protocol_version` / `@max_protocol_version`. The wire shape
  is identical at v3 and v4 (response framing `{type:"res", ok,
  payload}` and the v2 pipe-delimited device-signature payload).
- **Role: `operator`**.
- **Scopes: `["operator.read", "operator.write"]`** — we pair with
  both at provision time so any future read OR write method works
  without a re-pairing round-trip (`GBrain.OpenClaw.Pairing`'s
  `@paired_scopes`).
- **Transport: plain `ws://` over a private network** — Docker host
  loopback in dev, internal mesh in prod. Public exposure must
  terminate TLS at the edge.
- **Auth: per-tenant token + Ed25519 device identity.** The token is
  encrypted-at-rest in `openclaw_credentials.auth_token`. The device
  identity is persisted at `tmp/openclaw-gateway-device-identity.json`
  (gitignored, 0600).

## Why a separate package

`packages/openclaw_gateway/` (`OpenclawGateway` module) owns the wire
format. **Nothing else in gbrain builds JSONRPC frames or speaks the
v3 handshake.** When OpenClaw bumps the protocol, that package is
the single place that needs to change.

It's published-shape ready (Hex-installable mix project) so other
Elixir projects integrating with OpenClaw can pull it in instead of
re-implementing the handshake.

## Methods we call

Every JSONRPC method we send is wrapped in a named context function.
Adding a method = adding a wrapper here. Changing a method's params
or response shape = updating exactly one wrapper. Don't open-code
`OpenclawGateway.call(_, _, "some_method", _)` outside this list.

| Method | Where wrapped | What it does |
|---|---|---|
| `health` | `GBrain.OpenClaw.Pairing.default_ws_call/2` | Round-trip ping used by the pairing loop to confirm the brain accepts our paired connection. |
| `skills.status` | `GBrain.Harnesses.list_skills/1` | Read the harness's installed/eligible skills inventory; powers `/workspace/harnesses/:id/skills`. |
| `agent` | `GBrain.Harnesses.send_agent_message/3` | Send one chat-style turn into the agent and return its reply. **Two-step method** — uses `expect_final: true`. Powers `/workspace/harnesses/:id/chat`. |
| `sessions.messages.subscribe` | `GBrain.OpenClaw.SessionSubscriber.open_subscription/1` | Long-lived WS subscription to the harness's session events (tool calls, intermediate thoughts) so they stream into the chat thread as `:agent_event` rows. **Subscribe-style** — uses `OpenclawGateway.subscribe/6`, which keeps the WS open and forwards each `{type:"event"}` frame to the listener pid. |
| `device.pair.approve` | `GBrain.OpenClaw.Pairing.default_approve/3` | In-container CLI call (not over WS) that approves a pairing request. The bootstrap step the WS handshake itself can't do until the device is approved. |

## Upgrade procedure

When OpenClaw publishes a new gateway protocol version:

1. **Read the changelog.** What changed? Frame shape? Method names?
   Param schemas? Response shapes? Pairing model?
2. **Bump the runtime image.** `docker/gbrain-runtime/Dockerfile`
   pins the OpenClaw version we run inside brains. Update it,
   `mix gbrain.runtime.build`. From now on, any provisioned brain
   speaks the new version.
3. **Update `OpenclawGateway`.** In
   `packages/openclaw_gateway/lib/openclaw_gateway.ex`:
   - Bump `@protocol_version` if v3 → v4.
   - Adjust the connect frame (`build_connect_frame/9`) and signature
     payload (`build_v2_payload/6`) for any handshake-shape changes.
   - Adjust response decoding (`await_response/3` /
     `await_final_response/4`) for any res-frame changes.
4. **Update method wrappers.** For any method whose params or
   response shape changed, edit its wrapper in the table above.
5. **Run probes against a real upgraded brain.**
   - `mix gbrain.openclaw.probe` — `health` round-trip.
   - `HARNESS=N mix gbrain.harness.info` — multi-method snapshot.
   - `HARNESS=N mix gbrain.harness.ask "ping"` — direct CLI exec
     (validates the in-container CLI still works).
   - In iex: `GBrain.OpenClaw.chat(GBrain.Harnesses.get(N), "ping")`
     — exercises the `agent` two-step path.
6. **Run tests.** `mix test` (gbrain) and
   `cd packages/openclaw_gateway && mix test`. CI runs both.

If the gateway rejects the handshake with a version mismatch,
`OpenclawGateway` will surface a clear `{:error, {:rpc_error, …}}`
— **no silent corruption**. Pinning `minProtocol` and `maxProtocol`
to the same value at handshake time is what makes that loud.

## Don't reach into OpenClaw subsystems by name

The package is called `openclaw_gateway`, not `openclaw`, on
purpose: we're a client of *one specific OpenClaw subsystem* (the
gateway). If we ever talk to a different OpenClaw subsystem (the
plugin SDK, sidecars, the CLI's local-mode embedded agent), it gets
its own client + its own package, not bolted onto this one.

## See also

- [`docs/packages.md`](packages.md) — the convention
  `packages/openclaw_gateway/` follows.
- [`docs/harness-debug.md`](harness-debug.md) — how to use the HARNESS=N
  mix tasks during an upgrade.
- [`packages/openclaw_gateway/README.md`](../packages/openclaw_gateway/README.md)
  — public-facing package docs.
