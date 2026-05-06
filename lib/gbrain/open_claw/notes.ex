defmodule GBrain.OpenClaw.Notes do
  @moduledoc """
  HTTP client for a brain's in-container notes server.

  Each brain runtime ships with a small Node HTTP server (in the
  openclaw-to-gbrain-host plugin) that exposes the markdown notes
  Claw has written to disk. This module is the mothership-side
  client: list + read, both authenticated with a per-request JWT
  minted via `GBrain.OpenClaw.JWT`.

  Why HTTP and not openclaw-style WS-RPC: notes are file content,
  and HTTP is the canonical "fetch bytes by URL" transport — Range
  headers, ETags, content-type, streaming all become free. See the
  openclaw-workspace-surfaces plan for the full design rationale.

  Why JWT and not a static bearer: per-request TTL bounds the
  blast radius of a leaked token; the `req` claim binds the token
  to one specific (METHOD, PATH) so a leaked GET /notes/safe.md
  token can't be used for GET /notes/secrets.md.
  """

  alias GBrain.Brains
  alias GBrain.Brains.Brain
  alias GBrain.Brains.Machine
  alias GBrain.OpenClaw.JWT

  @notes_port 18_790
  @list_path "/notes"
  @list_default_limit 500

  @http_client_module Application.compile_env(
                        :gbrain,
                        :openclaw_notes_http_client,
                        GBrain.OpenClaw.Notes.ReqClient
                      )

  @doc """
  List the brain's notes. Returns `{:ok, [%{path:, bytes:, mtime:}, ...]}`.

  `mtime` is a `DateTime`. `path` is relative to the notes root —
  same shape `Brains.list_notes/1` already returns, so the
  LiveView doesn't change.
  """
  @spec list(Brain.t()) :: {:ok, [map()]} | {:error, term()}
  def list(%Brain{} = brain) do
    with {:ok, url} <- list_url(brain),
         {:ok, jwt} <- JWT.mint(brain, "GET", @list_path),
         {:ok, %{status: 200, body: body}} <-
           @http_client_module.get(url, jwt: jwt) do
      {:ok, parse_list(body)}
    else
      {:ok, %{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Read a single markdown note. `path` is the relative path returned
  by `list/1`. Refuses paths that contain `..`, start with `/`, or
  don't end in `.md` — same boundary `Brains.read_note/2` enforced
  in the exec implementation.

  Returns `{:ok, content_string}` on success.
  """
  @spec read(Brain.t(), String.t()) :: {:ok, String.t()} | {:error, term()}
  def read(%Brain{} = brain, path) when is_binary(path) do
    if safe_note_path?(path) do
      do_read(brain, path)
    else
      {:error, :unsafe_path}
    end
  end

  defp do_read(brain, path) do
    request_path = "/notes/" <> path

    with {:ok, base} <- base_url(brain),
         url = base <> request_path,
         {:ok, jwt} <- JWT.mint(brain, "GET", request_path),
         {:ok, %{status: 200, body: body}} <-
           @http_client_module.get(url, jwt: jwt) do
      {:ok, body}
    else
      {:ok, %{status: 404}} -> {:error, :not_found}
      {:ok, %{status: 401}} -> {:error, :unauthorized}
      {:ok, %{status: 403}} -> {:error, :forbidden}
      {:ok, %{status: status, body: body}} -> {:error, {:http_error, status, body}}
      {:error, _} = err -> err
    end
  end

  defp safe_note_path?(path) do
    String.ends_with?(path, ".md") and
      not String.starts_with?(path, "/") and
      not String.contains?(path, "..") and
      String.match?(path, ~r"^[A-Za-z0-9_./\-]+$")
  end

  defp list_url(brain) do
    with {:ok, base} <- base_url(brain) do
      {:ok, base <> @list_path <> "?limit=#{@list_default_limit}"}
    end
  end

  # Derive the brain's notes-server base URL from its WS endpoint_url.
  # The runtime image binds the notes HTTP server on a fixed port
  # (`@notes_port`) on every interface; we just swap the openclaw
  # gateway port for the notes port and the scheme from ws→http.
  defp base_url(%Brain{} = brain) do
    with {:ok, %Machine{endpoint_url: endpoint}} when is_binary(endpoint) <-
           Brains.endpoint(brain) do
      build_base_url(endpoint)
    end
  end

  defp build_base_url(endpoint) do
    case URI.parse(endpoint) do
      %URI{scheme: scheme, host: host} = uri when scheme in ["ws", "wss"] and is_binary(host) ->
        new_scheme = if scheme == "wss", do: "https", else: "http"

        new_uri = %URI{
          uri
          | scheme: new_scheme,
            port: @notes_port,
            path: nil,
            query: nil
        }

        {:ok, URI.to_string(new_uri)}

      _ ->
        {:error, {:bad_endpoint_url, endpoint}}
    end
  end

  defp parse_list(%{"notes" => notes}) when is_list(notes),
    do: Enum.map(notes, &normalize_entry/1)

  defp parse_list(_), do: []

  defp normalize_entry(%{"path" => path, "bytes" => bytes, "mtime" => mtime}) do
    %{
      path: path,
      bytes: bytes,
      mtime: parse_mtime(mtime)
    }
  end

  defp normalize_entry(_), do: nil

  defp parse_mtime(ms) when is_integer(ms) do
    case DateTime.from_unix(ms, :millisecond) do
      {:ok, dt} -> dt
      _ -> nil
    end
  end

  defp parse_mtime(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> dt
      _ -> nil
    end
  end

  defp parse_mtime(_), do: nil
end
