defmodule GBrain.Harnesses.OpenClaw.JWT do
  @moduledoc """
  Per-request JWT for the mothership ↔ brain HTTP path.

  When the mothership wants to fetch a brain's notes (or any future
  HTTP-shaped resource served by the JS plugin's in-container web
  server), it mints a short-lived JWT signed with the brain's
  shared secret (`openclaw_credentials.auth_token`), attaches it as
  `Authorization: Bearer <jwt>`, and the plugin verifies it.

  Why JWT, not a static bearer:
    * **TTL bounds the blast radius of a leak.** A token captured
      in a log or a stack trace expires within `~ttl_seconds` (60s
      default) — vs. a static bearer which is forever-valid.
    * **Audience binds the token to one brain.** A token minted for
      brain 5 can't be replayed against brain 7's server.
    * **Request-binding hardens against replay.** The `req` claim
      is `"<METHOD> <PATH>"`, so a leaked GET /notes/safe.md token
      can't be reused for GET /notes/secrets.md.

  Algorithm is pinned to **HS256** at both signer and verifier —
  defends against the well-known JWT footguns (`alg: none`,
  RSA-key-as-HMAC-secret). The library handles signature checks +
  expiration as long as we don't reach for low-level "decode without
  verifying" methods.

  See the openclaw-workspace-surfaces plan for the full design:
  `docs/plans/openclaw-workspace-surfaces.md`.
  """

  alias GBrain.AgentControl
  alias GBrain.Harnesses.Harness

  @default_ttl_seconds 60
  @issuer "gbrain-mothership"

  @doc """
  Mint a JWT for an HTTP call from the mothership to a brain's
  in-container server.

      iex> GBrain.Harnesses.OpenClaw.JWT.mint(harness, "GET", "/gbrain/notes/foo.md")
      {:ok, "eyJhbGciOi..."}

  Options:
    * `:ttl_seconds` — TTL window in seconds. Default 60.
    * `:user_id` — sets the `sub` claim (audit trail). Default `nil`.
    * `:now` — override the clock for tests (DateTime). Default `DateTime.utc_now()`.

  Errors mirror `GBrain.AgentControl.auth_token/1`:
  `{:error, :no_credentials}` when the brain hasn't been paired.
  """
  @spec mint(Harness.t(), String.t(), String.t(), keyword()) ::
          {:ok, String.t()} | {:error, term()}
  def mint(%Harness{} = harness, method, path, opts \\ [])
      when is_binary(method) and is_binary(path) do
    ttl = Keyword.get(opts, :ttl_seconds, @default_ttl_seconds)
    user_id = Keyword.get(opts, :user_id)
    now = Keyword.get(opts, :now, DateTime.utc_now())

    with {:ok, secret} <- AgentControl.auth_token(harness) do
      now_unix = DateTime.to_unix(now)

      claims = %{
        "iss" => @issuer,
        "aud" => "brain:#{harness.id}",
        "sub" => sub(user_id),
        "iat" => now_unix,
        "exp" => now_unix + ttl,
        "req" => "#{method} #{path}"
      }

      signer = Joken.Signer.create("HS256", secret)

      case Joken.encode_and_sign(claims, signer) do
        {:ok, token, _claims} -> {:ok, token}
        {:error, reason} -> {:error, {:jwt_sign_failed, reason}}
      end
    end
  end

  @doc """
  Verify a JWT against the brain's shared secret. The plugin uses
  `jsonwebtoken` directly inside the Claw container, but this
  function exists for tests + occasional Elixir-side verification
  (e.g., a future debug endpoint).

  `expected_method` and `expected_path` enforce the request-binding:
  a token minted for one (METHOD, PATH) pair can't be replayed
  against a different one.

  Returns `{:ok, claims}` on success, `{:error, reason}` otherwise.
  Reasons include `:expired`, `:bad_audience`, `:bad_request`,
  `{:bad_algorithm, alg}`, `{:invalid_signature, _}`, etc.
  """
  @spec verify(Harness.t(), String.t(), String.t(), String.t()) ::
          {:ok, map()} | {:error, term()}
  def verify(%Harness{} = harness, token, expected_method, expected_path)
      when is_binary(token) and is_binary(expected_method) and is_binary(expected_path) do
    with {:ok, secret} <- AgentControl.auth_token(harness) do
      signer = Joken.Signer.create("HS256", secret)
      expected_aud = "brain:#{harness.id}"
      expected_req = "#{expected_method} #{expected_path}"

      case Joken.verify_and_validate(default_token_config(), token, signer) do
        {:ok, %{"aud" => ^expected_aud, "req" => ^expected_req} = claims} ->
          {:ok, claims}

        {:ok, %{"aud" => aud}} when aud != expected_aud ->
          {:error, :bad_audience}

        {:ok, _claims} ->
          {:error, :bad_request}

        {:error, reason} ->
          if expired_error?(reason) do
            {:error, :expired}
          else
            {:error, {:invalid_token, reason}}
          end
      end
    end
  end

  defp expired_error?(reason) when is_list(reason) do
    Enum.any?(reason, fn
      {:claim, "exp"} -> true
      _ -> false
    end)
  end

  defp expired_error?(_), do: false

  defp sub(nil), do: "system"
  defp sub(user_id) when is_integer(user_id), do: "user:#{user_id}"

  defp default_token_config do
    Joken.Config.default_claims(skip: [:aud, :iss, :jti, :nbf])
  end
end
