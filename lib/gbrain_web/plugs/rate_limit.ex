defmodule GBrainWeb.Plugs.RateLimit do
  @moduledoc """
  Per-IP rate limiter for public-facing surfaces. Mounted via a
  pipeline (e.g. `:public_throttle`, `:auth_throttle`); scopes opt
  in by adding the pipeline to `pipe_through`.

  Returns 429 with `Retry-After` (seconds) when over limit. The body
  is intentionally generic so a probe can't distinguish "over limit"
  from "endpoint exists" beyond the status code.

  The bucket name is shared across routes that should pool counters
  — e.g. a single attacker hammering `/`, `/home`, and `/branding`
  all hit the `:public` bucket and share the per-IP limit. That's
  the point: the protection is "this IP is doing too much," not
  "this IP is hitting this specific path too much."
  """

  import Plug.Conn

  alias GBrain.RateLimit

  def init(opts) do
    %{
      bucket: Keyword.fetch!(opts, :bucket),
      limit: Keyword.fetch!(opts, :limit),
      window: Keyword.fetch!(opts, :window)
    }
  end

  def call(conn, %{bucket: bucket, limit: limit, window: window}) do
    if enabled?() do
      enforce(conn, bucket, limit, window)
    else
      conn
    end
  end

  defp enforce(conn, bucket, limit, window) do
    case RateLimit.check(bucket, ip_id(conn), limit, window) do
      :ok ->
        conn

      {:error, {:rate_limited, retry_after}} ->
        :telemetry.execute(
          [:gbrain, :rate_limit, :exceeded],
          %{retry_after: retry_after},
          %{bucket: bucket, ip: ip_id(conn), path: conn.request_path}
        )

        conn
        |> put_resp_header("retry-after", Integer.to_string(retry_after))
        |> send_resp(429, "Too Many Requests")
        |> halt()
    end
  end

  # Off in test env — every test request is 127.0.0.1, so realistic
  # bursts inside a single test would trip the bucket and obscure
  # the actual assertion. Set `:rate_limit_enabled` to true in a
  # specific test to exercise the limiter directly.
  defp enabled?, do: Application.get_env(:gbrain, :rate_limit_enabled, true)

  # `conn.remote_ip` is what Plug.Conn populates from the socket peer.
  # Behind a proxy that's the proxy's address — Phoenix handles X-
  # Forwarded-For via Plug.RewriteOn / endpoint config; we just trust
  # whatever conn.remote_ip says it is.
  defp ip_id(%Plug.Conn{remote_ip: ip}) do
    ip |> :inet.ntoa() |> to_string()
  end
end
