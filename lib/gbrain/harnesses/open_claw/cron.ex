defmodule GBrain.Harnesses.OpenClaw.Cron do
  @moduledoc """
  HTTP+JWT client for a brain's cron schedule. Same pattern as
  `GBrain.Harnesses.OpenClaw.GBrainCall`: hit a route on the brain's
  openclaw gateway, signed with a per-request HS256 JWT minted via
  `GBrain.Harnesses.OpenClaw.JWT`. Replaces the `cron.list` WS-RPC.

  Why HTTP and not the existing WS dance: the WS path requires a
  fresh handshake per call (Ed25519 device identity + scope auth),
  so a single page-load was paying ~200-400ms over flycast even
  for a paired brain. HTTP+JWT with hackney's connection pool
  lands at ~10-15ms warm. See the openclaw-workspace-surfaces
  plan in docs/plans for the broader migration.
  """

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.JWT

  @path "/gbrain/cron"

  # The openclaw-to-gbrain-host plugin listens on 18790 inside the
  # container. Same port that serves POST /gbrain/call/<tool> for the
  # brain-browser surfaces (see GBrainCall).
  @plugin_port 18_790

  defp http_client do
    # Runtime-resolved so tests substitute a stub. Shared with
    # GBrainCall — same pool/transport layer.
    Application.get_env(
      :gbrain,
      :openclaw_notes_http_client,
      GBrain.Harnesses.OpenClaw.Notes.ReqClient
    )
  end

  @doc """
  List the brain's scheduled cron jobs. Returns the raw envelope
  the schedule UI already pattern-matches on (`%{"jobs" => [...]}`).
  """
  @spec list(Harness.t()) :: {:ok, map()} | {:error, term()}
  def list(%Harness{} = harness) do
    with {:ok, _machine} <- Machines.endpoint(harness),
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

  # /cron rides the openclaw-to-gbrain-host plugin's plain-HTTP listener.
  # On Fly we cross 6PN (private network, unencrypted by design); on
  # Docker we cross loopback. See `GBrainCall.base_url/1` for the same
  # scheme rationale on the brain-call route.
  defp url_for(%Harness{} = harness) do
    with {:ok, %Machine{} = machine} <- Machines.endpoint(harness),
         {:ok, %{host: host, port: port}} <- Machines.endpoint(machine, @plugin_port) do
      {:ok, "http://#{host}:#{port}#{@path}"}
    end
  end
end
