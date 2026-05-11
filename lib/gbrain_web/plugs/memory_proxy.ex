defmodule GBrainWeb.Plugs.MemoryProxy do
  @moduledoc """
  Routes external MCP traffic from third-party agents (Claude Desktop,
  ChatGPT, third-party harnesses) to a tenant's hosted gbrain
  instance, gated by a token *we* issued.

  ## Wire shape

      POST /brains/:memory_id/mcp
      Authorization: Bearer <our-token>
      Content-Type: application/json
      Accept: application/json, text/event-stream

      <jsonrpc body>

  The plug:

    1. Parses `:memory_id` from the path.
    2. Looks up the `Authorization: Bearer …` header → SHA-256 hash
       → `memory_external_clients` row (must be non-revoked, scoped
       to the memory).
    3. Exchanges the row's stored upstream credentials for a fresh
       access token.
    4. Forwards the body verbatim to the machine's `/mcp` with the
       new access token, returning the upstream response untouched.

  401 for missing/invalid/revoked tokens. 404 for memories that
  don't exist or have no machine. 502 for upstream-side problems
  (token exchange, transport).

  Read-once tokens: callers see the raw token exactly once at
  creation time. We store only the SHA-256 hash, so leaking our DB
  doesn't leak the token (the bytes are gone). Re-issue a token by
  revoking the old client and minting a new one.
  """

  import Plug.Conn

  alias GBrain.Memories
  alias GBrain.Memories.{Memory, ExternalClient}

  def init(opts), do: opts

  def call(%Plug.Conn{path_params: %{"memory_id" => memory_id_str}} = conn, _opts) do
    with {memory_id, ""} <- Integer.parse(memory_id_str),
         %Memory{} = memory <- Memories.get(memory_id),
         {:ok, raw_token} <- extract_bearer(conn),
         %ExternalClient{} = client <-
           Memories.find_external_client_by_token(memory, raw_token),
         {:ok, %{base_url: base_url, access_token: access_token}} <-
           Memories.exchange_external_for_access_token(client),
         {:ok, body} <- read_raw_body(conn),
         {:ok, %Req.Response{status: status, body: resp_body, headers: headers}} <-
           proxy_request(base_url, access_token, body) do
      conn
      |> set_response_headers(headers)
      |> resp(status, encode_body(resp_body))
      |> send_resp()
    else
      :error_token_missing ->
        unauthorized(conn, "missing bearer token")

      :error_no_client ->
        unauthorized(conn, "invalid or revoked token")

      nil ->
        unauthorized(conn, "invalid or revoked token")

      {:error, {:token_exchange_failed, _, _} = reason} ->
        bad_gateway(conn, reason)

      {:error, {:token_exchange_request, _} = reason} ->
        bad_gateway(conn, reason)

      {:error, {:proxy_request_failed, _} = reason} ->
        bad_gateway(conn, reason)

      {:error, reason} ->
        bad_gateway(conn, reason)

      _ ->
        not_found(conn)
    end
  end

  def call(conn, _opts), do: not_found(conn)

  defp extract_bearer(conn) do
    case get_req_header(conn, "authorization") do
      ["Bearer " <> token | _] when token != "" -> {:ok, token}
      ["bearer " <> token | _] when token != "" -> {:ok, token}
      _ -> :error_token_missing
    end
  end

  # `Plug.Parsers` runs before this plug, but `CacheBodyReader` snapshots
  # the raw bytes for `/brains/:id/mcp` on the way through, so we can
  # forward the original JSONRPC byte-for-byte. Re-encoding from
  # `conn.body_params` would lose whitespace + key-order fidelity and
  # do pointless work; that's why the cache exists.
  #
  # If the cache is missing (a test path that bypasses `Plug.Parsers`,
  # or someone removes the prefix from `CacheBodyReader`), fall back
  # to reading the body directly — never silently re-encode.
  defp read_raw_body(conn) do
    case GBrainWeb.CacheBodyReader.read_raw_body(conn) do
      body when is_binary(body) ->
        {:ok, body}

      nil ->
        case Plug.Conn.read_body(conn, length: 8 * 1024 * 1024) do
          {:ok, body, _conn} -> {:ok, body}
          {:more, _, _conn} -> {:error, :body_too_large}
          {:error, reason} -> {:error, {:body_read, reason}}
        end
    end
  end

  defp proxy_request(base_url, access_token, body) do
    case Req.post(
           url: "#{base_url}/mcp",
           headers: [
             {"authorization", "Bearer #{access_token}"},
             {"content-type", "application/json"},
             {"accept", "application/json, text/event-stream"}
           ],
           body: body,
           receive_timeout: 30_000,
           decode_body: false
         ) do
      {:ok, resp} -> {:ok, resp}
      {:error, reason} -> {:error, {:proxy_request_failed, reason}}
    end
  end

  # Strip hop-by-hop and transport-encoding headers so the client
  # gets the upstream payload at face value. Don't pass through
  # `transfer-encoding` (Plug recomputes it) or `content-length`
  # (we set it via send_resp).
  @hop_by_hop ~w(transfer-encoding content-length connection keep-alive)
  defp set_response_headers(conn, headers) when is_map(headers) do
    Enum.reduce(headers, conn, fn {name, values}, acc ->
      lname = String.downcase(to_string(name))

      if lname in @hop_by_hop do
        acc
      else
        Enum.reduce(List.wrap(values), acc, fn value, c ->
          put_resp_header(c, lname, to_string(value))
        end)
      end
    end)
  end

  defp set_response_headers(conn, _), do: conn

  defp encode_body(body) when is_binary(body), do: body
  defp encode_body(body), do: Jason.encode!(body)

  defp unauthorized(conn, reason) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(401, Jason.encode!(%{error: "unauthorized", reason: to_string(reason)}))
    |> send_resp()
    |> halt()
  end

  defp not_found(conn) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(404, Jason.encode!(%{error: "not_found"}))
    |> send_resp()
    |> halt()
  end

  defp bad_gateway(conn, reason) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(502, Jason.encode!(%{error: "bad_gateway", reason: inspect(reason)}))
    |> send_resp()
    |> halt()
  end
end
