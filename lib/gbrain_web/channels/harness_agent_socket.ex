defmodule GBrainWeb.HarnessAgentSocket do
  @moduledoc """
  Phoenix.Socket entry point for brain → mothership agent presence.
  Mounted at `/socket/brain-agent` (see `endpoint.ex`).

  This is the inbound side of the openclaw-to-gbrain-host plugin.
  Each brain's openclaw process opens one of these connections on
  startup and holds it open; while it's up, the brain is "present"
  per `Phoenix.Presence` (see `GBrain.Harnesses.AgentPresence`).

  ## Auth

  The brain plugin sends `token` and `harness_id` in connect params.
  We look up `openclaw_credentials.harness_id == harness_id`, compare
  tokens with `Plug.Crypto.secure_compare/2`, and assign the brain id
  on the socket on success. On mismatch we return `:error` and the
  connection drops.

  Only the brain's own auth token is accepted on this socket — the
  same per-brain shared secret used for the operator-role WS into the
  brain. We deliberately reuse the existing token rather than mint a
  separate "phone-home" token: same secret, different direction.
  """

  use Phoenix.Socket

  alias GBrain.OpenClaw.Credential
  alias GBrain.Repo

  # Phoenix's channel router only supports trailing `*` splats, so we
  # route the broader `brains:*` namespace here and let the channel's
  # `join/3` validate the `<id>:agent` shape via
  # `AgentPresence.harness_id_from_topic/1`. This socket is dedicated to
  # brain agent connections — nothing else lands here.
  channel "harnesses:*", GBrainWeb.HarnessAgentChannel

  @impl true
  def connect(%{"token" => token, "harness_id" => harness_id_param}, socket, _connect_info)
      when is_binary(token) and token != "" do
    with {:ok, harness_id} <- parse_harness_id(harness_id_param),
         %Credential{auth_token: stored} <- Repo.get_by(Credential, harness_id: harness_id),
         true <- Plug.Crypto.secure_compare(stored, token) do
      {:ok, assign(socket, :harness_id, harness_id)}
    else
      _ -> :error
    end
  end

  def connect(_params, _socket, _connect_info), do: :error

  @impl true
  def id(socket), do: "brain_agent_socket:#{socket.assigns.harness_id}"

  defp parse_harness_id(id) when is_integer(id) and id > 0, do: {:ok, id}

  defp parse_harness_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  defp parse_harness_id(_), do: :error
end
