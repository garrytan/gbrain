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

    # Fly's `.flycast` and `.internal` hostnames only have AAAA
    # records on the 6PN. Mint's default IPv4-first DNS lookup gets
    # :nxdomain and gives up. Pre-resolve to an IPv6 literal so the
    # HTTP client skips DNS entirely. For other hosts (Docker dev,
    # public DNS) we leave the URL as-is.
    case maybe_resolve_ipv6(url) do
      {:ok, resolved_url} ->
        req_opts = [
          url: resolved_url,
          method: :get,
          headers: headers,
          connect_options: [timeout: @http_timeout_ms],
          receive_timeout: timeout
        ]

        do_request(req_opts)

      {:error, _} = err ->
        err
    end
  end

  defp do_request(req_opts) do
    case Req.request(req_opts) do
      {:ok, %Req.Response{status: status, body: body}} ->
        {:ok, %{status: status, body: body}}

      {:error, reason} ->
        {:error, {:transport, reason}}
    end
  end

  defp fly_internal?(host) do
    String.ends_with?(host, ".flycast") or String.ends_with?(host, ".internal")
  end

  defp maybe_resolve_ipv6(url) do
    case URI.parse(url) do
      %URI{host: host} = uri when is_binary(host) ->
        if fly_internal?(host) do
          case :inet_res.getbyname(String.to_charlist(host), :aaaa) do
            {:ok, {:hostent, _, _, _, _, [ip | _]}} ->
              ip_str = ip |> :inet.ntoa() |> to_string()
              {:ok, URI.to_string(%URI{uri | host: "[#{ip_str}]"})}

            {:error, reason} ->
              {:error, {:dns, reason}}
          end
        else
          {:ok, url}
        end

      _ ->
        {:ok, url}
    end
  end
end
