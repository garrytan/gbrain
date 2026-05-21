defmodule GBrain.Gates.Token do
  @moduledoc """
  Mint + verify short-lived JWTs that punch through a gate.

  ## What this is for

  Closed targets (staging, future canaries) wall anonymous traffic at
  the marketing scope. Operators + headless agents that need access
  for browser tests / smoke runs mint a token via
  `mix gbrain.gate.mint`, present it to the target, and get a signed
  cookie that grants them passage for the lifetime of the token.

  ## Security properties

  - **Signed** with a per-target `gate_secret` (HS256). Different
    targets can't share tokens.
  - **Bound to the host** via `aud`. A token minted for `gbrain.lol`
    can't be replayed against `gbrain.io`.
  - **Max-TTL is the GATE's policy, not the token's claim.** Even if
    a token is signed valid for 6h, a gate with `max_ttl_seconds: 1800`
    rejects it. This is the bounded-blast-radius property: a leaked
    secret can't be used to mint long-lived tokens against a strict
    gate.
  - **Expiry check is standard JWT** — `exp` must be in the future.

  ## Wire format

  Standard HS256 JWT with claims:

      {
        "aud": "gbrain.lol",      # host this token grants access to
        "iat": 1779230400,        # issued at (unix seconds)
        "exp": 1779231300,        # expires at (unix seconds)
        "label": "cypress-tests"  # operator note — what this is for
      }

  No `sub` (subject) — these tokens aren't tied to a user; they're a
  bearer pass for whatever browser is holding them.
  """

  use Joken.Config

  @impl true
  def token_config do
    # Skip Joken's built-in validators for the claims we don't need
    # (iss, sub, jti) and the one we validate ourselves (aud — checked
    # against the request host in `verify/2`, not a pre-baked value).
    # Joken still validates `exp` and `iat` automatically.
    default_claims(skip: [:aud, :iss, :sub, :jti])
  end

  @doc """
  Mint a token.

      iex> GBrain.Gates.Token.mint(audience: "gbrain.lol",
      ...>                          ttl_seconds: 900,
      ...>                          label: "cypress-tests",
      ...>                          secret: "…")
      {:ok, "eyJhbGciOi…"}

  Options:

    * `:audience` (required) — the host this token grants access to
      (e.g. `"gbrain.lol"`). The verifier checks request host matches.
    * `:ttl_seconds` (required) — lifetime in seconds. The verifier's
      `max_ttl_seconds` policy is the upper bound — if you ask for a
      longer TTL than the gate accepts, your token will be rejected
      even though it's signed valid.
    * `:label` (required) — short operator note (e.g. `"cypress-tests"`).
      Lands in the audit log when the token is used.
    * `:secret` (optional) — override the configured secret. Tests
      pass this directly; production reads from
      `Application.get_env(:gbrain, :gate_secret)`.
  """
  @spec mint(keyword()) :: {:ok, String.t()} | {:error, term()}
  def mint(opts) do
    audience = Keyword.fetch!(opts, :audience)
    ttl_seconds = Keyword.fetch!(opts, :ttl_seconds)
    label = Keyword.fetch!(opts, :label)
    secret = Keyword.get(opts, :secret) || configured_secret()

    cond do
      not is_binary(audience) or audience == "" ->
        {:error, :audience_required}

      not is_binary(label) or label == "" ->
        {:error, :label_required}

      not (is_integer(ttl_seconds) and ttl_seconds > 0) ->
        {:error, :ttl_must_be_positive}

      is_nil(secret) ->
        {:error, :no_gate_secret_configured}

      true ->
        # `:now` is a test seam — production callers omit it and we use
        # System.system_time/1. Tests pass a past `now` to build an
        # already-expired token without sleeping.
        now = Keyword.get(opts, :now, System.system_time(:second))

        claims = %{
          "aud" => audience,
          "iat" => now,
          "exp" => now + ttl_seconds,
          "label" => label
        }

        case generate_and_sign(claims, signer(secret)) do
          {:ok, jwt, _claims} -> {:ok, jwt}
          {:error, reason} -> {:error, reason}
        end
    end
  end

  @doc """
  Verify a token presented at a gate.

      iex> GBrain.Gates.Token.verify(jwt,
      ...>   audience: "gbrain.lol",
      ...>   max_ttl_seconds: 1800)
      {:ok, %{"aud" => "gbrain.lol", "label" => "cypress-tests", ...}}

  Verification ladder (each step must pass):

    1. Signature valid against the configured `gate_secret`.
    2. `aud` exactly matches `:audience` (case-sensitive).
    3. `exp > now` (standard JWT expiry).
    4. `exp - iat <= :max_ttl_seconds` — the GATE's policy. A token
       claiming a 6h lifetime presented to a 30m gate is rejected
       here even though steps 1-3 passed.

  Returns `{:ok, claims}` on success or `{:error, reason}` where
  `reason` is one of:

      :no_gate_secret_configured  # gate_secret missing from app env
      :missing_claim_aud          # token has no aud
      :audience_mismatch          # aud != requested audience
      :missing_claim_iat          # token has no iat
      :ttl_exceeds_policy         # exp - iat > max_ttl_seconds
      :expired                    # exp <= now (also any joken signal_error)
      :invalid_signature          # any other verify failure
  """
  @spec verify(String.t(), keyword()) :: {:ok, map()} | {:error, atom()}
  def verify(jwt, opts) when is_binary(jwt) do
    audience = Keyword.fetch!(opts, :audience)
    max_ttl = Keyword.fetch!(opts, :max_ttl_seconds)
    secret = Keyword.get(opts, :secret) || configured_secret()

    if is_nil(secret) do
      {:error, :no_gate_secret_configured}
    else
      with {:ok, claims} <- verify_and_validate(jwt, signer(secret)),
           :ok <- check_audience(claims, audience),
           :ok <- check_ttl_policy(claims, max_ttl) do
        {:ok, claims}
      else
        # Joken signals expired tokens via a claim-validation tuple
        # naming the `exp` field; everything else (bad signature,
        # malformed JWT, etc.) we collapse to `:invalid_signature`
        # so callers don't have to dispatch on Joken internals.
        {:error, [message: _, claim: "exp", claim_val: _]} ->
          {:error, :expired}

        {:error, :signature_error} ->
          {:error, :invalid_signature}

        {:error, :token_malformed} ->
          {:error, :invalid_signature}

        {:error, reason} when reason in [:audience_mismatch, :ttl_exceeds_policy] ->
          {:error, reason}

        {:error, reason} when reason in [:missing_claim_aud, :missing_claim_iat] ->
          {:error, reason}

        {:error, _other} ->
          {:error, :invalid_signature}
      end
    end
  end

  def verify(_not_a_string, _opts), do: {:error, :not_a_string}

  defp check_audience(%{"aud" => aud}, expected) when aud == expected, do: :ok
  defp check_audience(%{"aud" => _}, _), do: {:error, :audience_mismatch}
  defp check_audience(_, _), do: {:error, :missing_claim_aud}

  defp check_ttl_policy(%{"iat" => iat, "exp" => exp}, max_ttl)
       when is_integer(iat) and is_integer(exp) do
    if exp - iat <= max_ttl, do: :ok, else: {:error, :ttl_exceeds_policy}
  end

  defp check_ttl_policy(_, _), do: {:error, :missing_claim_iat}

  defp signer(secret), do: Joken.Signer.create("HS256", secret)

  defp configured_secret do
    Application.get_env(:gbrain, :gate_secret)
  end
end
