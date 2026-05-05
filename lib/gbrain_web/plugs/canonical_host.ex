defmodule GBrainWeb.Plugs.CanonicalHost do
  @moduledoc """
  301 to the canonical host when the request comes in on any other
  host header. Configured via `Application.get_env(:gbrain,
  :canonical_host)`. When that's `nil` or empty, the plug is a
  no-op (dev/test).

  This funnels:
    * `gbrain-production.fly.dev/...` → `https://gbrain.io/...`
    * `www.gbrain.io/...` → `https://gbrain.io/...`
    * any future custom hostname pointing at the production app
      that isn't the configured canonical → canonical

  Staging keeps `PHX_HOST=gbrain-staging.fly.dev` and (so far) no
  separate canonical_host config, so its requests already match the
  canonical and pass through.

  Path + query string + scheme (always https on redirect) are
  preserved.

  ## Method handling

  We redirect with **301** for `GET` and `HEAD`; everything else we
  just halt with 308 (the modern method-preserving permanent
  redirect). Browsers caching a `301` from a `POST` historically
  rewrite the next request to `GET`, which silently drops body
  payload — wrong for any kind of webhook or form submission. 308
  preserves the method, leaving the caller to decide what to do.
  """

  import Plug.Conn

  @behaviour Plug

  @impl true
  def init(opts) do
    opts
  end

  @impl true
  def call(conn, _opts) do
    case canonical_host() do
      nil -> conn
      "" -> conn
      canonical when canonical == conn.host -> conn
      canonical -> redirect_to_canonical(conn, canonical)
    end
  end

  defp canonical_host do
    Application.get_env(:gbrain, :canonical_host)
  end

  defp redirect_to_canonical(conn, canonical) do
    location = "https://" <> canonical <> request_uri(conn)

    status =
      case conn.method do
        m when m in ~w(GET HEAD) -> 301
        _ -> 308
      end

    conn
    |> put_resp_header("location", location)
    |> put_resp_content_type("text/plain")
    |> send_resp(status, "Moved to #{location}\n")
    |> halt()
  end

  defp request_uri(conn) do
    case conn.query_string do
      "" -> conn.request_path
      qs -> conn.request_path <> "?" <> qs
    end
  end
end
