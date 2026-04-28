# openclaw_gateway

Elixir client for [OpenClaw](https://openclaw.ai)'s gateway WebSocket
protocol. Speaks the same JSONRPC dialect the OpenClaw CLI does — opens
a WS connection, completes the v3 handshake (challenge → connect with
signed device identity → hello-ok), dispatches one RPC method, and
tears the connection down.

**Use this any time you want to drive an OpenClaw gateway from Elixir
without going through the `openclaw` shell command.**

## Why a library

The OpenClaw CLI is a thin wrapper over this same WebSocket API. From a
long-running BEAM process, calling this module directly is cleaner than
shelling out:

- No process forking per call.
- Structured errors — `{:error, {:rpc_error, %{...}}}`,
  `{:error, :final_response_timeout}`, `{:error, {:gateway_closed, …}}`
  — instead of "look for it on stdout".
- No CLI-level hangs (the `openclaw agent` subcommand has been
  observed to write its reply to stdout but not exit cleanly,
  hanging callers waiting on the process to finish).

## Install

```elixir
def deps do
  [{:openclaw_gateway, "~> 0.1"}]
end
```

## Usage

```elixir
{:ok, %{"version" => v}} =
  OpenclawGateway.call("ws://brain.local:18789", token, "health", %{})

{:ok, payload} =
  OpenclawGateway.call(url, token, "agent", %{
    "message" => "hi",
    "idempotencyKey" => "...",
    "agentId" => "main",
    "sessionId" => "...",
    "thinking" => "minimal"
  }, scopes: ["operator.read", "operator.write"], expect_final: true)
```

Single-shot per call. A long-lived per-target GenServer that holds the
socket open is straightforward on top of this.

## Auth

Two layers, both required:

- **`auth.token`** — per-tenant shared secret. The gateway operator
  provisions it locally; clients present it in the connect frame.
- **device identity** — Ed25519 keypair owned by *this* client. Used
  to sign the gateway's `connect.challenge` nonce so the gateway can
  recognize the connection comes from a known device, not just anyone
  with the token.

Identities persist to disk so the same client stays paired across
restarts. Default path: `tmp/openclaw-gateway-device-identity.json`,
overridable via `OPENCLAW_GATEWAY_DEVICE_IDENTITY_PATH`.

## Two-step methods (`expect_final`)

A few gateway methods (notably `agent`) reply twice on the same request
id: an immediate `{status: "accepted"}` ack, then a final
`{status: "ok" | "error", result: …}` after the work completes. Pass
`expect_final: true` to wait for the second `res`; the first one is
silently consumed. Tune the wait window with `final_timeout_ms` (default
180s, enough for normal agent runs).

## Protocol pinning

This client speaks **OpenClaw v3** (`@protocol_version 3` in the
source). Handshake declares `minProtocol: 3, maxProtocol: 3`, so a
gateway running a different major version rejects with a clear
mismatch — no silent corruption.

When OpenClaw bumps the wire protocol, the upgrade path is a single
constant in `lib/openclaw_gateway.ex` plus whatever shape changes the
new version requires.
