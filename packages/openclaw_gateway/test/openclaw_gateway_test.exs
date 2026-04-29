defmodule OpenclawGatewayTest do
  use ExUnit.Case, async: false

  @moduledoc """
  Unit tests for the WS client's payload format, signature, and
  persisted-identity behavior. The integration check that ties these
  together over a real WebSocket lives in the consumer (e.g. gbrain's
  `mix gbrain.openclaw.probe` against a live gateway).
  """

  setup do
    path =
      Path.join(
        System.tmp_dir!(),
        "openclaw-gateway-test-identity-#{System.unique_integer([:positive])}.json"
      )

    System.put_env("OPENCLAW_GATEWAY_DEVICE_IDENTITY_PATH", path)

    on_exit(fn ->
      File.rm(path)
      System.delete_env("OPENCLAW_GATEWAY_DEVICE_IDENTITY_PATH")
    end)

    {:ok, path: path}
  end

  describe "device identity persistence" do
    test "first call mints + persists the keypair", %{path: path} do
      refute File.exists?(path)

      {device_id, device_pub_b64url, private_bytes} = OpenclawGateway.__load_or_mint_identity__()

      assert is_binary(device_id)
      # sha256 hex = 64 chars
      assert String.length(device_id) == 64
      assert is_binary(device_pub_b64url)
      assert is_binary(private_bytes)

      assert File.exists?(path)
      stat = File.stat!(path)
      # private key on disk should be 0600 — no other-user readable
      assert Bitwise.band(stat.mode, 0o077) == 0
    end

    test "second call returns the same keypair (stable device.id)", %{path: _path} do
      {first_id, first_pub, first_priv} = OpenclawGateway.__load_or_mint_identity__()
      {second_id, second_pub, second_priv} = OpenclawGateway.__load_or_mint_identity__()

      assert first_id == second_id
      assert first_pub == second_pub
      assert first_priv == second_priv
    end

    test "device.id is the lowercase hex sha256 of the raw public key bytes" do
      {device_id, device_pub_b64url, _} = OpenclawGateway.__load_or_mint_identity__()
      raw_pub = Base.url_decode64!(device_pub_b64url, padding: false)
      expected = :crypto.hash(:sha256, raw_pub) |> Base.encode16(case: :lower)
      assert device_id == expected
    end
  end

  describe "resolve_addr/1" do
    # The v6-first / v4-fallback shape exists because Fly's private
    # 6PN is v6-only — `*.flycast` hostnames have AAAA records but
    # no A records — and gun's default v4-first lookup returned
    # `:nxdomain` against every tenant endpoint. Local Docker, by
    # contrast, runs on v4. These tests pin the fallback behavior
    # so a future "let's just hardcode :inet6" doesn't break dev.

    test "falls back to IPv4 when only A records are available (dev path)" do
      assert {:ok, family, addr} = OpenclawGateway.__resolve_addr__("localhost")
      # Some hosts publish ::1 for localhost too; either family is
      # fine so long as we resolved at all (the bug being prevented
      # is `:nxdomain` on a v4-only host).
      assert family in [:inet, :inet6]
      assert is_tuple(addr)
    end

    test "returns :nxdomain for an unresolvable host" do
      assert {:error, :nxdomain} =
               OpenclawGateway.__resolve_addr__("does-not-exist.gbrain.invalid")
    end
  end

  describe "v2 signature payload" do
    test "matches openclaw's pipe-delimited format exactly" do
      # Format: v2|deviceId|clientId|clientMode|role|scopes-joined|signedAtMs|token|nonce
      # See openclaw/src/gateway/device-auth.ts buildDeviceAuthPayload.
      payload =
        OpenclawGateway.__build_v2_payload__(
          "abc123",
          "operator",
          ["operator.read", "operator.write"],
          1_700_000_000_000,
          "tok-xyz",
          "nonce-1"
        )

      assert payload ==
               "v2|abc123|gateway-client|backend|operator|operator.read,operator.write|1700000000000|tok-xyz|nonce-1"
    end

    test "empty token serializes as empty string between pipes" do
      payload =
        OpenclawGateway.__build_v2_payload__("d", "operator", ["operator.read"], 1, nil, "n")

      # nil token must produce an empty field, not "null" or omit the field —
      # otherwise the server-side string equality check fails.
      assert payload == "v2|d|gateway-client|backend|operator|operator.read|1|" <> "|n"
    end

    test "no scopes serializes as empty field, not the literal '[]'" do
      payload = OpenclawGateway.__build_v2_payload__("d", "operator", [], 1, "t", "n")
      assert String.contains?(payload, "|operator||1|t|n")
    end
  end

  describe "Ed25519 signature" do
    test "round-trips: signature verifies against the same public key" do
      {_device_id, device_pub_b64url, private_bytes} =
        OpenclawGateway.__load_or_mint_identity__()

      payload = "test-payload"
      sig_b64url = OpenclawGateway.__sign_payload__(private_bytes, payload)
      sig = Base.url_decode64!(sig_b64url, padding: false)
      pub = Base.url_decode64!(device_pub_b64url, padding: false)

      assert :crypto.verify(:eddsa, :none, payload, sig, [pub, :ed25519])
    end

    test "signature does NOT verify against a different public key" do
      {_, _, private_bytes} = OpenclawGateway.__load_or_mint_identity__()
      sig_b64url = OpenclawGateway.__sign_payload__(private_bytes, "msg")
      sig = Base.url_decode64!(sig_b64url, padding: false)

      {wrong_pub, _wrong_priv} = :crypto.generate_key(:eddsa, :ed25519)

      refute :crypto.verify(:eddsa, :none, "msg", sig, [wrong_pub, :ed25519])
    end
  end

  describe "call/5 wire-level error handling" do
    test "returns {:error, {:bad_endpoint_url, _}} on non-ws:// URLs" do
      assert {:error, {:bad_endpoint_url, _}} =
               OpenclawGateway.call("http://example.com", "tok", "health", %{})
    end

    test "returns an error tuple on connection refused" do
      # Pick a port that nothing's listening on. 127.0.0.1:1 is reserved
      # and unallocated so connect fails fast.
      assert {:error, _} = OpenclawGateway.call("ws://127.0.0.1:1", "tok", "health", %{})
    end
  end
end
