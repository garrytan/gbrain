defmodule GBrainWeb.BrainAgentChannel do
  @moduledoc """
  Phoenix.Channel for a single brain's agent presence.

  ## Wire shape

    * `join("brains:<id>:agent", _params, socket)` — the brain is now
      present. We `Presence.track/3` with initial metadata, write the
      cached `:ok` health state to `machines.last_agent_*`, and reset
      `consecutive_failures`.

    * `handle_in("update_meta", payload, socket)` — every 30s the
      brain pushes timestamps + a `gateway_ok` flag. We stamp
      `server_received_at_ms`, compute latency = received - sent
      (which approximates RTT plus clock skew — useful as a per-brain
      trend, not as an absolute), update the Presence metadata, and
      write the cached values to the `machines` row so cold mounts
      have something to render.

  ## Defense-in-depth

  The socket already authenticated the brain by token and assigned
  `brain_id`. We *also* verify that the brain id parsed from the
  topic matches the assigned one — so a brain with a valid token
  cannot squat another brain's topic.

  ## Boundary

  This module lives under `lib/gbrain_web/channels/` because a
  Phoenix.Channel is a web-layer concern (parallel to controllers and
  LiveViews). It does not import from `GBrain.Infra`. It calls into
  `GBrain.Brains.AgentPresence` (already exported) and the Machine
  schema.
  """

  use GBrainWeb, :channel

  alias GBrain.Brains
  alias GBrain.Brains.AgentPresence

  require Logger

  @impl true
  def join(topic, _params, socket) do
    with {:ok, topic_brain_id} <- AgentPresence.brain_id_from_topic(topic),
         true <- topic_brain_id == socket.assigns.brain_id do
      send(self(), :after_join)
      {:ok, socket}
    else
      _ -> {:error, %{reason: "invalid_topic"}}
    end
  end

  @impl true
  def handle_info(:after_join, socket) do
    brain_id = socket.assigns.brain_id
    now = DateTime.utc_now()
    now_ms = System.system_time(:millisecond)

    {:ok, _ref} =
      AgentPresence.track(socket, "brain:#{brain_id}", %{
        joined_at_ms: now_ms,
        last_seen_at_ms: now_ms,
        gateway_ok: nil,
        last_agent_tick_at: nil,
        latency_ms: nil
      })

    Brains.update_agent_health(brain_id, %{
      last_agent_at: now,
      last_agent_status: :ok,
      last_agent_latency_ms: nil,
      consecutive_failures: 0
    })

    # Brain just told us it's alive — make sure the per-brain
    # background subscribers are attached. After a mothership deploy
    # this is the signal that re-spawns the SessionSubscriber for a
    # steady-state running brain (no status transition would fire on
    # its own to do it).
    case Brains.get(brain_id) do
      nil -> :ok
      brain -> Brains.ensure_attached(brain)
    end

    {:noreply, socket}
  end

  @impl true
  def handle_in("update_meta", payload, socket) when is_map(payload) do
    brain_id = socket.assigns.brain_id
    server_received_at_ms = System.system_time(:millisecond)
    now = DateTime.utc_now()

    meta = sanitize_meta(payload, server_received_at_ms)

    AgentPresence.update(socket, "brain:#{brain_id}", fn current ->
      Map.merge(current, meta)
    end)

    Brains.update_agent_health(brain_id, %{
      last_agent_at: now,
      last_agent_status: derive_agent_status(meta),
      last_agent_latency_ms: meta[:latency_ms],
      consecutive_failures: if(meta[:gateway_ok] == false, do: nil, else: 0)
    })

    {:noreply, socket}
  end

  def handle_in(_event, _payload, socket) do
    # Unknown event types — log and ignore. Don't disconnect; this is
    # a forward-compat surface (we may add events later).
    Logger.debug(
      "[brain_agent_channel] dropping unknown event from brain=#{socket.assigns.brain_id}"
    )

    {:noreply, socket}
  end

  # Allowlist of fields we accept from the client. Anything else gets
  # dropped silently — the brain side could in theory push arbitrary
  # data into Presence meta, and Presence broadcasts cluster-wide.
  defp sanitize_meta(payload, server_received_at_ms) do
    base = %{
      last_seen_at_ms: server_received_at_ms,
      server_received_at_ms: server_received_at_ms
    }

    payload
    |> Map.take(["seq", "client_sent_at_ms", "last_agent_tick_at", "gateway_ok"])
    |> Enum.reduce(base, fn
      {"seq", v}, acc when is_integer(v) -> Map.put(acc, :seq, v)
      {"client_sent_at_ms", v}, acc when is_integer(v) -> Map.put(acc, :client_sent_at_ms, v)
      {"last_agent_tick_at", v}, acc when is_binary(v) -> Map.put(acc, :last_agent_tick_at, v)
      {"gateway_ok", v}, acc when is_boolean(v) -> Map.put(acc, :gateway_ok, v)
      _, acc -> acc
    end)
    |> compute_latency()
  end

  defp compute_latency(%{server_received_at_ms: r, client_sent_at_ms: s} = meta)
       when is_integer(r) and is_integer(s) do
    Map.put(meta, :latency_ms, r - s)
  end

  defp compute_latency(meta), do: meta

  defp derive_agent_status(%{gateway_ok: false}), do: :degraded
  defp derive_agent_status(_), do: :ok
end
