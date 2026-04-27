defmodule GBrain.OpenClaw.WSClient do
  @moduledoc """
  Operator-role WebSocket client for the openclaw gateway protocol
  (v3, type-checked, schema-defined; see `docs/gateway/protocol.md`
  in the openclaw repo).

  **Not implemented yet** — this module is the resolution target for
  `GBrain.AgentControl.client_for(:openclaw)`. The next milestone in
  `docs/plans/brain-control-channel.md` is the actual WS client (gun
  or mint_web_socket; v3 handshake including challenge + signed
  device identity; reconnect/backoff with the protocol-documented
  constants; `req`/`res`/`event` framing).

  Until then, every public call here raises so the caller knows we
  haven't built it yet — better than silently no-oping.
  """

  @doc false
  def call(_brain, _method, _params \\ %{}) do
    raise "GBrain.OpenClaw.WSClient is not implemented yet — see docs/plans/brain-control-channel.md"
  end
end
