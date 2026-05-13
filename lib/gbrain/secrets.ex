defmodule GBrain.Secrets do
  @moduledoc """
  Runtime detection + reaction for "a real secret showed up where it
  shouldn't have." Defense in depth on top of the static guardrails
  (the `GBrain.Machines.@tenant_env_allowlist`, the inference proxy
  contract). The static layer prevents the leak; this layer is the
  smoke detector for when something the static layer didn't
  anticipate happens anyway.

  Two responsibilities today, both stateless:

  1. **Pattern library.** `@patterns` enumerates the regex + kind tag
     for every credential shape we hold (Anthropic, OpenAI, Fly, Stripe,
     Google OAuth). `scan/1` runs the bundle against a string and
     returns the matches.

  2. **Boot env check.** `check_boot_env!/0` scans `System.get_env()`
     and raises if any high-stakes pattern appears in a var that isn't
     on the "expected at boot, then we'll delete it" allow-list. Called
     from `GBrain.Application.start/2`.

  3. **`drop_boot_secrets/0`.** After `config/runtime.exs` has read
     auto-injected secrets (FLY_ACCESS_TOKEN, CREDENTIALS_KEY, ...) into
     `Application` config, this clears them from `System.get_env` so
     child processes don't inherit them and `/proc/<pid>/environ`
     doesn't show them.

  The logger fire-alarm (which scans every Logger emission for these
  same patterns) lives in `GBrain.Secrets.LoggerAlarm` — separate
  module so the handler API surface stays small.
  """

  # Regex + kind for every secret we don't want to see in the wrong
  # place. Patterns are intentionally tight (anchored prefixes + length
  # floors) to avoid false positives. If a vendor changes shape, the
  # CI test in test/gbrain/secrets_test.exs will fail loudly — that's
  # the signal to update both ends.
  @patterns [
    # Anthropic API key. Real shape: sk-ant-api03-… or sk-ant-…
    {~r/\bsk-ant-[A-Za-z0-9_-]{20,}/, :anthropic},
    # OpenAI project key. Real shape: sk-proj-…
    {~r/\bsk-proj-[A-Za-z0-9_-]{20,}/, :openai_project},
    # Fly macaroon. Real shape: FlyV1 fm2_…
    {~r/\bFlyV1 fm2_[A-Za-z0-9_=\/+-]{40,}/, :fly_macaroon},
    # Stripe secret keys (live + test). Real shape: sk_live_… / sk_test_…
    {~r/\bsk_(?:live|test)_[A-Za-z0-9]{24,}/, :stripe_secret},
    # Stripe restricted keys.
    {~r/\brk_(?:live|test)_[A-Za-z0-9]{24,}/, :stripe_restricted},
    # Google OAuth client secret. Real shape: GOCSPX-…
    {~r/\bGOCSPX-[A-Za-z0-9_-]{20,}/, :google_oauth_secret}
  ]

  @typedoc "What kind of secret we caught."
  @type kind ::
          :anthropic
          | :openai_project
          | :fly_macaroon
          | :stripe_secret
          | :stripe_restricted
          | :google_oauth_secret

  @doc """
  Return the canonical pattern bundle (regex + kind tag for each
  credential shape we recognize). Public so tests + the logger alarm
  share the same source of truth.
  """
  @spec patterns() :: [{Regex.t(), kind()}]
  def patterns, do: @patterns

  @doc """
  Scan `text` against every known pattern. Returns the list of kinds
  that matched (empty list = nothing detected). One kind appears at
  most once even if multiple matches occur.
  """
  @spec scan(String.t() | iodata()) :: [kind()]
  def scan(text) when is_binary(text) do
    Enum.flat_map(@patterns, fn {re, kind} ->
      if Regex.match?(re, text), do: [kind], else: []
    end)
  end

  def scan(iodata), do: iodata |> IO.iodata_to_binary() |> scan()

  @doc """
  Replace any substring matching one of `@patterns` with `[REDACTED:<kind>]`.
  Used at egress boundaries — response bodies forwarded to tenants,
  Logger.warning strings on proxy error paths — where we'd rather emit
  a placeholder than leak the key string itself if a provider ever
  embeds it in their response/error shape.

  Idempotent on already-redacted strings (the placeholders don't match
  any pattern).
  """
  @spec redact(String.t() | iodata()) :: String.t()
  def redact(text) when is_binary(text) do
    Enum.reduce(@patterns, text, fn {re, kind}, acc ->
      Regex.replace(re, acc, "[REDACTED:#{kind}]")
    end)
  end

  def redact(iodata), do: iodata |> IO.iodata_to_binary() |> redact()

  # Vars Fly auto-injects (or we set externally) that legitimately
  # carry a high-stakes secret at boot. After runtime.exs has read them
  # into Application config, `drop_boot_secrets/0` clears them — these
  # are the names we expect to see *before* that hand-off.
  @boot_carriers ~w(
    FLY_ACCESS_TOKEN
    FLY_API_TOKEN
    CREDENTIALS_KEY
    GBRAIN_TARGET_KEY
    ANTHROPIC_API_KEY
    OPENAI_API_KEY
  )

  @doc """
  Vars `drop_boot_secrets/0` clears after boot.
  """
  @spec boot_carriers() :: [String.t()]
  def boot_carriers, do: @boot_carriers

  @doc """
  Scan `System.get_env/0` for secret-shaped values. Returns
  `{:ok, :clean}` if every match lives in a `@boot_carriers` slot (the
  legitimate transient locations), `{:error, [{var, kind}, ...]}` if
  any high-stakes value appears anywhere else.

  Called from `GBrain.Application.start/2`. Raises on any unexpected
  finding so the mothership refuses to boot in a leaky state.
  """
  @spec check_boot_env!() :: :ok
  def check_boot_env! do
    leaks =
      System.get_env()
      |> Enum.flat_map(fn {var, value} ->
        case scan(value) do
          [] ->
            []

          [_ | _] = kinds ->
            if expected?(var, kinds), do: [], else: Enum.map(kinds, &{var, &1})
        end
      end)

    case leaks do
      [] ->
        :ok

      [_ | _] = found ->
        formatted =
          Enum.map(found, fn {var, kind} -> "  - #{var} carries a #{kind} key" end)
          |> Enum.join("\n")

        raise """
        GBrain.Secrets boot check: high-stakes secret(s) found in OS env outside
        the @boot_carriers set:

        #{formatted}

        Real provider/platform keys must live in Application config (read once
        from the encrypted bag), never in System env where child processes inherit
        them. If a new boot carrier is legitimate, add it to
        GBrain.Secrets.@boot_carriers.
        """
    end
  end

  # FLY_ACCESS_TOKEN / FLY_API_TOKEN slots may carry :fly_macaroon at
  # boot. So do the per-target `<UPPER_TARGET>_FLY_ACCESS_TOKEN`
  # variants set by .envrc for local dev (STAGING_FLY_ACCESS_TOKEN,
  # PRODUCTION_FLY_ACCESS_TOKEN, etc. — see CLAUDE.md "Operating
  # remote targets"). CREDENTIALS_KEY / GBRAIN_TARGET_KEY are
  # base64-encoded 256-bit Cloak keys — they don't match any of our
  # @patterns by design, so they pass `scan/1` trivially. We still
  # keep them in @boot_carriers so `drop_boot_secrets/0` clears them.
  defp expected?("FLY_ACCESS_TOKEN", kinds), do: kinds == [:fly_macaroon]
  defp expected?("FLY_API_TOKEN", kinds), do: kinds == [:fly_macaroon]
  defp expected?("ANTHROPIC_API_KEY", kinds), do: kinds == [:anthropic]
  defp expected?("OPENAI_API_KEY", kinds), do: kinds == [:openai_project]

  defp expected?(var, kinds) when is_binary(var) do
    String.ends_with?(var, "_FLY_ACCESS_TOKEN") and kinds == [:fly_macaroon]
  end

  defp expected?(_var, _kinds), do: false

  @doc """
  After `config/runtime.exs` has read auto-injected secrets into
  Application config, clear them from `System.get_env` so child
  processes can't inherit and `/proc/<pid>/environ` doesn't display
  them. Idempotent (delete_env on a missing var is a no-op).
  """
  @spec drop_boot_secrets() :: :ok
  def drop_boot_secrets do
    Enum.each(@boot_carriers, &System.delete_env/1)
    :ok
  end
end
