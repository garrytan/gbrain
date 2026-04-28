defmodule GBrain.RateLimit do
  @moduledoc """
  Minimal in-process rate limiter backed by ETS. Sliding-window counters
  keyed by `{bucket, id, window_start}`. Atomic via
  `:ets.update_counter/4`.

  Used by `/api/tenants/:slug/...` to cap how often a compromised tenant
  bearer can hit the token-mint endpoint. Per-tenant, not per-IP —
  attackers can rotate IPs, but they only have one bearer.

  Approach is deliberately simple: buckets reset on window boundaries
  (so a caller can in theory burst up to 2× limit at the window edge),
  but 20/min is a soft cap anyway. For stricter guarantees, add a
  proper token-bucket or swap to Hammer.
  """

  use GenServer

  @table __MODULE__
  @cleanup_interval_ms 60_000

  # --- client ------------------------------------------------------

  def start_link(_opts \\ []) do
    GenServer.start_link(__MODULE__, :ok, name: __MODULE__)
  end

  @doc """
  Check whether `bucket/id` is under `limit` for the current `window_seconds`.

  Returns `:ok` if allowed (and increments the counter) or
  `{:error, {:rate_limited, retry_after_seconds}}` if over limit.
  """
  @spec check(atom(), term(), pos_integer(), pos_integer()) ::
          :ok | {:error, {:rate_limited, non_neg_integer()}}
  def check(bucket, id, limit, window_seconds) when is_atom(bucket) and limit > 0 do
    now = System.os_time(:second)
    window_start = now - rem(now, window_seconds)
    key = {bucket, id, window_start}

    count =
      :ets.update_counter(
        @table,
        key,
        {2, 1},
        {key, 0}
      )

    if count > limit do
      retry_after = window_start + window_seconds - now
      {:error, {:rate_limited, max(retry_after, 1)}}
    else
      :ok
    end
  end

  # --- server ------------------------------------------------------

  @impl true
  def init(:ok) do
    :ets.new(@table, [
      :set,
      :public,
      :named_table,
      write_concurrency: true,
      read_concurrency: true
    ])

    schedule_cleanup()
    {:ok, %{}}
  end

  @impl true
  def handle_info(:cleanup, state) do
    cutoff = System.os_time(:second) - 300

    # Sweep old buckets. Match spec: {{_bucket, _id, window_start}, _count} where window_start < cutoff.
    ms = [{{:"$1", :"$2"}, [{:<, {:element, 3, :"$1"}, cutoff}], [true]}]
    :ets.select_delete(@table, ms)
    schedule_cleanup()
    {:noreply, state}
  end

  defp schedule_cleanup do
    Process.send_after(self(), :cleanup, @cleanup_interval_ms)
  end
end
