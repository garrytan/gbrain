defmodule OpenclawGateway do
  @moduledoc """
  Elixir client for OpenClaw's gateway WebSocket protocol.

  Speaks the same JSONRPC dialect the OpenClaw CLI does — opens a WS
  connection to a running gateway, completes the v3 handshake (challenge
  → connect with signed device identity → hello-ok), dispatches one
  RPC method, and tears the connection down. **Use this any time you
  want to drive an OpenClaw gateway from Elixir without going through
  the `openclaw` shell command.**

  ## When to use this vs. the CLI

  The OpenClaw CLI (`openclaw …`) is itself a thin wrapper over this
  same WebSocket API. From a long-running BEAM process, calling this
  module directly is cleaner than `System.cmd("openclaw", […])`:

    * No process forking per call.
    * Clean, structured errors — `{:error, {:rpc_error, %{...}}}`,
      `{:error, :final_response_timeout}`, `{:error, {:gateway_closed,
      …}}` — instead of "look for it on stdout".
    * No risk of CLI hangs (the `openclaw agent` subcommand has been
      observed to write its reply to stdout but not exit cleanly,
      hanging callers waiting on the process to finish).

  ## Usage

      {:ok, %{"version" => v}} =
        OpenclawGateway.call("ws://brain.local:18789", token, "health", %{})

      {:ok, payload} =
        OpenclawGateway.call(url, token, "agent", %{
          "message" => "hi",
          "idempotencyKey" => "...",
          "agentId" => "main",
          "sessionId" => "...",
          "thinking" => "minimal"
        }, scopes: ["operator.read", "operator.write"], expect_final: true)

  Single-shot per call. A long-lived per-target GenServer that holds the
  socket open is straightforward on top of this — left to the caller.

  ## Auth model

  Two layers, both required:

    * `auth.token` — the per-tenant shared secret. The gateway operator
      provisions it and stores it locally; clients must present it in
      the connect frame.
    * `device` identity — Ed25519 keypair owned by *this* client. Used
      to sign the gateway's `connect.challenge` nonce so the gateway
      can recognize the connection comes from a known device, not just
      anyone with the token. Identities are persisted to disk
      (default: `tmp/openclaw-gateway-device-identity.json`,
      configurable via `OPENCLAW_GATEWAY_DEVICE_IDENTITY_PATH`) so a
      single client stays paired across restarts.

  ## Plain `ws://` over a private network

  This client sets `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` on the
  *calling* process env so OpenClaw's connection-policy check permits
  non-loopback `ws://` for trusted private networks (Docker host
  loopback in dev, private mesh in prod). Production deployments that
  expose the gateway on the open internet must terminate TLS at the
  edge — this client speaks `ws://` only.

  ## Two-step methods (`expect_final`)

  A few gateway methods (notably `agent`) reply twice on the same
  request id: an immediate `{status: "accepted"}` ack, then a final
  `{status: "ok" | "error", result: …}` after the work completes.
  Pass `expect_final: true` to wait for the second `res`; the first
  one is silently consumed.
  """

  require Logger

  # Protocol range we negotiate. openclaw 2026.4.x speaks v3 only;
  # 2026.5.x speaks v4 only and rejects v3-only handshakes with
  # `INVALID_REQUEST protocol mismatch`. Advertising a *range* —
  # `minProtocol: 3, maxProtocol: 4` — lets the same mothership talk
  # to both during the runtime image roll-forward, without per-tenant
  # version pinning. The wire shape we send/receive is identical at
  # v3 and v4 (response framing `{type:"res", ok, payload}` and the
  # v2 pipe-delimited device-signature payload are both unchanged).
  # 5.x's plugin-sdk types show this same range explicitly in its
  # connect-frame examples.
  @min_protocol_version 3
  @max_protocol_version 4
  # `client.id` / `client.mode` must be values from openclaw's canonical
  # enums (src/gateway/protocol/client-info.ts). "gateway-client" +
  # "backend" is the long-term identity for a server-side WS client.
  # `role: "operator"` is what the gateway authorizes against (separate
  # axis from client.mode).
  @client_id "gateway-client"
  @client_mode "backend"
  @client_platform "elixir"
  @default_role "operator"
  @default_scopes ["operator.read"]

  # Reference-client constants from openclaw's src/gateway/client.ts.
  @connect_timeout_ms 10_000
  @request_timeout_ms 30_000
  # Some methods (notably `agent`) reply twice on the same id: first a
  # quick `{status: "accepted"}` ack, then a final `{status: "ok" |
  # "error", result}` after the run completes. Agent runs can take
  # minutes for slow models or long tool chains; the final-wait timeout
  # is a different beast from `@request_timeout_ms`.
  @final_response_timeout_ms 180_000

  @type method :: String.t()
  @type params :: map()
  @type call_result :: {:ok, map()} | {:error, term()}

  @doc """
  Open a connection to the gateway at `endpoint_url`, complete the v4
  handshake authenticated with `auth_token`, call `method` with
  `params`, and return the response payload. Tears down the
  connection regardless of success/failure.

  ## Options

    * `:role` / `:scopes` — operator role + scope claims declared at
      handshake. Default `"operator"` + `["operator.read"]`.
    * `:expect_final` — `false` (default) returns on the first `res`
      frame matching the request id. `true` waits for a SECOND `res`
      with the same id and returns *that* payload — used by methods
      like `agent` that ack-then-deliver. The first `res` (typically
      `{status: "accepted"}`) is discarded.
    * `:final_timeout_ms` — how long to wait for the final `res` when
      `expect_final: true`. Defaults to `#{@final_response_timeout_ms}`
      (3 minutes — covers reasonable agent runtimes).
  """
  @spec call(String.t(), String.t(), method(), params(), keyword()) :: call_result()
  def call(endpoint_url, auth_token, method, params \\ %{}, opts \\ [])
      when is_binary(endpoint_url) and is_binary(auth_token) and is_binary(method) do
    System.put_env("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "1")

    with {:ok, conn, stream_ref} <- open_ws(endpoint_url) do
      try do
        do_handshake_and_call(conn, stream_ref, auth_token, method, params, opts)
      after
        :gun.close(conn)
      end
    end
  end

  @doc """
  Open a long-lived WS to the gateway, complete the handshake, dispatch
  a subscribe-style method, and forward every event frame the gateway
  broadcasts to `listener_pid` until it disconnects or someone stops it.

  Use this for methods that hand back a stream of pushed events on the
  same connection — `sessions.messages.subscribe`, `sessions.subscribe`,
  etc. The first `res` for the request id is consumed as the
  subscribe-ack; everything after is forwarded.

  Returns `{:ok, pid}` once the subscribe-ack lands. The pid is the
  Subscription GenServer; treat it as opaque. Stop it with
  `unsubscribe/1` (or by exiting the listener — the GenServer is
  monitored against listener death).

  Listener receives:

      {:gateway_event, frame_map}     # each {type:"event", ...} frame
      {:gateway_closed, reason}       # subscription terminated

  ## Options

  Same as `call/5` plus an `:ack_timeout_ms` for the initial subscribe
  response (default `#{@request_timeout_ms}`).
  """
  @spec subscribe(String.t(), String.t(), method(), params(), pid(), keyword()) ::
          {:ok, pid()} | {:error, term()}
  def subscribe(endpoint_url, auth_token, method, params, listener_pid, opts \\ [])
      when is_binary(endpoint_url) and is_binary(auth_token) and is_binary(method) and
             is_pid(listener_pid) do
    OpenclawGateway.Subscription.start(
      endpoint_url: endpoint_url,
      auth_token: auth_token,
      method: method,
      params: params,
      listener_pid: listener_pid,
      opts: opts
    )
  end

  @doc """
  Stop a subscription started by `subscribe/6`. Idempotent.
  Returns `:ok`.
  """
  @spec unsubscribe(pid()) :: :ok
  def unsubscribe(pid) when is_pid(pid) do
    if Process.alive?(pid), do: GenServer.stop(pid, :normal, 5_000)
    :ok
  end

  defp open_ws(endpoint_url) do
    System.put_env("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "1")

    with {:ok, %URI{host: host, port: port, scheme: "ws"}} <- URI.new(endpoint_url),
         {:ok, family, addr} <- resolve_addr(host),
         {:ok, conn} <-
           :gun.open(addr, port, %{
             transport: :tcp,
             protocols: [:http],
             retry: 0,
             tcp_opts: [family]
           }),
         {:ok, _proto} <- :gun.await_up(conn, @connect_timeout_ms),
         stream_ref = :gun.ws_upgrade(conn, "/"),
         :ok <- await_ws_upgrade(conn, stream_ref) do
      {:ok, conn, stream_ref}
    else
      {:ok, %URI{}} ->
        {:error, {:bad_endpoint_url, "expected ws:// URL with host+port: #{endpoint_url}"}}

      {:error, reason} = err ->
        Logger.warning("[openclaw_gateway] connection failed: #{inspect(reason)}")
        err
    end
  end

  # IPv6-first hostname resolution. Fly's private 6PN is v6-only, so
  # `*.flycast` hostnames have AAAA records but no A records — gun's
  # default v4-first lookup fails with `:nxdomain` against any tenant
  # endpoint. Local Docker, by contrast, runs on v4 (`127.0.0.1`).
  # Try v6 then v4 so production reaches Fly tenants and dev still
  # talks to the local container without per-environment config.
  #
  # We pre-resolve to the address rather than letting gun re-resolve
  # so the family hint we pass to `:tcp_opts` is guaranteed to match
  # the IP gun ends up dialing.
  defp resolve_addr(host) do
    charlist = String.to_charlist(host)

    case :inet.getaddrs(charlist, :inet6) do
      {:ok, [addr | _]} ->
        {:ok, :inet6, addr}

      _ ->
        case :inet.getaddrs(charlist, :inet) do
          {:ok, [addr | _]} -> {:ok, :inet, addr}
          {:error, _} = err -> err
        end
    end
  end

  @doc false
  def __open_ws__(endpoint_url), do: open_ws(endpoint_url)

  @doc false
  def __resolve_addr__(host), do: resolve_addr(host)

  # ── handshake + method dispatch ───────────────────────────────────

  defp do_handshake_and_call(conn, stream_ref, auth_token, method, params, opts) do
    with :ok <- handshake(conn, stream_ref, auth_token, opts) do
      method_id = next_id()
      method_frame = build_method_frame(method_id, method, params)
      expect_final = Keyword.get(opts, :expect_final, false)
      final_timeout = Keyword.get(opts, :final_timeout_ms, @final_response_timeout_ms)

      with :ok <- send_text(conn, stream_ref, method_frame),
           {:ok, payload} <- await_response(conn, stream_ref, method_id) do
        if expect_final do
          # First res was the accepted-ack; wait for the final delivery.
          await_final_response(conn, stream_ref, method_id, final_timeout)
        else
          {:ok, payload}
        end
      end
    end
  end

  @doc false
  # Shared by `call/5` and `OpenclawGateway.Subscription`. Runs the v4
  # connect handshake on a freshly-upgraded WS: receive challenge, sign,
  # send connect frame, wait for hello-ok. Returns `:ok` once the
  # connection is authenticated and ready for method calls.
  def handshake(conn, stream_ref, auth_token, opts) do
    role = Keyword.get(opts, :role, @default_role)
    scopes = Keyword.get(opts, :scopes, @default_scopes)

    with {:ok, challenge_nonce} <- await_connect_challenge(conn, stream_ref),
         {device_id, device_pub_b64url, identity_priv} = generate_device_identity(),
         signed_at_ms = System.system_time(:millisecond),
         payload =
           build_v2_payload(device_id, role, scopes, signed_at_ms, auth_token, challenge_nonce),
         signature_b64url = sign_payload(identity_priv, payload),
         connect_id = next_id(),
         connect_frame =
           build_connect_frame(
             connect_id,
             role,
             scopes,
             auth_token,
             device_id,
             device_pub_b64url,
             signature_b64url,
             signed_at_ms,
             challenge_nonce
           ),
         :ok <- send_text(conn, stream_ref, connect_frame),
         {:ok, _hello} <- await_response(conn, stream_ref, connect_id) do
      :ok
    end
  end

  @doc false
  # Public for `Subscription` to call. Sends a method frame and returns
  # the request id so the caller can correlate the response.
  def send_method(conn, stream_ref, method, params) do
    method_id = next_id()
    frame = build_method_frame(method_id, method, params)

    case send_text(conn, stream_ref, frame) do
      :ok -> {:ok, method_id}
      err -> err
    end
  end

  @doc false
  # Public for `Subscription`. Wait for the response to a specific id —
  # used to consume the subscribe-ack before entering the event loop.
  def await_method_response(conn, stream_ref, method_id, timeout_ms) do
    receive do
      {:gun_ws, ^conn, ^stream_ref, {:text, body}} ->
        case Jason.decode(body) do
          {:ok, %{"type" => "res", "id" => ^method_id, "ok" => true, "payload" => payload}} ->
            {:ok, payload}

          {:ok, %{"type" => "res", "id" => ^method_id, "ok" => false, "error" => err}} ->
            {:error, {:rpc_error, err}}

          {:ok, _other} ->
            await_method_response(conn, stream_ref, method_id, timeout_ms)

          {:error, reason} ->
            {:error, {:bad_response_json, reason}}
        end

      {:gun_ws, ^conn, ^stream_ref, {:close, code, reason}} ->
        {:error, {:gateway_closed, code, reason}}
    after
      timeout_ms -> {:error, :response_timeout}
    end
  end

  defp await_ws_upgrade(conn, stream_ref) do
    receive do
      {:gun_upgrade, ^conn, ^stream_ref, ["websocket"], _headers} ->
        :ok

      {:gun_response, ^conn, ^stream_ref, _, status, _headers} ->
        {:error, {:ws_upgrade_failed, status}}

      {:gun_error, ^conn, ^stream_ref, reason} ->
        {:error, {:ws_upgrade_error, reason}}
    after
      @connect_timeout_ms -> {:error, :ws_upgrade_timeout}
    end
  end

  defp await_connect_challenge(conn, stream_ref) do
    receive do
      {:gun_ws, ^conn, ^stream_ref, {:text, body}} ->
        case Jason.decode(body) do
          {:ok,
           %{"type" => "event", "event" => "connect.challenge", "payload" => %{"nonce" => nonce}}}
          when is_binary(nonce) ->
            {:ok, nonce}

          {:ok, other} ->
            {:error, {:unexpected_pre_connect_frame, other}}

          {:error, reason} ->
            {:error, {:bad_pre_connect_json, reason}}
        end

      {:gun_ws, ^conn, ^stream_ref, {:close, code, reason}} ->
        {:error, {:gateway_closed, code, reason}}
    after
      @connect_timeout_ms -> {:error, :connect_challenge_timeout}
    end
  end

  defp await_response(conn, stream_ref, expected_id) do
    receive do
      {:gun_ws, ^conn, ^stream_ref, {:text, body}} ->
        case Jason.decode(body) do
          {:ok, %{"type" => "res", "id" => ^expected_id, "ok" => true, "payload" => payload}} ->
            {:ok, payload}

          {:ok, %{"type" => "res", "id" => ^expected_id, "ok" => false, "error" => err}} ->
            {:error, {:rpc_error, err}}

          {:ok, %{"type" => "res", "id" => ^expected_id} = msg} ->
            {:error, {:rpc_unexpected_shape, msg}}

          {:ok, %{"type" => "event"}} ->
            # Discard event frames that arrive while we're waiting for our
            # specific response; in the long-lived client they'd route to
            # subscribers.
            await_response(conn, stream_ref, expected_id)

          {:ok, _other} ->
            await_response(conn, stream_ref, expected_id)

          {:error, reason} ->
            {:error, {:bad_response_json, reason}}
        end

      {:gun_ws, ^conn, ^stream_ref, {:close, code, reason}} ->
        {:error, {:gateway_closed, code, reason}}
    after
      @request_timeout_ms -> {:error, :response_timeout}
    end
  end

  # Waits for the SECOND `res` frame with the same id — the final
  # delivery for two-step methods like `agent`. Identical decoding
  # rules as `await_response/3` but a longer timeout because the agent
  # may be doing real model work between the ack and the final reply.
  defp await_final_response(conn, stream_ref, expected_id, timeout_ms) do
    receive do
      {:gun_ws, ^conn, ^stream_ref, {:text, body}} ->
        case Jason.decode(body) do
          {:ok, %{"type" => "res", "id" => ^expected_id, "ok" => true, "payload" => payload}} ->
            {:ok, payload}

          {:ok, %{"type" => "res", "id" => ^expected_id, "ok" => false, "error" => err}} ->
            {:error, {:rpc_error, err}}

          {:ok, %{"type" => "res", "id" => ^expected_id} = msg} ->
            {:error, {:rpc_unexpected_shape, msg}}

          {:ok, _other} ->
            # Event frames or unrelated messages — discard, keep waiting
            # for the final res.
            await_final_response(conn, stream_ref, expected_id, timeout_ms)

          {:error, reason} ->
            {:error, {:bad_response_json, reason}}
        end

      {:gun_ws, ^conn, ^stream_ref, {:close, code, reason}} ->
        {:error, {:gateway_closed, code, reason}}
    after
      timeout_ms -> {:error, :final_response_timeout}
    end
  end

  # ── frames ────────────────────────────────────────────────────────

  defp build_connect_frame(
         id,
         role,
         scopes,
         token,
         device_id,
         device_pub_b64url,
         signature_b64url,
         signed_at_ms,
         nonce
       ) do
    %{
      type: "req",
      id: id,
      method: "connect",
      params: %{
        minProtocol: @min_protocol_version,
        maxProtocol: @max_protocol_version,
        client: %{
          id: @client_id,
          version: app_version(),
          platform: @client_platform,
          mode: @client_mode
        },
        role: role,
        scopes: scopes,
        caps: [],
        commands: [],
        permissions: %{},
        auth: %{token: token},
        device: %{
          id: device_id,
          publicKey: device_pub_b64url,
          signature: signature_b64url,
          signedAt: signed_at_ms,
          nonce: nonce
        }
      }
    }
    |> Jason.encode!()
  end

  defp build_method_frame(id, method, params) do
    %{
      type: "req",
      id: id,
      method: method,
      params: params
    }
    |> Jason.encode!()
  end

  defp send_text(conn, stream_ref, frame) do
    :gun.ws_send(conn, stream_ref, {:text, frame})
  end

  # ── test surface ──────────────────────────────────────────────────
  # Internal helpers exposed for unit tests.

  @doc false
  def __load_or_mint_identity__, do: generate_device_identity()

  @doc false
  def __build_v2_payload__(device_id, role, scopes, signed_at_ms, token, nonce),
    do: build_v2_payload(device_id, role, scopes, signed_at_ms, token, nonce)

  @doc false
  def __sign_payload__(private_bytes, payload), do: sign_payload(private_bytes, payload)

  # ── device identity ───────────────────────────────────────────────

  @default_identity_path "tmp/openclaw-gateway-device-identity.json"

  defp generate_device_identity do
    path = identity_path()
    File.mkdir_p!(Path.dirname(path))

    case File.read(path) do
      {:ok, raw} ->
        decode_identity!(raw)

      {:error, :enoent} ->
        identity = mint_identity()
        File.write!(path, encode_identity(identity), [:write, :exclusive])
        File.chmod!(path, 0o600)
        identity
    end
  end

  defp identity_path do
    System.get_env("OPENCLAW_GATEWAY_DEVICE_IDENTITY_PATH") || @default_identity_path
  end

  defp mint_identity do
    {public_bytes, private_bytes} = :crypto.generate_key(:eddsa, :ed25519)
    device_id = :crypto.hash(:sha256, public_bytes) |> Base.encode16(case: :lower)
    device_pub_b64url = Base.url_encode64(public_bytes, padding: false)
    {device_id, device_pub_b64url, private_bytes}
  end

  defp encode_identity({device_id, device_pub_b64url, private_bytes}) do
    %{
      "version" => 1,
      "deviceId" => device_id,
      "publicKeyBase64Url" => device_pub_b64url,
      "privateKeyBase64Url" => Base.url_encode64(private_bytes, padding: false)
    }
    |> Jason.encode!(pretty: true)
  end

  defp decode_identity!(raw) do
    %{
      "version" => 1,
      "deviceId" => device_id,
      "publicKeyBase64Url" => device_pub_b64url,
      "privateKeyBase64Url" => private_b64url
    } = Jason.decode!(raw)

    {device_id, device_pub_b64url, Base.url_decode64!(private_b64url, padding: false)}
  end

  # Pipe-delimited v2 payload — exact format from openclaw's
  # buildDeviceAuthPayload (src/gateway/device-auth.ts).
  defp build_v2_payload(device_id, role, scopes, signed_at_ms, token, nonce) do
    Enum.join(
      [
        "v2",
        device_id,
        @client_id,
        @client_mode,
        role,
        Enum.join(scopes, ","),
        Integer.to_string(signed_at_ms),
        token || "",
        nonce
      ],
      "|"
    )
  end

  defp sign_payload(private_bytes, payload) do
    :crypto.sign(:eddsa, :none, payload, [private_bytes, :ed25519])
    |> Base.url_encode64(padding: false)
  end

  defp next_id do
    16 |> :crypto.strong_rand_bytes() |> Base.encode16(case: :lower)
  end

  defp app_version do
    case :application.get_key(:openclaw_gateway, :vsn) do
      {:ok, vsn} -> List.to_string(vsn)
      _ -> "0.0.0"
    end
  end
end
