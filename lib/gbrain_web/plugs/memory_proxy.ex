defmodule GBrainWeb.Plugs.MemoryProxy do
  @moduledoc """
  Routes external MCP traffic from third-party agents (Claude Desktop,
  ChatGPT, third-party harnesses) to a tenant's hosted gbrain
  instance, gated by a token *we* issued.

  ## Two transports

  We speak both halves of the MCP HTTP spec so any client works:

  **Streamable HTTP** (newer; Claude Desktop, ChatGPT, anything on
  `StreamableHTTPClientTransport`):

      POST /brains/:memory_id/mcp
      Authorization: Bearer <our-token>
      Content-Type: application/json
      Accept: application/json, text/event-stream

      <jsonrpc body>

  **Legacy SSE** (older; openclaw's stock SDK, anything pinned to
  `SSEClientTransport`):

      GET  /brains/:memory_id/sse                   ← opens stream
      POST /brains/:memory_id/messages?sessionId=…  ← submits frames

  The proxy:

    1. Parses `:memory_id` from the path.
    2. Looks up the `Authorization: Bearer …` header → SHA-256 hash
       → `memory_external_clients` row (must be non-revoked, scoped
       to the memory).
    3. Exchanges the row's stored upstream credentials for a fresh
       access token.
    4. Forwards traffic byte-for-byte to the machine's matching
       endpoint, returning the upstream response untouched.

  For SSE: we open the upstream stream, rewrite the first endpoint
  event so the client POSTs back here (not directly to upstream),
  and register the sessionId in `GBrain.Memories.MCPSessions` so
  subsequent `/messages` POSTs are bound to the same external token.

  401 for missing/invalid/revoked tokens. 404 for memories that
  don't exist or unknown sessionIds. 400 for missing sessionId.
  502 for upstream-side problems.
  """

  import Plug.Conn
  require Logger

  alias GBrain.Memories
  alias GBrain.Memories.{ExternalClient, MCPSessions, Memory}

  # Hard cap on the buffered upstream bytes we'll hold while waiting for
  # the first SSE event terminator. The MCP `endpoint` event is a few
  # dozen bytes; anything larger is upstream malfunctioning or producing
  # non-SSE output, and we'd rather drop the stream than let the buffer
  # grow without bound.
  @max_endpoint_event_bytes 64 * 1024

  # SSE heartbeat cadence. Cowboy's default `idle_timeout` for HTTP/1.1
  # is 60s; we keep the connection alive by writing an SSE comment
  # (`: keepalive\n\n` — clients ignore lines starting with `:`) every
  # @heartbeat_interval_ms of upstream silence. 30s leaves a safe
  # margin under the default and gives reverse proxies (nginx, ELB,
  # Cloudflare) similar headroom.
  @heartbeat_interval_ms 30_000

  def init(opts), do: opts

  # ── Streamable HTTP (POST /mcp) ───────────────────────────────────

  def call(%Plug.Conn{path_params: %{"memory_id" => memory_id_str}} = conn, _opts) do
    with {memory_id, ""} <- Integer.parse(memory_id_str),
         %Memory{} = memory <- Memories.get(memory_id),
         {:ok, raw_token} <- extract_bearer(conn),
         %ExternalClient{} = client <-
           Memories.find_external_client_by_token(memory, raw_token),
         {:ok, %{base_url: base_url, http_opts: http_opts, access_token: access_token}} <-
           Memories.exchange_external_for_access_token(client),
         {:ok, body} <- read_raw_body(conn),
         {:ok, %Req.Response{status: status, body: resp_body, headers: headers}} <-
           proxy_mcp(base_url, http_opts, access_token, body) do
      conn
      |> set_response_headers(headers)
      |> resp(status, encode_body(resp_body))
      |> send_resp()
    else
      :error_token_missing -> unauthorized(conn, "missing bearer token")
      :error_no_client -> unauthorized(conn, "invalid or revoked token")
      nil -> unauthorized(conn, "invalid or revoked token")
      {:error, {:token_exchange_failed, _, _} = reason} -> bad_gateway(conn, reason)
      {:error, {:token_exchange_request, _} = reason} -> bad_gateway(conn, reason)
      {:error, {:proxy_request_failed, _} = reason} -> bad_gateway(conn, reason)
      {:error, reason} -> bad_gateway(conn, reason)
      _ -> not_found(conn)
    end
  end

  def call(conn, _opts), do: not_found(conn)

  # ── Legacy SSE (GET /sse) ─────────────────────────────────────────

  def sse(%Plug.Conn{path_params: %{"memory_id" => memory_id_str}} = conn, _opts) do
    with {memory_id, ""} <- Integer.parse(memory_id_str),
         %Memory{} = memory <- Memories.get(memory_id),
         {:ok, raw_token} <- extract_bearer(conn),
         %ExternalClient{id: client_id} = client <-
           Memories.find_external_client_by_token(memory, raw_token),
         {:ok, %{base_url: base_url, http_opts: http_opts, access_token: access_token}} <-
           Memories.exchange_external_for_access_token(client) do
      stream_sse(conn, memory_id, client_id, base_url, http_opts, access_token)
    else
      :error_token_missing -> unauthorized(conn, "missing bearer token")
      nil -> unauthorized(conn, "invalid or revoked token")
      {:error, {:token_exchange_failed, _, _} = reason} -> bad_gateway(conn, reason)
      {:error, {:token_exchange_request, _} = reason} -> bad_gateway(conn, reason)
      {:error, reason} -> bad_gateway(conn, reason)
      _ -> not_found(conn)
    end
  end

  def sse(conn, _opts), do: not_found(conn)

  # ── Legacy SSE (POST /messages?sessionId=…) ───────────────────────

  def messages(%Plug.Conn{path_params: %{"memory_id" => memory_id_str}} = conn, _opts) do
    with {memory_id, ""} <- Integer.parse(memory_id_str),
         {:ok, session_id} <- fetch_session_id(conn),
         %Memory{} = memory <- Memories.get(memory_id),
         {:ok, raw_token} <- extract_bearer(conn),
         %ExternalClient{id: client_id} = client <-
           Memories.find_external_client_by_token(memory, raw_token),
         {:ok, %{memory_id: ^memory_id, external_client_id: ^client_id}} <-
           MCPSessions.lookup(session_id),
         {:ok, %{base_url: base_url, http_opts: http_opts, access_token: access_token}} <-
           Memories.exchange_external_for_access_token(client),
         {:ok, body} <- read_raw_body(conn),
         {:ok, %Req.Response{status: status, body: resp_body, headers: headers}} <-
           proxy_message(base_url, http_opts, access_token, session_id, body) do
      conn
      |> set_response_headers(headers)
      |> resp(status, encode_body(resp_body))
      |> send_resp()
    else
      :error_token_missing ->
        unauthorized(conn, "missing bearer token")

      :error_session_missing ->
        bad_request(conn, "missing sessionId")

      :error ->
        not_found_session(conn)

      {:ok, %{}} ->
        # MCPSessions.lookup returned a session that didn't match
        # the URL memory_id or the authenticated client. Treat as
        # unauthorized rather than 404 — leaking which sessionIds
        # exist would let an attacker enumerate.
        unauthorized(conn, "session does not belong to this token")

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

  def messages(conn, _opts), do: not_found(conn)

  # ── Auth helpers ──────────────────────────────────────────────────

  defp extract_bearer(conn) do
    case get_req_header(conn, "authorization") do
      ["Bearer " <> token | _] when token != "" -> {:ok, token}
      ["bearer " <> token | _] when token != "" -> {:ok, token}
      _ -> :error_token_missing
    end
  end

  defp fetch_session_id(%Plug.Conn{query_params: %{"sessionId" => sid}})
       when is_binary(sid) and sid != "",
       do: {:ok, sid}

  defp fetch_session_id(_), do: :error_session_missing

  # `Plug.Parsers` runs before this plug, but `CacheBodyReader` snapshots
  # the raw bytes for `/brains/:id/mcp` and `/brains/:id/messages` on
  # the way through, so we can forward the original JSONRPC byte-for-byte.
  # Re-encoding from `conn.body_params` would lose whitespace + key-order
  # fidelity and do pointless work; that's why the cache exists.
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

  # ── Streamable HTTP forwarder ─────────────────────────────────────

  defp proxy_mcp(base_url, http_opts, access_token, body) do
    extra = [
      {"authorization", "Bearer #{access_token}"},
      {"content-type", "application/json"},
      {"accept", "application/json, text/event-stream"}
    ]

    opts =
      merge_http_headers(http_opts, extra) ++
        [url: "#{base_url}/mcp", body: body, receive_timeout: 30_000, decode_body: false]

    case Req.post(opts) do
      {:ok, resp} -> {:ok, resp}
      {:error, reason} -> {:error, {:proxy_request_failed, reason}}
    end
  end

  defp merge_http_headers(http_opts, extra) do
    base = Keyword.get(http_opts, :headers, [])
    Keyword.put(http_opts, :headers, base ++ extra)
  end

  # ── SSE stream forwarder ──────────────────────────────────────────

  # Open an SSE stream to upstream gbrain, rewrite the initial
  # `endpoint` event so the client POSTs back to OUR /messages route,
  # register the session, then stream subsequent bytes verbatim.
  #
  # We can't use `Req.request(into: …)` directly here — that call is
  # synchronous, so the request process can't interleave heartbeats
  # while waiting for upstream chunks. Instead we spawn a linked
  # reader process that does the HTTP call and forwards chunks via
  # messages; the main loop selects between {:upstream_chunk, _} and
  # the heartbeat timeout. If the client disconnects, Cowboy kills us
  # → the link kills the reader → upstream HTTP connection closes.
  # If the reader errors, we get {:EXIT, _} (we trap exits) and finish
  # the stream cleanly. MCPSessions' pid monitor handles the session
  # unregister either way.
  defp stream_sse(conn, memory_id, external_client_id, base_url, http_opts, access_token) do
    Process.flag(:trap_exit, true)

    conn =
      conn
      |> put_resp_header("content-type", "text/event-stream")
      |> put_resp_header("cache-control", "no-cache, no-transform")
      # nginx and friends buffer responses by default; this header is
      # the documented opt-out.
      |> put_resp_header("x-accel-buffering", "no")
      |> send_chunked(200)

    parent = self()

    upstream_pid =
      spawn_link(fn -> upstream_sse_reader(parent, base_url, http_opts, access_token) end)

    initial = %{
      conn: conn,
      memory_id: memory_id,
      external_client_id: external_client_id,
      phase: :awaiting_endpoint,
      buffer: "",
      session_id: nil,
      upstream_pid: upstream_pid
    }

    final_state = sse_loop(initial)

    if Process.alive?(upstream_pid), do: Process.exit(upstream_pid, :kill)
    if sid = final_state.session_id, do: MCPSessions.unregister(sid)
    final_state.conn
  end

  # Loops forwarding chunks until upstream is done OR we can't write
  # to the client. The receive-after clause guarantees we write at
  # least one heartbeat comment per @heartbeat_interval_ms of upstream
  # silence, keeping Cowboy + any reverse proxy from idling us out.
  defp sse_loop(state) do
    receive do
      {:upstream_chunk, chunk} ->
        case process_sse_chunk(state, chunk) do
          {:cont, new_state} -> sse_loop(new_state)
          {:halt, new_state} -> new_state
        end

      :upstream_done ->
        state

      {:EXIT, pid, _reason} when pid == state.upstream_pid ->
        state

      _other ->
        sse_loop(state)
    after
      @heartbeat_interval_ms ->
        case Plug.Conn.chunk(state.conn, ": keepalive\n\n") do
          {:ok, conn} -> sse_loop(%{state | conn: conn})
          {:error, _} -> state
        end
    end
  end

  defp upstream_sse_reader(parent, base_url, http_opts, access_token) do
    extra = [
      {"authorization", "Bearer #{access_token}"},
      {"accept", "text/event-stream"}
    ]

    opts =
      merge_http_headers(http_opts, extra) ++
        [
          method: :get,
          url: "#{base_url}/sse",
          receive_timeout: :infinity,
          pool_timeout: :infinity,
          decode_body: false,
          into: fn {:data, chunk}, acc ->
            send(parent, {:upstream_chunk, chunk})
            {:cont, acc}
          end
        ]

    Req.request(opts)

    send(parent, :upstream_done)
  end

  defp process_sse_chunk(%{phase: :awaiting_endpoint, buffer: buf} = state, chunk) do
    buffer = buf <> chunk

    case :binary.match(buffer, "\n\n") do
      {pos, _len} ->
        <<event_text::binary-size(pos), "\n\n", rest::binary>> = buffer

        case parse_endpoint_event(event_text) do
          {:ok, session_id} ->
            :ok = MCPSessions.register(session_id, state.memory_id, state.external_client_id)
            rewritten = build_endpoint_event(state.memory_id, session_id)

            state = %{state | session_id: session_id}

            with {:ok, conn} <- Plug.Conn.chunk(state.conn, rewritten),
                 state = %{state | phase: :streaming, buffer: "", conn: conn},
                 {:ok, conn} <- maybe_chunk(conn, rest) do
              {:cont, %{state | conn: conn}}
            else
              {:error, _} -> {:halt, state}
            end

          :error ->
            # Not the endpoint event we expected (or malformed). Pass
            # the bytes through verbatim and switch to streaming.
            case Plug.Conn.chunk(state.conn, buffer) do
              {:ok, conn} ->
                {:cont, %{state | phase: :streaming, buffer: "", conn: conn}}

              {:error, _} ->
                {:halt, state}
            end
        end

      :nomatch ->
        if byte_size(buffer) > @max_endpoint_event_bytes do
          # Upstream stream has produced > @max_endpoint_event_bytes
          # without a terminator. Either upstream is malfunctioning
          # or producing non-SSE output. Halt — don't accumulate
          # unbounded buffer in this process's memory.
          Logger.warning(
            "[memory_proxy] sse upstream sent #{byte_size(buffer)} bytes with no event terminator; halting"
          )

          {:halt, state}
        else
          {:cont, %{state | buffer: buffer}}
        end
    end
  end

  defp process_sse_chunk(%{phase: :streaming} = state, chunk) do
    case Plug.Conn.chunk(state.conn, chunk) do
      {:ok, conn} -> {:cont, %{state | conn: conn}}
      {:error, _} -> {:halt, state}
    end
  end

  defp maybe_chunk(conn, ""), do: {:ok, conn}
  defp maybe_chunk(conn, bytes), do: Plug.Conn.chunk(conn, bytes)

  # The MCP SDK's SSE transport emits the first event in this shape:
  #
  #     event: endpoint
  #     data: /messages?sessionId=<uuid>
  #
  # Pull the sessionId out of the data URL's query. If the event
  # doesn't match this shape exactly, return :error and let the caller
  # pass the bytes through unchanged.
  defp parse_endpoint_event(text) do
    lines = String.split(text, ~r/\r?\n/)
    event = field(lines, "event: ")
    data = field(lines, "data: ")

    with "endpoint" <- event,
         data when is_binary(data) <- data,
         %URI{query: query} when is_binary(query) <- URI.parse(data),
         %{"sessionId" => sid} when is_binary(sid) and sid != "" <-
           URI.decode_query(query) do
      {:ok, sid}
    else
      _ -> :error
    end
  end

  defp field(lines, prefix) do
    Enum.find_value(lines, fn line ->
      case line do
        ^prefix <> _ -> String.replace_prefix(line, prefix, "")
        _ -> nil
      end
    end)
  end

  defp build_endpoint_event(memory_id, session_id) do
    "event: endpoint\ndata: /brains/#{memory_id}/messages?sessionId=#{URI.encode_www_form(session_id)}\n\n"
  end

  # ── /messages forwarder ───────────────────────────────────────────

  defp proxy_message(base_url, http_opts, access_token, session_id, body) do
    extra = [
      {"authorization", "Bearer #{access_token}"},
      {"content-type", "application/json"}
    ]

    opts =
      merge_http_headers(http_opts, extra) ++
        [
          url: "#{base_url}/messages",
          params: [sessionId: session_id],
          body: body,
          receive_timeout: 30_000,
          decode_body: false
        ]

    case Req.post(opts) do
      {:ok, resp} -> {:ok, resp}
      {:error, reason} -> {:error, {:proxy_request_failed, reason}}
    end
  end

  # ── Response helpers ──────────────────────────────────────────────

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

  defp bad_request(conn, reason) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(400, Jason.encode!(%{error: "bad_request", reason: to_string(reason)}))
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

  defp not_found_session(conn) do
    conn
    |> put_resp_content_type("application/json")
    |> resp(404, Jason.encode!(%{error: "unknown_session"}))
    |> send_resp()
    |> halt()
  end

  # Log the full reason for operators (Logger.warning is captured by
  # Sentry in prod via the LoggerHandler) but only return a generic
  # body to the external caller. `inspect(reason)` can include OAuth
  # response fragments, Mint transport errors with internal hostnames,
  # and other implementation details we shouldn't be leaking to a
  # third-party MCP client.
  defp bad_gateway(conn, reason) do
    Logger.warning(
      "[memory_proxy] bad_gateway path=#{conn.request_path} reason=#{inspect(reason)}"
    )

    conn
    |> put_resp_content_type("application/json")
    |> resp(502, Jason.encode!(%{error: "bad_gateway"}))
    |> send_resp()
    |> halt()
  end
end
