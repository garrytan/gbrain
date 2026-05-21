defmodule GBrain.HarnessControl.RequestAwait do
  @moduledoc """
  Pattern engine for request→human→response capabilities.

  Capabilities like Approvals, Secrets, BYOK token entry, choice
  prompts, file-pick all follow the same shape:

    1. A capability call writes a timeline row (state `:pending`).
    2. The caller (often a plugin) blocks on resolution.
    3. A LiveView handler flips the row's state when a human
       responds.
    4. The blocking caller wakes and gets the resolution.

  This module owns the wait/resolve mechanics. Capability modules
  pass in their capability atom, body module, identifier, and a
  function that performs the row update — `RequestAwait` handles
  the PubSub plumbing.

  Topic naming:

      "harness_control:<capability>:<action_id>"

  The capability scoping prevents action_id collisions across types
  (e.g., an approval's action_id sharing a topic with a file-pick's).
  """

  @pubsub GBrain.PubSub

  @type capability :: atom()
  @type action_id :: String.t()
  @type state :: atom()

  @doc """
  Subscribe to the resolution topic for a pending request. Returns
  the subscriber pid (the calling process); callers receive a
  `{:resolved, action_id, state}` message when the row is updated.
  """
  @spec subscribe(capability(), action_id()) :: :ok
  def subscribe(capability, action_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(capability, action_id))
  end

  @doc """
  Block the calling process until the row resolves, or `timeout_ms`
  elapses. Returns `{:ok, state}` on resolution; `{:error, :timeout}`
  if the row didn't resolve in time.

  Caller must have already invoked `subscribe/2` for this action_id.
  """
  @spec await(capability(), action_id(), pos_integer()) ::
          {:ok, state()} | {:error, :timeout}
  def await(capability, action_id, timeout_ms) do
    topic_str = topic(capability, action_id)

    receive do
      {:resolved, ^action_id, state} ->
        Phoenix.PubSub.unsubscribe(@pubsub, topic_str)
        {:ok, state}
    after
      timeout_ms ->
        Phoenix.PubSub.unsubscribe(@pubsub, topic_str)
        {:error, :timeout}
    end
  end

  @doc """
  Broadcast a resolution to anyone awaiting this action_id. Called
  by capability modules after they flip the row's state in the DB.
  """
  @spec broadcast_resolved(capability(), action_id(), state()) :: :ok
  def broadcast_resolved(capability, action_id, state) do
    Phoenix.PubSub.broadcast(
      @pubsub,
      topic(capability, action_id),
      {:resolved, action_id, state}
    )
  end

  @doc "Topic string for direct PubSub consumers."
  @spec topic(capability(), action_id()) :: String.t()
  def topic(capability, action_id) when is_atom(capability) and is_binary(action_id),
    do: "harness_control:#{capability}:#{action_id}"
end
