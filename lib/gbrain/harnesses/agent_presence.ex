defmodule GBrain.Harnesses.AgentPresence do
  @moduledoc """
  Phoenix.Presence registry for **brain agent liveness**. While a
  brain's openclaw process holds a Phoenix.Channel into the
  mothership, that brain is "present" — tracked cluster-wide via the
  CRDT under the topic `topic/1` returns. When the channel drops,
  Phoenix's built-in heartbeat catches the absence and Presence
  broadcasts a `leave` diff within ~30s.

  See `docs/plans/harness-health.md`.

  ## Topic composition: function, not string munging

  Topic names are part of a contract between the brain plugin, the
  channel join handler, the auth socket, the LV subscriber, and this
  module. Spelling `"harnesses:\#{id}:agent"` in five places is a bug
  factory.

  Every caller composes via `topic/1`. A peer file in the openclaw
  plugin source carries a matching helper so neither side embeds the
  literal — see `packages/openclaw-to-gbrain-host/src/topic.ts`.

  ## Future: machine/host presence

  When we add a separate machine/host presence channel (deferred), it
  gets its own module (`MachinePresence`) with its own `topic/1`
  returning `"harnesses:\#{id}:machine"`. Each axis has its own topic,
  its own Presence list, its own metadata. The LV combines both at
  render time.
  """

  use Phoenix.Presence,
    otp_app: :gbrain,
    pubsub_server: GBrain.PubSub

  @doc """
  Canonical topic for a brain's agent presence. Use this from
  everywhere — never inline the string.

      iex> AgentPresence.topic(3)
      "harnesses:3:agent"
  """
  @spec topic(integer()) :: String.t()
  def topic(harness_id) when is_integer(harness_id), do: "harnesses:#{harness_id}:agent"

  @doc """
  Parse a topic back to its harness_id, or `:error` if it doesn't match
  the canonical shape. Used by `HarnessAgentChannel.join/3` to verify
  that the harness_id in the topic matches the harness_id in the socket
  assigns (defense-in-depth: a brain with a valid token must not be
  able to squat another brain's topic).

      iex> AgentPresence.harness_id_from_topic("harnesses:3:agent")
      {:ok, 3}

      iex> AgentPresence.harness_id_from_topic("harnesses:nope:agent")
      :error

      iex> AgentPresence.harness_id_from_topic("not-our-shape")
      :error
  """
  @spec harness_id_from_topic(String.t()) :: {:ok, integer()} | :error
  def harness_id_from_topic("harnesses:" <> rest) do
    case String.split(rest, ":") do
      [id_str, "agent"] ->
        case Integer.parse(id_str) do
          {id, ""} when id > 0 -> {:ok, id}
          _ -> :error
        end

      _ ->
        :error
    end
  end

  def harness_id_from_topic(_), do: :error
end
