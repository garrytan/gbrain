defmodule GBrain.Harnesses.OpenClaw.Notes do
  @moduledoc """
  HTTP client for a brain's in-container notes server.

  Each brain runtime ships with a small Node HTTP server (in the
  openclaw-to-gbrain-host plugin) that exposes the markdown notes
  Claw has written to disk. This module is the mothership-side
  client: list + read, both authenticated with a per-request JWT
  minted via `GBrain.Harnesses.OpenClaw.JWT`.

  Why HTTP and not openclaw-style WS-RPC: notes are file content,
  and HTTP is the canonical "fetch bytes by URL" transport — Range
  headers, ETags, content-type, streaming all become free. See the
  openclaw-workspace-surfaces plan for the full design rationale.

  Why JWT and not a static bearer: per-request TTL bounds the
  blast radius of a leaked token; the `req` claim binds the token
  to one specific (METHOD, PATH) so a leaked GET /notes/safe.md
  token can't be used for GET /notes/secrets.md.
  """

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.JWT

  @list_path "/gbrain/notes"
  @list_default_limit 500

  # The openclaw-to-gbrain-host plugin's HTTP listener. Owned by this
  # module — `Machines` is platform-agnostic and doesn't know which
  # plugin listens on which port. Adapters map this internal port to
  # a reachable host:port via `Machines.endpoint/2`.
  @notes_port 18_790

  # Resolved at call time (not compile time) so tests can swap in a
  # stub client that returns canned responses without recompiling.
  # The Application.get_env lookup is an ETS read — negligible
  # overhead per call vs. the HTTP itself.
  defp http_client do
    Application.get_env(:gbrain, :openclaw_notes_http_client, GBrain.Harnesses.OpenClaw.Notes.ReqClient)
  end

  @doc """
  List the brain's notes. Returns `{:ok, [%{path:, bytes:, mtime:}, ...]}`.

  `mtime` is a `DateTime`. `path` is relative to the notes root —
  same shape `Harnesses.list_notes/1` already returns, so the
  LiveView doesn't change.
  """
  @spec list(Harness.t()) :: {:ok, [map()]} | {:error, term()}
  def list(%Harness{} = harness) do
    with {:ok, _machine} <- Machines.endpoint(harness),
         {:ok, jwt} <- JWT.mint(harness, "GET", @list_path),
         {:ok, url} <- list_url(harness),
         {:ok, %{status: 200, body: body}} <-
           http_client().get(url, jwt: jwt) do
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
  don't end in `.md` — same boundary `Harnesses.read_note/2` enforced
  in the exec implementation.

  Returns `{:ok, content_string}` on success.
  """
  @spec read(Harness.t(), String.t()) :: {:ok, String.t()} | {:error, term()}
  def read(%Harness{} = harness, path) when is_binary(path) do
    if safe_note_path?(path) do
      do_read(harness, path)
    else
      {:error, :unsafe_path}
    end
  end

  defp do_read(harness, path) do
    request_path = "/gbrain/notes/" <> path

    with {:ok, _machine} <- Machines.endpoint(harness),
         {:ok, jwt} <- JWT.mint(harness, "GET", request_path),
         {:ok, base} <- base_url(harness),
         url = base <> request_path,
         {:ok, %{status: 200, body: body}} <-
           http_client().get(url, jwt: jwt) do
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

  defp list_url(harness) do
    with {:ok, base} <- base_url(harness) do
      {:ok, base <> @list_path <> "?limit=#{@list_default_limit}"}
    end
  end

  # The brain's notes-server base URL. The adapter computes the
  # host:port (Docker host-port-map, Fly direct 6PN port). Scheme is
  # always plain HTTP — the notes plugin uses `http.createServer`, no
  # TLS in the listener. On Fly we cross 6PN (inter-tenant private
  # network, unencrypted by design); on Docker we cross loopback.
  defp base_url(%Harness{} = harness) do
    with {:ok, %Machine{} = machine} <- Machines.endpoint(harness),
         {:ok, %{host: host, port: port}} <- Machines.endpoint(machine, @notes_port) do
      {:ok, "http://#{host}:#{port}"}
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

  defp parse_mtime(ms) when is_number(ms) do
    case DateTime.from_unix(trunc(ms), :millisecond) do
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
