defmodule OpenclawGateway.Subscription do
  @moduledoc """
  Long-lived WS subscription to an OpenClaw gateway.

  One process owns the WS, completes the handshake, dispatches a
  subscribe-style method, and then forwards every `{type: "event"}`
  frame the gateway pushes to a listener process.

  ## Lifecycle

    * `start/1` is called from `OpenclawGateway.subscribe/6`. It
      synchronously runs the handshake + subscribe-ack so the caller
      gets `{:ok, pid}` only when the connection is fully open and
      authenticated.
    * After init, the GenServer enters its event loop. Each gun WS
      frame becomes a `handle_info` call.
    * If the listener exits, the subscription tears down — the
      monitor catches it. Mothership's lifecycle wiring relies on
      this for clean shutdown.
    * If the gateway closes the connection (network blip, container
      restart), the listener is notified with `{:gateway_closed,
      reason}` and the subscription stops. Reconnect is the
      caller's job.

  ## Messages forwarded to listener

      {:gateway_event, frame_map}     # for every event frame
      {:gateway_closed, reason}       # on disconnect / shutdown

  Caller distinguishes by the sender pid (the Subscription).
  """

  use GenServer
  require Logger

  alias OpenclawGateway

  # Failsafe timeout for the synchronous setup happening in `start/1`.
  # If init blocks past this, GenServer.start_link returns an error
  # rather than wedging the caller.
  @start_timeout_ms 30_000

  @type opts :: [
          endpoint_url: String.t(),
          auth_token: String.t(),
          method: String.t(),
          params: map(),
          listener_pid: pid(),
          opts: keyword()
        ]

  @doc """
  Start a subscription. Synchronous: returns only after the WS is
  open, the handshake is done, and the subscribe-ack has landed.

  See `OpenclawGateway.subscribe/6` for the public-facing wrapper.
  """
  @spec start(opts()) :: {:ok, pid()} | {:error, term()}
  def start(args) do
    case GenServer.start(__MODULE__, args, timeout: @start_timeout_ms) do
      {:ok, _pid} = ok -> ok
      {:error, _} = err -> err
      :ignore -> {:error, :ignored}
    end
  end

  @impl true
  def init(args) do
    Process.flag(:trap_exit, true)

    endpoint_url = Keyword.fetch!(args, :endpoint_url)
    auth_token = Keyword.fetch!(args, :auth_token)
    method = Keyword.fetch!(args, :method)
    params = Keyword.get(args, :params, %{})
    listener_pid = Keyword.fetch!(args, :listener_pid)
    opts = Keyword.get(args, :opts, [])
    ack_timeout = Keyword.get(opts, :ack_timeout_ms, 30_000)

    monitor = Process.monitor(listener_pid)

    with {:ok, conn, stream_ref} <- OpenclawGateway.__open_ws__(endpoint_url),
         :ok <- OpenclawGateway.handshake(conn, stream_ref, auth_token, opts),
         {:ok, method_id} <- OpenclawGateway.send_method(conn, stream_ref, method, params),
         {:ok, _ack} <-
           OpenclawGateway.await_method_response(conn, stream_ref, method_id, ack_timeout) do
      state = %{
        conn: conn,
        stream_ref: stream_ref,
        listener_pid: listener_pid,
        listener_monitor: monitor,
        method: method,
        method_id: method_id
      }

      {:ok, state}
    else
      {:error, reason} ->
        # Failure during setup — listener never gets a {:gateway_closed}
        # because we never returned a pid to it. The error tuple comes
        # back from `start/1`.
        {:stop, reason}
    end
  end

  # Event frames from the gateway after subscribe-ack: forward to listener.
  @impl true
  def handle_info(
        {:gun_ws, conn, stream_ref, {:text, body}},
        %{conn: conn, stream_ref: stream_ref} = state
      ) do
    case Jason.decode(body) do
      {:ok, %{"type" => "event"} = frame} ->
        send(state.listener_pid, {:gateway_event, frame})
        {:noreply, state}

      {:ok, _other} ->
        # res frames matching our method id (a re-ack, or a final res
        # that some methods emit) are not modeled today; skip silently.
        # Future need would add explicit handling here.
        {:noreply, state}

      {:error, reason} ->
        Logger.warning("[openclaw_gateway] subscription got bad JSON: #{inspect(reason)}")
        {:noreply, state}
    end
  end

  # Gateway closed the WS — notify the listener and stop.
  def handle_info(
        {:gun_ws, conn, stream_ref, {:close, code, reason}},
        %{conn: conn, stream_ref: stream_ref} = state
      ) do
    send(state.listener_pid, {:gateway_closed, {:closed, code, reason}})
    {:stop, :normal, state}
  end

  # Gun process died (transport-level failure).
  def handle_info({:gun_down, conn, _proto, reason, _streams}, %{conn: conn} = state) do
    send(state.listener_pid, {:gateway_closed, {:gun_down, reason}})
    {:stop, :normal, state}
  end

  # Listener exited — no point staying alive.
  def handle_info({:DOWN, monitor, :process, _pid, _reason}, %{listener_monitor: monitor} = state) do
    {:stop, :normal, state}
  end

  # Anything else (gun :EXIT, stray messages) — ignore. Not noisy.
  def handle_info(_msg, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, %{conn: conn} = _state) do
    if conn, do: :gun.close(conn)
    :ok
  end

  def terminate(_reason, _state), do: :ok
end
