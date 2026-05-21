defmodule GBrain.Harnesses.OpenClaw.Notes.StubClient do
  @moduledoc """
  Test fake for `GBrain.Harnesses.OpenClaw.Notes`'s HTTP client. Designed so the
  cross-process state-sharing race CANNOT happen, regardless of how many
  async tests run concurrently.

  The shape:

  * Each test owns a state map keyed under `{__MODULE__, owner_pid}` in
    `NimbleOwnership` (the same primitive Mox is built on).
  * Tests stage canned responses with `put_list/2`, `put_read/3`,
    `put_status/3`. Those calls find or claim ownership for the calling
    process.
  * The `get/2` HTTP-client function — called from the LiveView mount
    (a different process) — walks the `$callers` chain plus the calling
    pid through `NimbleOwnership.fetch_owner/3` until it finds the test
    that owns the brain's state.
  * Ownership is per-test, so two tests staging different responses for
    the same brain id (impossible in practice, but we don't rely on
    luck) read each their own value.

  No global ETS table, no `ensure_table` race, no `reset/0` that
  another test can wipe out from under you. The owner reference is
  released when the test process exits.

  Usage:

      StubClient.put_list(harness.id, ["welcome.md", "people/garry.md"])
      StubClient.put_read(harness.id, "welcome.md", "# Hello")
      StubClient.put_status(harness.id, :cron, 503)
      # No setup needed — first put_* call claims ownership.
  """

  @ownership __MODULE__.Ownership
  @port_offset 28_000

  # ── Test API ──────────────────────────────────────────────────────

  @doc """
  Stage the response body for `GET /notes` against `harness_id`.
  Entries are paths or `{path, body, mtime_ms}` tuples.
  """
  @spec put_list(integer(), [String.t() | {String.t(), String.t(), integer()}]) :: :ok
  def put_list(harness_id, entries) when is_integer(harness_id) and is_list(entries) do
    notes =
      Enum.map(entries, fn
        {path, body, mtime_ms} ->
          %{"path" => path, "bytes" => byte_size(body), "mtime" => mtime_ms}

        path when is_binary(path) ->
          %{"path" => path, "bytes" => 100, "mtime" => 1_700_000_000_000}
      end)

    update_state(fn state ->
      put_in(state, [:lists, harness_id], %{"notes" => notes})
    end)
  end

  @doc "Stage the body for `GET /gbrain/notes/<path>` against `harness_id`."
  @spec put_read(integer(), String.t(), String.t()) :: :ok
  def put_read(harness_id, path, body)
      when is_integer(harness_id) and is_binary(path) and is_binary(body) do
    update_state(fn state ->
      reads = get_in(state, [:reads, harness_id]) || %{}
      put_in(state, [:reads, harness_id], Map.put(reads, path, body))
    end)
  end

  @doc """
  Override the HTTP status returned for a route (currently `:cron`)
  against `harness_id`. Drives error-mapping tests through the same code
  path the success cases use.
  """
  @spec put_status(integer(), atom(), integer()) :: :ok
  def put_status(harness_id, route, status)
      when is_integer(harness_id) and is_atom(route) and is_integer(status) do
    update_state(fn state ->
      statuses = get_in(state, [:statuses, harness_id]) || %{}
      put_in(state, [:statuses, harness_id], Map.put(statuses, route, status))
    end)
  end

  # ── HTTP client API ───────────────────────────────────────────────

  @doc false
  def get(url, _opts) do
    %URI{path: path, port: port} = URI.parse(url)
    harness_id = (port || 0) - @port_offset
    state = read_state()

    cond do
      path == "/gbrain/notes" or path == "/gbrain/notes/" ->
        body = get_in(state, [:lists, harness_id]) || %{"notes" => []}
        {:ok, %{status: 200, body: body}}

      String.starts_with?(path || "", "/gbrain/notes/") ->
        relative = String.slice(path, byte_size("/gbrain/notes/")..-1//1)

        case get_in(state, [:reads, harness_id, relative]) do
          nil -> {:ok, %{status: 404, body: %{"error" => "not_found"}}}
          body -> {:ok, %{status: 200, body: body}}
        end

      path == "/gbrain/cron" or path == "/gbrain/cron/" ->
        case get_in(state, [:statuses, harness_id, :cron]) do
          nil ->
            body = get_in(state, [:crons, harness_id]) || %{"jobs" => []}
            {:ok, %{status: 200, body: body}}

          status ->
            {:ok, %{status: status, body: %{"error" => "stubbed"}}}
        end

      true ->
        {:ok, %{status: 404, body: %{"error" => "not_found"}}}
    end
  end

  @doc """
  Stage the cron response body. Called from `cron_test.exs`. Identical
  shape to `put_list/2` but for the `/gbrain/cron` route.
  """
  @spec put_cron(integer(), map()) :: :ok
  def put_cron(harness_id, body) when is_integer(harness_id) and is_map(body) do
    update_state(fn state ->
      put_in(state, [:crons, harness_id], body)
    end)
  end

  @doc """
  Stage the response body for `POST /gbrain/call/<tool>` against
  `harness_id`. The body is the raw map the plugin would return —
  e.g., `%{"facts" => [...], "total" => 2}` for `recall`.
  """
  @spec put_gbrain_call(integer(), String.t(), map()) :: :ok
  def put_gbrain_call(harness_id, tool, body)
      when is_integer(harness_id) and is_binary(tool) and is_map(body) do
    update_state(fn state ->
      calls = get_in(state, [:gbrain_calls, harness_id]) || %{}
      put_in(state, [:gbrain_calls, harness_id], Map.put(calls, tool, body))
    end)
  end

  @doc false
  def post(url, opts) do
    %URI{path: path, port: port} = URI.parse(url)
    harness_id = (port || 0) - @port_offset
    state = read_state()

    cond do
      String.starts_with?(path || "", "/gbrain/call/") ->
        tool = String.slice(path, byte_size("/gbrain/call/")..-1//1)

        case get_in(state, [:gbrain_calls, harness_id, tool]) do
          nil ->
            # No stub for this tool — return a generic 502 so failure
            # modes look real-shaped to the caller.
            {:ok, %{status: 502, body: %{"error" => "gbrain_call_failed", "reason" => "no stub"}}}

          body ->
            # `opts[:json]` is the args map the caller sent; record it
            # so tests can assert what got called with what.
            record_call(harness_id, tool, Keyword.get(opts, :json))
            {:ok, %{status: 200, body: body}}
        end

      true ->
        {:ok, %{status: 404, body: %{"error" => "not_found"}}}
    end
  end

  @doc """
  Inspect the calls made against `put_gbrain_call`-stubbed routes for
  `harness_id`. Returns a list of `{tool, args}` tuples in invocation
  order. Useful for asserting Harnesses.* passed the right args.
  """
  @spec gbrain_calls(integer()) :: [{String.t(), term()}]
  def gbrain_calls(harness_id) when is_integer(harness_id) do
    state = read_state()
    Enum.reverse(get_in(state, [:gbrain_call_log, harness_id]) || [])
  end

  defp record_call(harness_id, tool, args) do
    update_state(fn state ->
      log = get_in(state, [:gbrain_call_log, harness_id]) || []
      put_in(state, [:gbrain_call_log, harness_id], [{tool, args} | log])
    end)
  end

  # ── NimbleOwnership glue ──────────────────────────────────────────

  @doc false
  # Started by `test_helper.exs` so the ownership server is available
  # before any test runs.
  def start_link(_opts \\ []) do
    NimbleOwnership.start_link(name: @ownership)
  end

  @doc false
  def child_spec(opts) do
    %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
  end

  defp empty_state,
    do: %{
      lists: %{},
      reads: %{},
      crons: %{},
      statuses: %{},
      gbrain_calls: %{},
      gbrain_call_log: %{}
    }

  # Find or claim ownership for the calling test, then mutate its state.
  #
  # Resolves the owner through the `$callers` chain first — so a process
  # spawned by the test (the LV channel) hitting a recording path
  # (`record_call`) writes into the *test's* state, not its own. Without
  # this, the LV process claims its own empty state on first write and
  # subsequent reads from the same process see no stubs.
  defp update_state(fun) when is_function(fun, 1) do
    owner = resolve_owner()

    NimbleOwnership.get_and_update(@ownership, owner, __MODULE__, fn current ->
      next = fun.(current || empty_state())
      {:ok, next}
    end)
    |> case do
      {:ok, _} -> :ok
      {:error, reason} -> raise "StubClient state update failed: #{inspect(reason)}"
    end
  end

  # Walk `$callers` and pick whichever pid already owns __MODULE__ in
  # NimbleOwnership. If none of the callers own it, fall back to
  # claiming ownership for self (the original ensure_owner behaviour —
  # right for the first put_* call from a test process).
  defp resolve_owner do
    callers = [self() | Process.get(:"$callers", [])]

    case NimbleOwnership.fetch_owner(@ownership, callers, __MODULE__) do
      {:ok, owner} -> owner
      :error -> ensure_owner()
    end
  end

  # Read current state from whichever owner this caller belongs to.
  # Walking the `$callers` chain lets the LiveView's spawned mount
  # process see the test's state without any global table.
  # Walks the `$callers` chain (set up by Phoenix.LiveViewTest when it
  # spawns the LiveView channel process) to find whichever pid owns
  # the StubClient state. The mount process never owns it directly —
  # the *test* process does — but ownership chains through callers.
  defp read_state do
    callers = [self() | Process.get(:"$callers", [])]

    case NimbleOwnership.fetch_owner(@ownership, callers, __MODULE__) do
      {:ok, owner} ->
        case NimbleOwnership.get_and_update(@ownership, owner, __MODULE__, fn s ->
               {s || empty_state(), s}
             end) do
          {:ok, state} -> state || empty_state()
          _ -> empty_state()
        end

      :error ->
        empty_state()
    end
  end

  # Ensure the calling pid is registered as owner of its own state.
  # Idempotent — re-claiming a key you already own is a no-op.
  defp ensure_owner do
    pid = self()

    case NimbleOwnership.fetch_owner(@ownership, [pid], __MODULE__) do
      {:ok, owner} when owner == pid ->
        pid

      _ ->
        # Initialize the state by getting+updating, which atomically
        # claims ownership for `pid` if no one else owns the key yet.
        :ok =
          NimbleOwnership.get_and_update(@ownership, pid, __MODULE__, fn current ->
            {:ok, current || empty_state()}
          end)
          |> case do
            {:ok, _} -> :ok
            {:error, reason} -> raise "StubClient ownership claim failed: #{inspect(reason)}"
          end

        pid
    end
  end
end
