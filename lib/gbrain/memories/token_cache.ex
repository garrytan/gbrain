defmodule GBrain.Memories.TokenCache do
  @moduledoc """
  Per-external-client cache of upstream OAuth access tokens.

  The MCP proxy exchanges each `memory_external_clients` row for a
  short-lived upstream access token before forwarding a frame. Without
  caching, every `tools/list` and `tools/call` round-trips through the
  brain's `/token` endpoint first — at agent-loop frequencies, that's
  hundreds of synchronous HTTP calls per user action.

  This cache stores `{access_token, expires_at}` per external client
  id. Cached tokens are returned if there is still
  `@safety_margin_seconds` of life on them; otherwise the cache misses
  and the caller refreshes.

  ETS-only, process-local. No cross-node coordination — if the brain
  rotates its OAuth keys the next mothership process to miss the cache
  will pick up the new key on its next `/token` round-trip. A
  redeploy or `invalidate/1` empties the cache immediately.
  """

  use GenServer

  @table __MODULE__

  # Refresh @safety_margin_seconds before the token actually expires
  # so we don't hand out a token that upstream will reject mid-request.
  @safety_margin_seconds 30

  # ── Public API ────────────────────────────────────────────────────

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, :ok, name: __MODULE__)
  end

  @spec get(integer()) :: {:ok, String.t()} | :miss
  def get(external_client_id) when is_integer(external_client_id) do
    case :ets.lookup(@table, external_client_id) do
      [{^external_client_id, token, expires_at}] ->
        now = System.system_time(:second)

        if now < expires_at - @safety_margin_seconds do
          {:ok, token}
        else
          :miss
        end

      [] ->
        :miss
    end
  end

  @spec put(integer(), String.t(), integer()) :: :ok
  def put(external_client_id, token, expires_in)
      when is_integer(external_client_id) and is_binary(token) and is_integer(expires_in) do
    expires_at = System.system_time(:second) + expires_in
    :ets.insert(@table, {external_client_id, token, expires_at})
    :ok
  end

  @spec invalidate(integer()) :: :ok
  def invalidate(external_client_id) when is_integer(external_client_id) do
    :ets.delete(@table, external_client_id)
    :ok
  end

  # ── GenServer ─────────────────────────────────────────────────────

  @impl true
  def init(:ok) do
    :ets.new(@table, [
      :named_table,
      :set,
      :public,
      read_concurrency: true,
      write_concurrency: true
    ])

    {:ok, :no_state}
  end
end
