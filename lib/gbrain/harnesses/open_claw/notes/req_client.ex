defmodule GBrain.Harnesses.OpenClaw.Notes.ReqClient do
  @moduledoc """
  Default HTTP client for `GBrain.Harnesses.OpenClaw.Notes`. Wraps `:hackney`
  so Fly's `.flycast` / `.internal` AAAA-only DNS resolves naturally
  — we pass `:inet6` in `connect_options` and let hackney's resolver
  do the lookup. (Mint defaults to IPv4-first, which `:nxdomain`s on
  6PN-only names.)

  The Notes module isn't coupled to the HTTP library; tests substitute
  a fake via `:gbrain, :openclaw_notes_http_client`.

  Returns a normalized `{:ok, %{status:, body:}}` shape:

    * For `application/json`, `body` is the decoded map.
    * Otherwise `body` is the raw string (markdown).
  """

  @connect_timeout_ms 5_000
  @recv_timeout_ms 10_000

  @doc """
  GET a URL with the JWT in the Authorization header.

  Options:
    * `:jwt` — required. The bearer token to attach.
    * `:timeout_ms` — receive timeout. Default 10s.
  """
  @spec get(String.t(), keyword()) ::
          {:ok, %{status: integer(), body: term()}} | {:error, term()}
  def get(url, opts), do: request(:get, url, "", opts)

  @doc """
  POST a JSON body to a URL with the JWT in the Authorization header.

  Options:
    * `:jwt` — required. The bearer token to attach.
    * `:json` — required. Map to JSON-encode as the request body.
    * `:timeout_ms` — receive timeout. Default 10s.
  """
  @spec post(String.t(), keyword()) ::
          {:ok, %{status: integer(), body: term()}} | {:error, term()}
  def post(url, opts) do
    body = opts |> Keyword.fetch!(:json) |> Jason.encode!()
    headers = [{"content-type", "application/json"}]
    request(:post, url, body, opts, headers)
  end

  defp request(method, url, body, opts, extra_headers \\ []) do
    jwt = Keyword.fetch!(opts, :jwt)
    recv_timeout = Keyword.get(opts, :timeout_ms, @recv_timeout_ms)

    headers = [{"authorization", "Bearer #{jwt}"} | extra_headers]

    # `pool: :default` keeps the TCP connection alive between calls
    # via hackney's built-in connection pool. The first call to a brain
    # pays TCP+TLS setup (~50-150ms over flycast); every subsequent
    # call reuses the same socket and lands at ~5-15ms (pure
    # request/response RTT). Without the pool, hackney closes after
    # each request and we pay setup cost every time.
    hackney_opts = [
      pool: :default,
      connect_timeout: @connect_timeout_ms,
      recv_timeout: recv_timeout,
      connect_options: [:inet6],
      with_body: true
    ]

    case :hackney.request(method, url, headers, body, hackney_opts) do
      {:ok, status, resp_headers, body} ->
        {:ok, %{status: status, body: decode_body(resp_headers, body)}}

      {:error, reason} ->
        {:error, {:transport, reason}}
    end
  end

  defp decode_body(headers, body) do
    if json?(headers) do
      case Jason.decode(body) do
        {:ok, decoded} -> decoded
        _ -> body
      end
    else
      body
    end
  end

  defp json?(headers) do
    Enum.any?(headers, fn {k, v} ->
      String.downcase(to_string(k)) == "content-type" and
        String.contains?(String.downcase(to_string(v)), "application/json")
    end)
  end
end
