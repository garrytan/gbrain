defmodule GBrain.OpenClaw.WSClient do
  @moduledoc """
  Operator-role WebSocket client for the openclaw gateway protocol
  (v3, type-checked, schema-defined; see `docs/gateway/protocol.md`
  in the openclaw repo).

  Single-shot for now: opens a fresh gun connection, completes the v3
  handshake (challenge → connect with signed device identity →
  hello-ok), calls one method, and tears the connection down. A
  long-lived per-brain GenServer comes later (milestone 3 in
  `docs/plans/brain-control-channel.md`).

  ## Auth model

  Two layers of credentials, both required:

    * `auth.token` — the per-brain shared secret stored in
      `openclaw_credentials.auth_token` (Cloak-encrypted in our DB,
      stamped into the brain's `gateway.auth.token` config at
      provision).
    * `device` identity — Ed25519 keypair owned by the mothership.
      Used to sign the connect.challenge nonce so the gateway can
      verify the connection comes from a known device, not just
      anyone with the token. Per-call generation today (probe-only);
      a stable mothership-wide identity that brains can pre-pair
      against comes in milestone 3.

  ## Plain `ws://` over a private network

  Mothership sets `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` in the calling
  process env so openclaw's client policy permits non-loopback `ws://`
  for trusted private networks (Docker host loopback in dev, Fly 6PN
  in prod). See plan doc → "Why no TLS."
  """

  require Logger

  @protocol_version 3
  # `client.id` / `client.mode` must be values from openclaw's canonical
  # enums (src/gateway/protocol/client-info.ts). "gateway-client" +
  # "backend" is the long-term identity for a server-side WS client like
  # this one. `role: "operator"` is what the gateway authorizes against
  # (separate axis from client.mode).
  @client_id "gateway-client"
  @client_mode "backend"
  @client_platform "elixir"
  @default_role "operator"
  @default_scopes ["operator.read"]

  # Reference-client constants from openclaw's src/gateway/client.ts.
  # See protocol.md → "Client constants".
  @connect_timeout_ms 10_000
  @request_timeout_ms 30_000

  @type method :: String.t()
  @type params :: map()
  @type call_result :: {:ok, map()} | {:error, term()}

  @doc """
  Open a connection to the brain at `endpoint_url`, complete the v3
  handshake authenticated with `auth_token`, call `method` with
  `params`, and return the response payload. Tears down the
  connection regardless of success/failure.
  """
  @spec call(String.t(), String.t(), method(), params(), keyword()) :: call_result()
  def call(endpoint_url, auth_token, method, params \\ %{}, opts \\ [])
      when is_binary(endpoint_url) and is_binary(auth_token) and is_binary(method) do
    System.put_env("OPENCLAW_ALLOW_INSECURE_PRIVATE_WS", "1")

    with {:ok, %URI{host: host, port: port, scheme: "ws"}} <- URI.new(endpoint_url),
         {:ok, host_charlist} <- {:ok, String.to_charlist(host)},
         {:ok, conn} <-
           :gun.open(host_charlist, port, %{transport: :tcp, protocols: [:http], retry: 0}),
         {:ok, _proto} <- :gun.await_up(conn, @connect_timeout_ms),
         stream_ref = :gun.ws_upgrade(conn, "/"),
         :ok <- await_ws_upgrade(conn, stream_ref) do
      try do
        do_handshake_and_call(conn, stream_ref, auth_token, method, params, opts)
      after
        :gun.close(conn)
      end
    else
      {:ok, %URI{}} ->
        {:error, {:bad_endpoint_url, "expected ws:// URL with host+port: #{endpoint_url}"}}

      {:error, reason} = err ->
        Logger.warning("[ws_client] connection failed: #{inspect(reason)}")
        err
    end
  end

  # ── handshake + method dispatch ───────────────────────────────────

  defp do_handshake_and_call(conn, stream_ref, auth_token, method, params, opts) do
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
      method_id = next_id()
      method_frame = build_method_frame(method_id, method, params)

      with :ok <- send_text(conn, stream_ref, method_frame),
           {:ok, payload} <- await_response(conn, stream_ref, method_id) do
        {:ok, payload}
      end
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
        minProtocol: @protocol_version,
        maxProtocol: @protocol_version,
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
  # Internal helpers exposed for unit tests. The integration check is
  # `mix gbrain.openclaw.probe` against a real brain.

  @doc false
  def __load_or_mint_identity__, do: generate_device_identity()

  @doc false
  def __build_v2_payload__(device_id, role, scopes, signed_at_ms, token, nonce),
    do: build_v2_payload(device_id, role, scopes, signed_at_ms, token, nonce)

  @doc false
  def __sign_payload__(private_bytes, payload), do: sign_payload(private_bytes, payload)

  # ── device identity ───────────────────────────────────────────────
  #
  # The mothership has a stable Ed25519 keypair persisted to disk.
  # device.id (sha256 of the public key, hex) is the same across probe
  # invocations, BEAM restarts, and runtime upgrades — so a brain that
  # paired with the mothership once stays paired.
  #
  # Path is configurable for tests; defaults to
  # `tmp/mothership-device-identity.json` (gitignored). Production
  # path is the encrypted credentials store — wired in milestone 3.

  @default_identity_path "tmp/mothership-device-identity.json"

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
    System.get_env("MOTHERSHIP_DEVICE_IDENTITY_PATH") || @default_identity_path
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
    case :application.get_key(:gbrain, :vsn) do
      {:ok, vsn} -> List.to_string(vsn)
      _ -> "0.0.0"
    end
  end
end
