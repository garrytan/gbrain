defmodule GBrain.Memories.MCPSessions do
  @moduledoc """
  Process-local registry of live legacy-SSE MCP sessions tunneled
  through `MemoryProxy`.

  When an external agent opens `GET /brains/:memory_id/sse`, the proxy
  process registers itself here. Subsequent `POST /brains/:memory_id/messages?sessionId=…`
  requests look up the session to enforce that the client posting
  messages owns the session it claims to be addressing.

  ETS-only on purpose. Sessions die with the BEAM (and with the
  connecting client) — there is no value in persisting them. A
  reboot drops every active SSE stream; clients reconnect.

  ## Broadcast

  Every state change publishes on `"memory_sessions:<memory_id>"`
  via `GBrain.PubSub` so workspace LiveViews can render a live
  "active sessions" count without polling. Payloads:

      {:session_opened, %{session_id, memory_id, external_client_id, opened_at}}
      {:session_closed, %{session_id, memory_id, external_client_id}}
  """

  use GenServer

  @table __MODULE__

  # ── Public API ────────────────────────────────────────────────────

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, :ok, name: __MODULE__)
  end

  @doc """
  Register a session. The caller pid is monitored — if it dies (the
  SSE stream goes away because the client disconnected), the session
  is unregistered automatically.
  """
  @spec register(String.t(), integer(), integer()) :: :ok
  def register(session_id, memory_id, external_client_id)
      when is_binary(session_id) and is_integer(memory_id) and is_integer(external_client_id) do
    GenServer.call(__MODULE__, {:register, session_id, memory_id, external_client_id, self()})
  end

  @spec lookup(String.t()) ::
          {:ok, %{memory_id: integer(), external_client_id: integer(), opened_at: DateTime.t()}}
          | :error
  def lookup(session_id) when is_binary(session_id) do
    case :ets.lookup(@table, session_id) do
      [{^session_id, memory_id, external_client_id, opened_at, _pid}] ->
        {:ok,
         %{memory_id: memory_id, external_client_id: external_client_id, opened_at: opened_at}}

      [] ->
        :error
    end
  end

  @spec unregister(String.t()) :: :ok
  def unregister(session_id) when is_binary(session_id) do
    GenServer.cast(__MODULE__, {:unregister, session_id})
  end

  @doc """
  Return every active session for a given memory.
  """
  @spec list_for_memory(integer()) :: [
          %{
            session_id: String.t(),
            external_client_id: integer(),
            opened_at: DateTime.t()
          }
        ]
  def list_for_memory(memory_id) when is_integer(memory_id) do
    :ets.match_object(@table, {:_, memory_id, :_, :_, :_})
    |> Enum.map(fn {sid, _mid, ecid, opened_at, _pid} ->
      %{session_id: sid, external_client_id: ecid, opened_at: opened_at}
    end)
  end

  @spec topic(integer()) :: String.t()
  def topic(memory_id), do: "memory_sessions:#{memory_id}"

  # ── GenServer ─────────────────────────────────────────────────────

  @impl true
  def init(:ok) do
    :ets.new(@table, [:named_table, :set, :public, read_concurrency: true])
    # pid → session_id index so we can find what to drop when a caller dies.
    {:ok, %{}}
  end

  @impl true
  def handle_call({:register, session_id, memory_id, external_client_id, pid}, _from, refs) do
    opened_at = DateTime.utc_now()
    ref = Process.monitor(pid)
    :ets.insert(@table, {session_id, memory_id, external_client_id, opened_at, pid})

    Phoenix.PubSub.broadcast(
      GBrain.PubSub,
      topic(memory_id),
      {:session_opened,
       %{
         session_id: session_id,
         memory_id: memory_id,
         external_client_id: external_client_id,
         opened_at: opened_at
       }}
    )

    {:reply, :ok, Map.put(refs, ref, session_id)}
  end

  @impl true
  def handle_cast({:unregister, session_id}, refs) do
    drop_session(session_id)
    {:noreply, refs}
  end

  @impl true
  def handle_info({:DOWN, ref, :process, _pid, _reason}, refs) do
    case Map.pop(refs, ref) do
      {nil, refs} -> {:noreply, refs}
      {session_id, refs} -> {:noreply, (drop_session(session_id) && refs) || refs}
    end
  end

  def handle_info(_msg, refs), do: {:noreply, refs}

  defp drop_session(session_id) do
    case :ets.lookup(@table, session_id) do
      [{^session_id, memory_id, external_client_id, _opened_at, _pid}] ->
        :ets.delete(@table, session_id)

        Phoenix.PubSub.broadcast(
          GBrain.PubSub,
          topic(memory_id),
          {:session_closed,
           %{
             session_id: session_id,
             memory_id: memory_id,
             external_client_id: external_client_id
           }}
        )

        true

      [] ->
        false
    end
  end
end
