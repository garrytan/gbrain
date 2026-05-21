defmodule GBrainWeb.Channels.HarnessControlSocket do
  @moduledoc """
  Phoenix.Socket for the harness control channel.

  Authentication: the harness's plugin connects with its proxy token
  in the URL params (or in the connect payload). We hash + look up
  the harness; on match, we stash the harness on the socket assigns
  so every channel `handle_in/3` has it without re-fetching.

  Wire path: `/harness-control/websocket?token=gbi_...`. Plugin
  joins the per-harness topic `"harness_control:<harness_id>"`.

  See `docs/harness-control.md` for the architecture.
  """

  use Phoenix.Socket

  import Ecto.Query

  alias GBrain.Harnesses.Harness
  alias GBrain.Repo

  channel "harness_control:*", GBrainWeb.Channels.HarnessControlChannel

  @impl true
  def connect(%{"token" => token}, socket, _connect_info) when is_binary(token) do
    case find_harness_by_token(token) do
      %Harness{} = harness -> {:ok, assign(socket, :harness, harness)}
      nil -> :error
    end
  end

  def connect(_params, _socket, _connect_info), do: :error

  @impl true
  def id(%{assigns: %{harness: %Harness{id: id}}}), do: "harness_control_socket:#{id}"

  defp find_harness_by_token(token) do
    hash = :crypto.hash(:sha256, token)

    Repo.one(from(h in Harness, where: h.proxy_token_hash == ^hash, limit: 1))
  end
end
