defmodule GBrain.Harnesses.Events do
  @moduledoc """
  Pure PubSub helpers for a harness's event stream. Lives in its own
  module so the submodules that need to broadcast (`Lifecycle`,
  `LogStreamer`, `OpenClaw.Pairing`, …) don't have to call back into
  the parent `Harnesses` context — that back-edge is what otherwise
  drags the whole submodule graph into a compile-time cycle.

  The parent `Harnesses` context still exposes `log/2`,
  `broadcast_status/2`, `subscribe/1`, `topic/1` as thin delegates —
  external callers (LiveViews, tests) keep using the context API.
  Internal callers inside the cycle should use `Events.*` directly.
  """

  alias GBrain.Harnesses.{Harness, Message}
  alias GBrain.Timeline.Event, as: TimelineEvent

  @pubsub GBrain.PubSub

  @doc "Topic string for a harness's event stream."
  @spec topic(Harness.t() | integer()) :: String.t()
  def topic(%Harness{id: id}), do: topic(id)
  def topic(id) when is_integer(id), do: "harness:#{id}"

  @doc """
  Subscribe the calling process to a harness's event stream. See
  `GBrain.Harnesses.subscribe/1` for the message shape.
  """
  @spec subscribe(Harness.t() | integer()) :: :ok | {:error, term()}
  def subscribe(harness_or_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(harness_or_id))
  end

  @doc "Broadcast a step-log message to the harness's topic."
  @spec log(Harness.t(), String.t()) :: :ok
  def log(%Harness{} = harness, message) when is_binary(message) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :log, message})
    :ok
  end

  @doc "Broadcast a status transition to the harness's topic."
  @spec broadcast_status(Harness.t(), atom()) :: :ok
  def broadcast_status(%Harness{} = harness, status) when is_atom(status) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :status, status})
    :ok
  end

  @doc "Broadcast a chat message to the harness's topic."
  @spec broadcast_message(Harness.t(), Message.t()) :: :ok
  def broadcast_message(%Harness{} = harness, %Message{} = msg) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :message, msg})
    :ok
  end

  @doc "Broadcast a pending-state transition to the harness's topic."
  @spec broadcast_pending(Harness.t(), boolean()) :: :ok
  def broadcast_pending(%Harness{} = harness, pending?) when is_boolean(pending?) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :pending, pending?})
    :ok
  end

  @doc """
  Broadcast a brain-timeline event row to the harness's topic.

  Preloads `:actor_user` so subscribers don't have to round-trip the
  DB to render an avatar/name. The body is already attached by the
  Timeline context's creators; this just hydrates the actor side.
  """
  @spec broadcast_timeline_event(Harness.t(), TimelineEvent.t()) :: :ok
  def broadcast_timeline_event(%Harness{} = harness, %TimelineEvent{} = event) do
    hydrated = GBrain.Repo.preload(event, :actor_user)

    Phoenix.PubSub.broadcast(
      @pubsub,
      topic(harness),
      {:harness_event, :timeline_event, hydrated}
    )

    :ok
  end
end
