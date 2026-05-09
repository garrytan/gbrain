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

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.OpenClaw.JWT

  @path "/gbrain/cron"

  defp http_client do
    # Same pool/transport layer as the notes client — runtime-resolved
    # so tests substitute a stub by setting the same Application env.
    Application.get_env(:gbrain, :openclaw_notes_http_client, GBrain.OpenClaw.Notes.ReqClient)
  end

  @doc """
  List the brain's scheduled cron jobs. Returns the raw envelope
  the schedule UI already pattern-matches on (`%{"jobs" => [...]}`).
  """
  @spec list(Harness.t()) :: {:ok, map()} | {:error, term()}
  def list(%Harness{} = harness) do
    with {:ok, _machine} <- Harnesses.endpoint(harness),
         {:ok, jwt} <- JWT.mint(harness, "GET", @path),
         {:ok, url} <- url_for(harness),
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

  defp url_for(%Harness{} = harness) do
    with {:ok, %{host: host, port: port}} <- Harnesses.notes_endpoint(harness) do
      scheme = scheme_for(harness)
      {:ok, "#{scheme}://#{host}:#{port}#{@path}"}
    end
  end

  # /cron and /notes share one HTTP server inside the brain — we own
  # it (the openclaw-to-gbrain-host plugin spins up the listener) so
  # we control keepAliveTimeout. Notes endpoint = the right port.
  defp scheme_for(%Harness{} = harness) do
    case Harnesses.endpoint(harness) do
      {:ok, %{endpoint_url: "wss://" <> _}} -> "https"
      _ -> "http"
    end
  end
end
