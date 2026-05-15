defmodule GBrainWeb.Plugs.RemoteIp do
  @moduledoc """
  Replaces `conn.remote_ip` with the real client IP when running
  behind Fly's edge proxy. Without this plug, every request appears
  to come from Fly's proxy address — and any plug that reads
  `remote_ip` (notably our per-IP rate limiter) becomes useless.

  Fly's edge sets the `Fly-Client-IP` header on every inbound
  request, after stripping/overriding anything the client provided.
  We trust that header — but only when we're running on Fly. The
  trust signal is the presence of `:gbrain, :target` config, which
  is set in `runtime.exs` whenever `GBRAIN_TARGET` is present (i.e.,
  a deployed release). Locally — dev, test, plain `mix phx.server` —
  the header is ignored, even if someone manually sets it.

  Falls through gracefully on any malformed header value.

  Mount this in `lib/gbrain_web/endpoint.ex` **before** any plug
  that reads `conn.remote_ip` (Plug.Telemetry, our rate limiter,
  audit logging, etc.).
  """

  @behaviour Plug

  import Plug.Conn

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts) do
    if trusted_proxy?() do
      case get_req_header(conn, "fly-client-ip") do
        [value | _] -> apply_ip(conn, value)
        _ -> conn
      end
    else
      conn
    end
  end

  # Fly's edge proxy is the only entity allowed to stamp this header;
  # outside of a deployed Fly app we don't trust it. `:target` is set
  # in runtime.exs only when GBRAIN_TARGET is present.
  defp trusted_proxy? do
    target = Application.get_env(:gbrain, :target)
    is_binary(target) and target != ""
  end

  defp apply_ip(conn, value) do
    case value |> String.trim() |> parse_ip() do
      {:ok, ip} -> %{conn | remote_ip: ip}
      :error -> conn
    end
  end

  defp parse_ip(""), do: :error

  defp parse_ip(value) do
    case :inet.parse_address(String.to_charlist(value)) do
      {:ok, ip} -> {:ok, ip}
      {:error, _} -> :error
    end
  end
end
