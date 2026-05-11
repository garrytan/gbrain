defmodule GBrainWeb.CacheBodyReader do
  @moduledoc """
  Custom `body_reader` for `Plug.Parsers` that caches the raw request
  body on a narrow allowlist of paths (`/inference/*`). The inference
  proxy forwards the original JSON bytes to the upstream provider —
  re-encoding `body_params` would mean an unnecessary parse + serialize
  in the hot path (and any future provider that does byte-comparison
  caching would break).

  `Plug.Parsers` still parses the body normally; we just snapshot the
  bytes on the way through.

  Read the assembled body with `read_raw_body!/1` — it pops the
  cached iolist off `conn.assigns` and returns a binary.
  """

  alias Plug.Conn

  @cached_paths ["/inference/"]

  @doc false
  def read_body(conn, opts) do
    {state, body, conn} = Conn.read_body(conn, opts)
    conn = maybe_cache(conn, body)
    {state, body, conn}
  end

  defp maybe_cache(%Conn{request_path: path} = conn, chunk) do
    if Enum.any?(@cached_paths, &String.starts_with?(path, &1)) do
      Conn.assign(conn, :raw_body_chunks, [chunk | conn.assigns[:raw_body_chunks] || []])
    else
      conn
    end
  end

  @doc """
  Return the raw body bytes as a single binary, or nil if no cache
  was captured (i.e., the request didn't go through `Plug.Parsers`,
  or the path isn't on the allowlist).
  """
  @spec read_raw_body(Conn.t()) :: binary() | nil
  def read_raw_body(%Conn{assigns: %{raw_body_chunks: chunks}}) when is_list(chunks) do
    chunks
    |> Enum.reverse()
    |> IO.iodata_to_binary()
  end

  def read_raw_body(_), do: nil
end
