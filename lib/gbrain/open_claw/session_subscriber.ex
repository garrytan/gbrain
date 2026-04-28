defmodule GBrain.OpenClaw.SessionSubscriber do
  @moduledoc """
  Per-brain subscriber that holds a long-lived WebSocket to the
  brain's openclaw gateway, listens for `session.message` and
  `session.tool` events as the agent runs, and persists each one
  into the brain's chat stream.

  One subscriber per brain. Started by `ensure/1` (idempotent —
  `Registry.lookup` first), supervised under
  `GBrain.OpenClaw.SubscriberSupervisor`. Lifecycle is wired into
  brain status transitions: starts when the brain reaches `:running`,
  terminates on `:destroyed`/`:stopped`. Reconnect-on-disconnect is
  the subscriber's own job (handled in `handle_info({:gateway_closed,
  …})`); higher-level lifecycle events flip the subscriber on/off.

  ## What it does on each event

  1. Receives `{:gateway_event, frame}` from `OpenclawGateway.Subscription`.
  2. Calls `EventTranslator.translate/2` to get a list of normalized
     `%AgentEvent{}`s (usually one).
  3. For each: `Brains.record_agent_event/2` — persists to
     `openclaw_messages` + broadcasts on the brain's PubSub topic so
     every connected chat LV picks it up.

  ## Reconnect

  A `{:gateway_closed, reason}` message means the WS dropped. The
  subscriber sleeps with exponential backoff (capped) and retries.
  We refresh the brain row on each retry so an `endpoint_url` change
  (Fly Machine moved, container recreated) is picked up automatically.

  Terminal states (machine destroyed, brain deleted) come in via
  `terminate/1` from `SubscriberSupervisor.terminate_child` rather
  than via reconnect failure.
  """

  use GenServer
  require Logger

  alias GBrain.{Brains, OpenClaw}
  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.EventTranslator

  @registry GBrain.OpenClaw.SubscriberRegistry
  @supervisor GBrain.OpenClaw.SubscriberSupervisor

  # Backoff: 1s → 2s → 4s → 8s → 16s → 30s (capped). Standard
  # exponential. Resets to 1s on a successful subscribe.
  @initial_backoff_ms 1_000
  @max_backoff_ms 30_000
  @subscribe_method "sessions.messages.subscribe"

  # ── public API ────────────────────────────────────────────────────

  @doc """
  Make sure a subscriber is running for this brain. Idempotent: if
  one is already alive, returns its pid; otherwise starts one under
  the SubscriberSupervisor.
  """
  @spec ensure(Brain.t()) :: {:ok, pid()} | {:error, term()}
  def ensure(%Brain{id: brain_id} = brain) do
    case Registry.lookup(@registry, brain_id) do
      [{pid, _}] -> {:ok, pid}
      [] -> start(brain)
    end
  end

  @doc """
  Stop the subscriber for this brain if one is running. Idempotent.
  """
  @spec terminate(Brain.t() | integer()) :: :ok
  def terminate(%Brain{id: brain_id}), do: terminate(brain_id)

  def terminate(brain_id) when is_integer(brain_id) do
    case Registry.lookup(@registry, brain_id) do
      [{pid, _}] -> DynamicSupervisor.terminate_child(@supervisor, pid)
      [] -> :ok
    end

    :ok
  end

  defp start(%Brain{id: brain_id} = brain) do
    spec = %{
      id: {__MODULE__, brain_id},
      start: {__MODULE__, :start_link, [brain]},
      restart: :transient
    }

    DynamicSupervisor.start_child(@supervisor, spec)
  end

  @doc false
  def start_link(%Brain{id: brain_id} = brain) do
    GenServer.start_link(__MODULE__, brain, name: {:via, Registry, {@registry, brain_id}})
  end

  # ── GenServer ─────────────────────────────────────────────────────

  @impl true
  def init(%Brain{} = brain) do
    Process.flag(:trap_exit, true)

    state = %{
      brain_id: brain.id,
      subscription: nil,
      run_id: nil,
      backoff_ms: @initial_backoff_ms
    }

    # Don't block init on the WS handshake — kick it off async so the
    # supervisor's caller (lifecycle hook) returns fast and supervision
    # restart doesn't get stuck on a slow gateway.
    send(self(), :connect)
    {:ok, state}
  end

  @impl true
  def handle_info(:connect, %{brain_id: brain_id} = state) do
    case Brains.get(brain_id) do
      nil ->
        # Brain was deleted before we got here. Stop quietly.
        {:stop, :normal, state}

      brain ->
        case open_subscription(brain) do
          {:ok, sub_pid} ->
            Logger.debug("[session_subscriber] brain=#{brain.id} subscribed")
            {:noreply, %{state | subscription: sub_pid, backoff_ms: @initial_backoff_ms}}

          {:error, reason} ->
            Logger.warning(
              "[session_subscriber] brain=#{brain.id} subscribe failed: #{inspect(reason)} — backing off"
            )

            schedule_reconnect(state)
        end
    end
  end

  # An event landed. Translate, persist, broadcast — all done by
  # Brains.record_agent_event/2. Skip events that produce no
  # AgentEvents (translator returned []).
  def handle_info({:gateway_event, frame}, %{brain_id: brain_id} = state) do
    brain = Brains.get(brain_id)

    if brain do
      run_id = state.run_id || extract_run_id(frame)

      Enum.each(EventTranslator.translate(frame, run_id), fn event ->
        case Brains.record_agent_event(brain, event) do
          {:ok, _msg} ->
            :ok

          {:error, reason} ->
            Logger.warning(
              "[session_subscriber] brain=#{brain.id} record failed: #{inspect(reason)}"
            )
        end
      end)

      # Track the latest run_id we've seen so future events without one
      # still group correctly.
      {:noreply, %{state | run_id: run_id || state.run_id}}
    else
      # Brain deleted out from under us; stop on next opportunity.
      {:stop, :normal, state}
    end
  end

  # Subscription closed (gateway dropped, listener killed it, etc.) —
  # reconnect with backoff. The subscription has already terminated.
  def handle_info({:gateway_closed, reason}, state) do
    Logger.info(
      "[session_subscriber] brain=#{state.brain_id} subscription closed: #{inspect(reason)} — reconnecting"
    )

    schedule_reconnect(%{state | subscription: nil})
  end

  # Subscription process exited (link). Same as a close.
  def handle_info({:EXIT, sub_pid, reason}, %{subscription: sub_pid} = state) do
    Logger.info(
      "[session_subscriber] brain=#{state.brain_id} subscription EXIT: #{inspect(reason)} — reconnecting"
    )

    schedule_reconnect(%{state | subscription: nil})
  end

  def handle_info(_msg, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, %{subscription: sub} = _state) when is_pid(sub) do
    if Process.alive?(sub), do: GenServer.stop(sub, :normal, 1_000)
    :ok
  end

  def terminate(_reason, _state), do: :ok

  # ── helpers ───────────────────────────────────────────────────────

  defp open_subscription(%Brain{} = brain) do
    with {:ok, %{endpoint_url: url}} when is_binary(url) <- Brains.endpoint(brain),
         {:ok, token} <- Brains.auth_token(brain) do
      subscribe_module().subscribe(
        url,
        token,
        @subscribe_method,
        %{"sessionKey" => OpenClaw.session_id(brain)},
        self(),
        scopes: ["operator.read"]
      )
    end
  end

  defp schedule_reconnect(%{backoff_ms: backoff} = state) do
    Process.send_after(self(), :connect, backoff)
    next_backoff = min(backoff * 2, @max_backoff_ms)
    {:noreply, %{state | backoff_ms: next_backoff}}
  end

  defp extract_run_id(%{"payload" => %{"runId" => run_id}}) when is_binary(run_id), do: run_id
  defp extract_run_id(%{"payload" => %{"run_id" => run_id}}) when is_binary(run_id), do: run_id
  defp extract_run_id(_), do: nil

  defp subscribe_module do
    Application.get_env(:gbrain, :openclaw_subscribe_module, OpenclawGateway)
  end
end
