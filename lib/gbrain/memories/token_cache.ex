defmodule GBrain.Memories.TokenCache do
  @moduledoc """
  Cache of upstream OAuth access tokens, keyed by an opaque term.

  Two callers hit gbrain's `/token` endpoint:

    * **External path** (`MemoryProxy` → `access_token_for/2`) —
      exchanges a `memory_external_clients` row for a short-lived
      upstream token before forwarding each MCP frame. Keys by
      `external_client.id` (integer).
    * **Internal path** (`Memories.mcp_call/3` → `mint_access_token/2`)
      — uses the per-memory `internal_client_id`/`internal_client_secret_enc`
      pair the mothership minted during pairing. Keys by
      `{:internal, memory_id}` (tuple).

  Without caching, every `tools/list` / `tools/call` / `put_page` /
  `list_pages` round-trips through `/token` first. At agent-loop or
  batch-ingest frequencies that's hundreds of synchronous HTTP calls
  per user action — *and* gbrain's `/token` rate-limits aggressively
  (429 after a small burst, 15-min cooldown). The cache makes batch
  ingestion possible: one exchange per memory per token TTL.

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

  @typedoc """
  Cache key. Integers for backward compatibility (external-client id);
  arbitrary terms (e.g. `{:internal, memory_id}`) for the internal
  `mcp_call` path.
  """
  @type key :: term()

  # ── Public API ────────────────────────────────────────────────────

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, :ok, name: __MODULE__)
  end

  @spec get(key()) :: {:ok, String.t()} | :miss
  def get(key) do
    case :ets.lookup(@table, key) do
      [{^key, token, expires_at}] ->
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

  @spec put(key(), String.t(), integer()) :: :ok
  def put(key, token, expires_in)
      when is_binary(token) and is_integer(expires_in) do
    expires_at = System.system_time(:second) + expires_in
    :ets.insert(@table, {key, token, expires_at})
    :ok
  end

  @spec invalidate(key()) :: :ok
  def invalidate(key) do
    :ets.delete(@table, key)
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
