defmodule GBrain.Billing.StripeSignatureTest do
  @moduledoc """
  Direct unit coverage for the webhook signature verifier. The webhook
  controller test covers happy/missing-header paths end-to-end; this
  file pins the corners: timestamp tolerance, multi-`v1` rotation
  windows, malformed headers, signature mismatch.

  HMAC-SHA256 is reproducible — no Stripe round-trip needed.
  """
  use ExUnit.Case, async: true

  alias GBrain.Billing.StripeSignature

  @secret "whsec_test_signing_key"
  @body ~s({"id":"evt_test_signature","type":"ping"})

  defp sign(body, timestamp, secret \\ @secret) do
    payload = "#{timestamp}.#{body}"
    :crypto.mac(:hmac, :sha256, secret, payload) |> Base.encode16(case: :lower)
  end

  defp header(t, v1_values) do
    parts = [{"t", to_string(t)} | Enum.map(v1_values, &{"v1", &1})]
    parts |> Enum.map(fn {k, v} -> "#{k}=#{v}" end) |> Enum.join(",")
  end

  describe "verify/4 — happy paths" do
    test ":ok when timestamp is fresh and v1 matches" do
      now = 1_700_000_000
      sig = sign(@body, now)

      assert :ok = StripeSignature.verify(@body, header(now, [sig]), @secret, now: now)
    end

    test "accepts the second v1 when the first is stale (key-rotation window)" do
      now = 1_700_000_000
      stale_sig = sign(@body, now, "whsec_old_key")
      current_sig = sign(@body, now)

      assert :ok =
               StripeSignature.verify(
                 @body,
                 header(now, [stale_sig, current_sig]),
                 @secret,
                 now: now
               )
    end

    test "passes inside the default 5-minute tolerance window" do
      now = 1_700_000_000
      delivered_at = now - 200
      sig = sign(@body, delivered_at)

      assert :ok =
               StripeSignature.verify(
                 @body,
                 header(delivered_at, [sig]),
                 @secret,
                 now: now
               )
    end
  end

  describe "verify/4 — rejection paths" do
    test "nil signature header → :missing_signature_header" do
      assert {:error, :missing_signature_header} =
               StripeSignature.verify(@body, nil, @secret)
    end

    test "empty signature header → :missing_signature_header" do
      assert {:error, :missing_signature_header} =
               StripeSignature.verify(@body, "", @secret)
    end

    test "no `t=` part → :missing_timestamp" do
      assert {:error, :missing_timestamp} =
               StripeSignature.verify(@body, "v1=abc", @secret)
    end

    test "no `v1=` part → :missing_v1_signature" do
      now = 1_700_000_000

      assert {:error, :missing_v1_signature} =
               StripeSignature.verify(@body, "t=#{now}", @secret, now: now)
    end

    test "timestamp older than tolerance → :timestamp_outside_tolerance" do
      now = 1_700_000_000
      old = now - 600
      sig = sign(@body, old)

      assert {:error, :timestamp_outside_tolerance} =
               StripeSignature.verify(@body, header(old, [sig]), @secret, now: now)
    end

    test "timestamp newer than tolerance (clock skew the other way) → :timestamp_outside_tolerance" do
      now = 1_700_000_000
      future = now + 600
      sig = sign(@body, future)

      assert {:error, :timestamp_outside_tolerance} =
               StripeSignature.verify(@body, header(future, [sig]), @secret, now: now)
    end

    test "tampered body → :signature_mismatch" do
      now = 1_700_000_000
      sig = sign(@body, now)
      tampered = ~s({"id":"evt_test_signature","type":"PWND"})

      assert {:error, :signature_mismatch} =
               StripeSignature.verify(tampered, header(now, [sig]), @secret, now: now)
    end

    test "v1 of different length doesn't match (constant-time compare rejects)" do
      now = 1_700_000_000
      short_sig = "abc"

      assert {:error, :signature_mismatch} =
               StripeSignature.verify(@body, header(now, [short_sig]), @secret, now: now)
    end

    test "wrong secret → :signature_mismatch" do
      now = 1_700_000_000
      sig = sign(@body, now, "whsec_different_key")

      assert {:error, :signature_mismatch} =
               StripeSignature.verify(@body, header(now, [sig]), @secret, now: now)
    end
  end

  describe "tolerance_seconds override" do
    test "wider tolerance accepts older timestamps" do
      now = 1_700_000_000
      old = now - 600
      sig = sign(@body, old)

      assert :ok =
               StripeSignature.verify(@body, header(old, [sig]), @secret,
                 now: now,
                 tolerance_seconds: 900
               )
    end

    test "narrower tolerance rejects timestamps the default would have allowed" do
      now = 1_700_000_000
      drift = now - 200
      sig = sign(@body, drift)

      assert {:error, :timestamp_outside_tolerance} =
               StripeSignature.verify(@body, header(drift, [sig]), @secret,
                 now: now,
                 tolerance_seconds: 60
               )
    end
  end
end
