defmodule GBrainWeb.Plugs.InferenceRateLimit do
  @moduledoc """
  Per-token request-rate cap on the `/inference/*` proxy. Returns
  429 + `Retry-After` when a presented token blows past
  `limit` requests in `window` seconds.

  ## Why this is separate from the spend-based gates in `InferenceProxy`

  `InferenceProxy` already enforces two defenses, both spend-based:

    * `Inference.shutoff?/1` — platform shutoff (e.g. fraud / abuse
      flag) sends 429.
    * `check_cap/6` — allowance + customer-credits check.

  Both protect the *wallet*. Neither protects the *infrastructure*.
  A buggy or hostile tenant could hammer the proxy thousands of
  requests per second until they cross their cap, burning DB writes,
  proxy CPU, and upstream provider quota along the way. This plug
  closes that gap by stopping the storm at the door.

  ## Keying

  The bucket key is the presented token (`x-api-key` or
  `Authorization: Bearer`). Falls back to the remote IP when no
  token is present so anonymous hammering also has a ceiling — the
  proxy will 401 the request downstream anyway, but unbounded retries
  shouldn't be free.

  Per-token (not per-IP) is the right key here because all tenant
  runtime traffic egresses through Fly's shared IPs; IP-based limits
  would either disappear under NAT or unfairly couple tenants.

  ## Tradeoffs the spec doesn't pick

    * **Token format isn't validated** before rate-limiting. An
      attacker spamming with garbage tokens flood-fills the ETS
      table with junk keys, but the table is swept every 60s by
      `GBrain.RateLimit`'s cleanup so the bloat is bounded. The
      alternative (validate first, rate-limit second) opens a DoS
      where invalid-token traffic costs full Postgres lookups.
    * **No SDK-shaped error body.** Anthropic and OpenAI SDKs both
      respect `Retry-After` and treat any 429 as throttled, so a
      plain `"Too Many Requests"` body is fine.

  ## Disabling in tests

  Mirrors `GBrainWeb.Plugs.RateLimit`. Set `:rate_limit_enabled` to
  `false` (default in `config/test.exs`) to no-op; flip to `true`
  in a specific test to exercise the limiter directly.
  """

  import Plug.Conn

  require Logger

  alias GBrain.RateLimit

  @bucket :inference

  def init(opts) do
    %{
      limit: Keyword.fetch!(opts, :limit),
      window: Keyword.fetch!(opts, :window)
    }
  end

  def call(conn, %{limit: limit, window: window}) do
    if enabled?() do
      enforce(conn, limit, window)
    else
      conn
    end
  end

  defp enforce(conn, limit, window) do
    key = key(conn)

    case RateLimit.check(@bucket, key, limit, window) do
      :ok ->
        conn

      {:error, {:rate_limited, retry_after}} ->
        :telemetry.execute(
          [:gbrain, :rate_limit, :exceeded],
          %{retry_after: retry_after},
          %{bucket: @bucket, path: conn.request_path}
        )

        # Logger.warning, not Logger.error: a 429 is expected
        # backpressure, not a system fault. Sentry's LoggerHandler
        # is wired at :error+, so this lands in logs (Fly + grep)
        # without firing a Sentry event per hit. If sustained
        # throttling becomes actionable we'll add aggregated
        # alerting via a telemetry-handler-into-Sentry hop rather
        # than flipping this level — single-event Sentry noise on
        # an expected response shape is the wrong dial to turn.
        #
        # `key_kind` reflects whether the bucket was per-token or
        # per-IP; the actual token value never goes to the log, so
        # this is safe to grep without exposing tenant bearers.
        # Fields go in the message itself, not metadata: the default
        # Logger formatter only carries `request_id` through to Fly
        # logs, so anything we want greppable has to be in the line
        # body. Token values still never appear here — only the
        # bucket key shape (token vs ip).
        Logger.warning(
          "inference rate-limit hit " <>
            "key_kind=#{key_kind(key)} " <>
            "path=#{conn.request_path} " <>
            "retry_after=#{retry_after}"
        )

        conn
        |> put_resp_header("retry-after", Integer.to_string(retry_after))
        |> send_resp(429, "Too Many Requests")
        |> halt()
    end
  end

  defp key_kind("token:" <> _), do: :token
  defp key_kind("ip:" <> _), do: :ip

  defp key(conn) do
    case extract_token(conn) do
      nil -> "ip:" <> ip_string(conn)
      token -> "token:" <> token
    end
  end

  defp extract_token(conn) do
    first_header(conn, "x-api-key") || bearer(conn)
  end

  defp first_header(conn, name) do
    case get_req_header(conn, name) do
      [value | _] ->
        case String.trim(value) do
          "" -> nil
          trimmed -> trimmed
        end

      _ ->
        nil
    end
  end

  # RFC 6750 §2.1 — the "Bearer" scheme is case-insensitive. Mirror the
  # exact extraction logic InferenceProxy uses so a request that the
  # proxy would have keyed off a bearer token doesn't suddenly bucket
  # by IP here.
  defp bearer(conn) do
    with [value | _] <- get_req_header(conn, "authorization"),
         [scheme, token] <- String.split(value, " ", parts: 2),
         true <- String.downcase(scheme) == "bearer",
         trimmed when trimmed != "" <- String.trim(token) do
      trimmed
    else
      _ -> nil
    end
  end

  defp ip_string(%Plug.Conn{remote_ip: ip}) do
    ip |> :inet.ntoa() |> to_string()
  end

  defp enabled?, do: Application.get_env(:gbrain, :rate_limit_enabled, true)
end
