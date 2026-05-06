defmodule GBrain.OpenClaw.Notes.StubClient do
  @moduledoc """
  Cross-process stub for `GBrain.OpenClaw.Notes`'s HTTP client.
  Tests stage canned responses keyed by brain id; the stub serves
  them from any process (the LiveView mount runs in its own pid,
  so we can't use the test's process dictionary).

  ETS-backed, async-safe — each test uses its own brain id (the
  `brain_fixture` factory generates unique sequential ids), so two
  tests can't step on each other.

      StubClient.put_list(brain.id, ["welcome.md", "people/garry.md"])
      StubClient.put_read(brain.id, "welcome.md", "# Hello\\n\\nbody")

  The stub recovers `brain_id` from the URL port — the test
  `MachineAdapter` stub encodes brain id as `28000 + brain_id` for
  the notes endpoint exactly so this stub can decode it.
  """

  @table __MODULE__
  @port_offset 28_000

  defp ensure_table do
    case :ets.whereis(@table) do
      :undefined ->
        try do
          :ets.new(@table, [:public, :named_table, :set, read_concurrency: true])
        rescue
          ArgumentError -> @table
        end

      _ref ->
        @table
    end
  end

  @doc """
  Stage the response for `GET /notes` against this brain. `entries`
  is a list of paths or `{path, body, mtime_ms}` tuples.
  """
  @spec put_list(integer(), [String.t() | {String.t(), String.t(), integer()}]) :: :ok
  def put_list(brain_id, entries) when is_integer(brain_id) and is_list(entries) do
    ensure_table()

    notes =
      Enum.map(entries, fn
        {path, body, mtime_ms} ->
          %{"path" => path, "bytes" => byte_size(body), "mtime" => mtime_ms}

        path when is_binary(path) ->
          %{"path" => path, "bytes" => 100, "mtime" => 1_700_000_000_000}
      end)

    :ets.insert(@table, {{:list, brain_id}, %{"notes" => notes}})
    :ok
  end

  @doc "Stage the body for `GET /notes/<path>` against this brain."
  @spec put_read(integer(), String.t(), String.t()) :: :ok
  def put_read(brain_id, path, body)
      when is_integer(brain_id) and is_binary(path) and is_binary(body) do
    ensure_table()
    :ets.insert(@table, {{:read, brain_id, path}, body})
    :ok
  end

  @doc "Wipe all canned state — call from `setup` so tests don't bleed."
  @spec reset() :: :ok
  def reset do
    case :ets.whereis(@table) do
      :undefined -> :ok
      _ -> :ets.delete_all_objects(@table)
    end

    :ok
  end

  # ── HTTP client API ───────────────────────────────────────────────

  @doc false
  def get(url, _opts) do
    %URI{path: path, port: port} = URI.parse(url)
    brain_id = (port || 0) - @port_offset

    cond do
      path == "/notes" or path == "/notes/" ->
        case :ets.whereis(@table) do
          :undefined ->
            {:ok, %{status: 200, body: %{"notes" => []}}}

          _ ->
            case :ets.lookup(@table, {:list, brain_id}) do
              [{_, body}] -> {:ok, %{status: 200, body: body}}
              [] -> {:ok, %{status: 200, body: %{"notes" => []}}}
            end
        end

      String.starts_with?(path || "", "/notes/") ->
        relative = String.slice(path, byte_size("/notes/")..-1//1)

        case :ets.whereis(@table) do
          :undefined ->
            {:ok, %{status: 404, body: %{"error" => "not_found"}}}

          _ ->
            case :ets.lookup(@table, {:read, brain_id, relative}) do
              [{_, body}] -> {:ok, %{status: 200, body: body}}
              [] -> {:ok, %{status: 404, body: %{"error" => "not_found"}}}
            end
        end

      true ->
        {:ok, %{status: 404, body: %{"error" => "not_found"}}}
    end
  end
end
