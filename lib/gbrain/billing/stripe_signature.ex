defmodule GBrain.Billing.StripeSignature do
  @moduledoc """
  Verify Stripe webhook signatures. Pure functions; no I/O.

  Stripe signs every webhook delivery so we can verify it came from
  Stripe and hasn't been replayed. The header looks like:

      Stripe-Signature: t=1492774577,v1=5257a869...

  - `t` = timestamp (unix seconds, when Stripe sent the event).
  - `v1` = HMAC-SHA256 over `"<t>.<raw_body>"` keyed by the webhook
    secret. Multiple `v1` values may appear when the secret is being
    rotated; accept any match.

  Tolerance: reject deliveries older than `:tolerance_seconds` (default
  300s = 5 minutes). Without this, a captured webhook payload could be
  replayed indefinitely.

  See https://stripe.com/docs/webhooks/signatures.
  """

  @default_tolerance_seconds 300

  @doc """
  Verify a webhook delivery. Returns `:ok` on success, `{:error, reason}`
  on failure.

  - `raw_body` — the byte-exact request body, NOT re-serialized JSON.
  - `signature_header` — the `Stripe-Signature` header value.
  - `secret` — the webhook signing secret (`whsec_...`).
  - `now` — optional override for the current Unix timestamp (tests).
  - `tolerance_seconds` — optional override for the replay window.
  """
  @spec verify(binary(), String.t() | nil, String.t(), keyword()) ::
          :ok | {:error, atom()}
  def verify(raw_body, signature_header, secret, opts \\ [])

  def verify(_raw, nil, _secret, _opts), do: {:error, :missing_signature_header}
  def verify(_raw, "", _secret, _opts), do: {:error, :missing_signature_header}

  def verify(raw_body, signature_header, secret, opts)
      when is_binary(raw_body) and is_binary(signature_header) and is_binary(secret) do
    now = Keyword.get(opts, :now) || System.system_time(:second)
    tolerance = Keyword.get(opts, :tolerance_seconds, @default_tolerance_seconds)

    with {:ok, timestamp, v1_sigs} <- parse_header(signature_header),
         :ok <- check_freshness(timestamp, now, tolerance),
         :ok <- check_signature(raw_body, timestamp, v1_sigs, secret) do
      :ok
    end
  end

  defp parse_header(header) do
    parts =
      header
      |> String.split(",", trim: true)
      |> Enum.map(&String.split(&1, "=", parts: 2))
      |> Enum.flat_map(fn
        [k, v] -> [{String.trim(k), String.trim(v)}]
        _ -> []
      end)

    timestamp =
      Enum.find_value(parts, fn
        {"t", v} ->
          Integer.parse(v)
          |> then(fn
            {n, ""} -> n
            _ -> nil
          end)

        _ ->
          nil
      end)

    v1_sigs =
      parts
      |> Enum.filter(fn {k, _} -> k == "v1" end)
      |> Enum.map(fn {_, v} -> v end)

    cond do
      is_nil(timestamp) -> {:error, :missing_timestamp}
      v1_sigs == [] -> {:error, :missing_v1_signature}
      true -> {:ok, timestamp, v1_sigs}
    end
  end

  defp check_freshness(timestamp, now, tolerance) do
    if abs(now - timestamp) <= tolerance do
      :ok
    else
      {:error, :timestamp_outside_tolerance}
    end
  end

  defp check_signature(raw_body, timestamp, v1_sigs, secret) do
    payload = "#{timestamp}.#{raw_body}"
    expected = :crypto.mac(:hmac, :sha256, secret, payload) |> Base.encode16(case: :lower)

    if Enum.any?(v1_sigs, &constant_time_equal?(&1, expected)) do
      :ok
    else
      {:error, :signature_mismatch}
    end
  end

  # Constant-time string comparison. Prevents timing attacks on the
  # signature comparison — `==` short-circuits on the first differing
  # byte and leaks position information.
  defp constant_time_equal?(a, b) when byte_size(a) == byte_size(b) do
    :crypto.hash_equals(a, b)
  end

  defp constant_time_equal?(_, _), do: false
end
