defmodule GBrain.Harnesses.OpenClaw.GBrainCall do
  @moduledoc """
  HTTP client for the harness's gbrain MCP-tool passthrough.

  The harness's in-container `openclaw-to-gbrain-host` plugin exposes
  `POST /gbrain/call/:tool` with a tool allowlist (see
  `packages/openclaw-to-gbrain-host/src/notes.ts`). Mothership uses
  this to read the harness's brain contents (pages, facts, etc.) for
  the brain-browser UI surfaces — Lately / People / Records / Timeline
  / Search.

  Same JWT-auth shape as `GBrain.Harnesses.OpenClaw.Notes`: a per-request HS256
  token signed with the harness's shared secret, with the `req` claim
  request-bound to "POST /gbrain/call/<tool>".

  ## Why JSON post and not GET-with-query

  Tool arguments can include the full markdown body of a page
  (`put_page`) — that doesn't fit cleanly in a query string. POST +
  JSON body is also the natural shape for MCP tool invocation
  (mirrors what stdio MCP expects). The plugin's `req`-claim binding
  uses path only (no body), so the JWT is bound to a specific tool
  but not to specific arguments.
  """

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.JWT

  # The openclaw-to-gbrain-host plugin's HTTP listener.
  @plugin_port 18_790

  defp http_client do
    Application.get_env(
      :gbrain,
      :openclaw_notes_http_client,
      GBrain.Harnesses.OpenClaw.Notes.ReqClient
    )
  end

  @doc """
  Invoke a gbrain MCP tool by name. `args` is a map of arguments
  (JSON-encoded into the body). Returns the tool's decoded JSON
  result — the shape depends on the tool.

  The tool must be on the plugin-side allowlist
  (`packages/openclaw-to-gbrain-host/src/notes.ts` → `ALLOWED_TOOLS`).
  A non-allowlisted tool surfaces as `{:error, :tool_not_allowed}`.

  Errors:
    * `{:error, :no_machine}` — harness has no machine yet.
    * `{:error, :no_endpoint_url}` — machine isn't reachable yet.
    * `{:error, :tool_not_allowed}` — plugin rejected the tool.
    * `{:error, :unauthorized}` — JWT was rejected (401).
    * `{:error, :forbidden}` — auth ok, but request-binding mismatch (403).
    * `{:error, {:http_error, status, body}}` — anything else.
    * `{:error, term()}` — transport-level failure (timeout, etc.).
  """
  @spec call(Harness.t(), String.t(), map(), keyword()) ::
          {:ok, term()} | {:error, term()}
  def call(%Harness{} = harness, tool, args \\ %{}, opts \\ [])
      when is_binary(tool) and is_map(args) do
    path = "/gbrain/call/" <> tool

    with {:ok, _machine} <- Machines.endpoint(harness),
         {:ok, jwt} <- JWT.mint(harness, "POST", path),
         {:ok, base} <- base_url(harness),
         url = base <> path,
         {:ok, %{status: 200, body: body}} <-
           http_client().post(url, jwt: jwt, json: args, timeout_ms: timeout_ms(opts)) do
      {:ok, body}
    else
      {:ok, %{status: 401}} ->
        {:error, :unauthorized}

      {:ok, %{status: 403, body: %{"error" => "tool_not_allowed"}}} ->
        {:error, :tool_not_allowed}

      {:ok, %{status: 403}} ->
        {:error, :forbidden}

      {:ok, %{status: 502, body: %{"error" => "gbrain_call_failed", "reason" => reason}}} ->
        {:error, {:gbrain_failed, reason}}

      {:ok, %{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, _} = err ->
        err
    end
  end

  # gbrain CLI cold-starts cost on first invocation (schema-probe path),
  # and the hackney pool's first connection to a tenant adds ~50-150ms.
  # 30s buys headroom while still surfacing real failures fast.
  defp timeout_ms(opts), do: Keyword.get(opts, :timeout_ms, 30_000)

  defp base_url(%Harness{} = harness) do
    with {:ok, %Machine{} = machine} <- Machines.endpoint(harness),
         {:ok, %{host: host, port: port}} <- Machines.endpoint(machine, @plugin_port) do
      {:ok, "http://#{host}:#{port}"}
    end
  end
end
