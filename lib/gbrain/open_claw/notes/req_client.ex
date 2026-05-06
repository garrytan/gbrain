defmodule GBrain.OpenClaw.Notes.ReqClient do
  @moduledoc """
  Default HTTP client for `GBrain.OpenClaw.Notes`. Wraps `Req` so
  the Notes module isn't coupled to the HTTP library — tests
  substitute a fake via `:gbrain, :openclaw_notes_http_client`.

  The client returns a normalized `{:ok, %{status:, body:}}` shape:

    * For `application/json`, `body` is the decoded map.
    * Otherwise `body` is the raw string (markdown).
  """

  @http_timeout_ms 5_000
  @http_receive_timeout_ms 10_000

  @doc """
  GET a URL with the JWT in the Authorization header.

  Options:
    * `:jwt` — required. The bearer token to attach.
    * `:timeout_ms` — connect + receive timeout. Default 10s.
  """
  @spec get(String.t(), keyword()) ::
          {:ok, %{status: integer(), body: term()}} | {:error, term()}
  def get(url, opts) do
    jwt = Keyword.fetch!(opts, :jwt)
    timeout = Keyword.get(opts, :timeout_ms, @http_receive_timeout_ms)

    headers = [{"authorization", "Bearer #{jwt}"}]

    req_opts = [
      url: url,
      method: :get,
      headers: headers,
      connect_options: [timeout: @http_timeout_ms],
      receive_timeout: timeout
    ]

    case Req.request(req_opts) do
      {:ok, %Req.Response{status: status, body: body}} ->
        {:ok, %{status: status, body: body}}

      {:error, reason} ->
        {:error, {:transport, reason}}
    end
  end
end
