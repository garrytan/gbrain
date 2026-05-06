defmodule GBrain.OpenClaw.Cron do
  @moduledoc """
  HTTP+JWT client for a brain's cron schedule. Same pattern as
  `GBrain.OpenClaw.Notes`: hit a route on the brain's openclaw
  gateway, signed with a per-request HS256 JWT minted via
  `GBrain.OpenClaw.JWT`. Replaces the `cron.list` WS-RPC.

  Why HTTP and not the existing WS dance: the WS path requires a
  fresh handshake per call (Ed25519 device identity + scope auth),
  so a single page-load was paying ~200-400ms over flycast even
  for a paired brain. HTTP+JWT with hackney's connection pool
  lands at ~10-15ms warm. See the openclaw-workspace-surfaces
  plan in docs/plans for the broader migration.
  """

  alias GBrain.Brains
  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.JWT

  @path "/cron"

  defp http_client do
    # Same pool/transport layer as the notes client — runtime-resolved
    # so tests substitute a stub by setting the same Application env.
    Application.get_env(:gbrain, :openclaw_notes_http_client, GBrain.OpenClaw.Notes.ReqClient)
  end

  @doc """
  List the brain's scheduled cron jobs. Returns the raw envelope
  the schedule UI already pattern-matches on (`%{"jobs" => [...]}`).
  """
  @spec list(Brain.t()) :: {:ok, map()} | {:error, term()}
  def list(%Brain{} = brain) do
    with {:ok, _machine} <- Brains.endpoint(brain),
         {:ok, jwt} <- JWT.mint(brain, "GET", @path),
         {:ok, url} <- url_for(brain),
         {:ok, %{status: 200, body: body}} when is_map(body) <-
           http_client().get(url, jwt: jwt) do
      {:ok, body}
    else
      {:ok, %{status: 503}} -> {:error, :service_unavailable}
      {:ok, %{status: 401}} -> {:error, :unauthorized}
      {:ok, %{status: 403}} -> {:error, :forbidden}
      {:ok, %{status: status, body: body}} -> {:error, {:http_error, status, body}}
      {:error, _} = err -> err
    end
  end

  defp url_for(%Brain{} = brain) do
    with {:ok, %{endpoint_url: ws_url}} <- Brains.endpoint(brain) do
      {:ok, http_base_for(ws_url) <> @path}
    end
  end

  # The new HTTP routes ride on the same port as the openclaw
  # gateway WebSocket — `api.registerHttpRoute` adds them to the
  # gateway's existing HTTP listener. So we derive the HTTP base
  # URL from the WS endpoint by swapping the scheme.
  defp http_base_for("wss://" <> rest), do: "https://" <> rest
  defp http_base_for("ws://" <> rest), do: "http://" <> rest
end
