defmodule GBrain.Branding.VariantCoalescer do
  @moduledoc """
  Single-flight coordinator for press-plate variant generation.

  Without this, two concurrent requests for the same missing variant
  would each fetch the original, run mogrify, and PUT the resized
  bytes back to the bucket. Idempotent S3 PUTs make that
  data-correct, but it doubles compute + bandwidth on every burst.

  With this, the first caller runs the work in a supervised task and
  every concurrent caller for the same key receives the same result
  back when the task finishes. Worker crashes are propagated as
  `{:error, {:worker_crashed, reason}}` to every waiter, never an
  orphan.

  Coalescing is **per-BEAM**. Multiple Fly machines can still each
  trigger one resize for the same variant — at our scale that's
  fine; the rare double-resize across nodes costs less than the
  coordination it would take to dedupe globally.

  Tests can swap the task supervisor with `:task_supervisor` opt.
  """

  use GenServer

  @type key :: String.t()
  @type result :: {:ok, binary()} | {:error, term()}

  # Default ceiling on how long a waiter blocks. mogrify at our
  # size class runs in well under a second; the bucket fetch +
  # PUT round-trip is the dominant cost. 30s is generous and
  # caps a deadlock if the worker hangs.
  @default_timeout 30_000

  @doc """
  Resolve `key` via `work_fun`. First concurrent caller runs the
  work; subsequent callers block until it finishes and receive the
  same result.

  `work_fun` is a 0-arity function returning `{:ok, bytes}` or
  `{:error, reason}`. Anything else is treated as `{:error, ...}`.
  """
  @spec resolve(key, (-> result), keyword()) :: result
  def resolve(key, work_fun, opts \\ []) when is_binary(key) and is_function(work_fun, 0) do
    server = Keyword.get(opts, :server, __MODULE__)
    timeout = Keyword.get(opts, :timeout, @default_timeout)
    GenServer.call(server, {:resolve, key, work_fun}, timeout + 1_000)
  end

  # ── Lifecycle ───────────────────────────────────────────────────

  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name, __MODULE__)
    GenServer.start_link(__MODULE__, opts, name: name)
  end

  @impl true
  def init(opts) do
    {:ok,
     %{
       task_supervisor: Keyword.get(opts, :task_supervisor, GBrain.Branding.VariantTaskSup),
       # key => {task_ref, [from, from, …]}
       inflight: %{}
     }}
  end

  @impl true
  def handle_call({:resolve, key, work_fun}, from, state) do
    case Map.fetch(state.inflight, key) do
      {:ok, {ref, waiters}} ->
        # Someone is already working on this key; join the queue.
        {:noreply, %{state | inflight: Map.put(state.inflight, key, {ref, [from | waiters]})}}

      :error ->
        # First in. Kick off the work in a supervised task and
        # block this caller (and any subsequent ones for the same
        # key) until it returns.
        task =
          Task.Supervisor.async_nolink(state.task_supervisor, fn ->
            try do
              work_fun.()
            rescue
              e -> {:error, {:worker_crashed, Exception.message(e)}}
            end
          end)

        {:noreply, %{state | inflight: Map.put(state.inflight, key, {task.ref, [from]})}}
    end
  end

  @impl true
  # Task returned normally.
  def handle_info({ref, result}, state) when is_reference(ref) do
    # The async_nolink task DOWN follows; demonitor so we don't
    # also handle the DOWN as a crash.
    Process.demonitor(ref, [:flush])
    fan_out(ref, result, state)
  end

  # Task crashed (no `{ref, result}` was received before DOWN).
  def handle_info({:DOWN, ref, :process, _pid, reason}, state) do
    fan_out(ref, {:error, {:worker_crashed, reason}}, state)
  end

  def handle_info(_, state), do: {:noreply, state}

  defp fan_out(ref, result, state) do
    case Enum.find(state.inflight, fn {_k, {r, _}} -> r == ref end) do
      nil ->
        {:noreply, state}

      {key, {_ref, waiters}} ->
        for from <- waiters, do: GenServer.reply(from, result)
        {:noreply, %{state | inflight: Map.delete(state.inflight, key)}}
    end
  end
end
