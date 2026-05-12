defmodule GBrainWeb.CacheBodyReader do
  @moduledoc """
  Custom `body_reader` for `Plug.Parsers` that caches the raw request
  body for proxy routes that forward the bytes upstream unchanged:

    - `/inference/*` — the inference proxy (Anthropic/OpenAI)
    - `/brains/:id/mcp` — the Memory MCP proxy (Streamable HTTP)
    - `/brains/:id/messages` — the Memory MCP proxy (legacy SSE
      `POST /messages` half)

  Both forward the original JSON bytes verbatim. Re-encoding from
  `body_params` would mean an unnecessary parse + serialize in the hot
  path, change byte-for-byte fidelity, and break any future provider
  that does request signing or byte-comparison caching.

  `Plug.Parsers` still parses the body normally; we just snapshot the
  bytes on the way through.

  Read the assembled body with `read_raw_body/1` — it returns a binary,
  or nil if the request wasn't on the allowlist.
  """

  alias Plug.Conn

  @doc false
  # Plug.Conn.read_body/2 returns {:ok, body, conn} | {:more, body, conn}
  # | {:error, reason} — the error case is a 2-tuple, NOT 3. We have
  # to pattern-match each shape; an `{state, body, conn} = ...` would
  # crash on an HTTP error or client disconnect.
  def read_body(conn, opts) do
    case Conn.read_body(conn, opts) do
      {:ok, body, conn} -> {:ok, body, maybe_cache(conn, body)}
      {:more, body, conn} -> {:more, body, maybe_cache(conn, body)}
      {:error, _} = err -> err
    end
  end

  defp maybe_cache(%Conn{request_path: path} = conn, chunk) do
    if cached?(path) do
      existing = conn.assigns[:raw_body_chunks] || []
      Conn.assign(conn, :raw_body_chunks, [chunk | existing])
    else
      conn
    end
  end

  defp cached?(path) do
    String.starts_with?(path, "/inference/") or
      (String.starts_with?(path, "/brains/") and
         (String.ends_with?(path, "/mcp") or String.ends_with?(path, "/messages")))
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
