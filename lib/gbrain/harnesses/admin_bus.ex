defmodule GBrain.Harnesses.AdminBus do
  @moduledoc """
  Per-brain live activity bus for admin observability. **No
  persistence** — the bus is Phoenix.PubSub and nothing else. If
  no one is listening, broadcasts are dropped on the floor.

  Use cases:

    * `/ministry/harnesses/:id/activity` LiveView subscribes and shows a
      live tail of everything happening to a brain.
    * `mix gbrain.harness.tail HARNESS=<id>` subscribes and prints
      events to stdout — same data, terminal face.

  Adding a broadcast point: any code path that does something
  brain-shaped (chat send/recv, lifecycle transition, pairing
  attempt, adapter exec, etc.) can call `broadcast/2`. Keep the
  call site cheap — one map allocation, no DB write — so we can
  fire from hot paths without thinking.

  Event shape:

      %{
        kind: :chat_user_message | :chat_assistant_reply |
              :chat_error | :lifecycle | :pairing | :exec | :other,
        source: atom(),         # which module/layer fired this
        summary: String.t(),    # one-line headline
        detail: map() | nil,    # optional structured payload
        at: DateTime.t()
      }

  `kind` is curated so the LiveView can color/group; `source` is
  free-form so we can attribute without expanding the enum every
  time a new caller shows up.
  """

  @pubsub GBrain.PubSub

  @type kind ::
          :chat_user_message
          | :chat_assistant_reply
          | :chat_error
          | :lifecycle
          | :pairing
          | :exec
          | :other

  @type event :: %{
          kind: kind(),
          source: atom(),
          summary: String.t(),
          detail: map() | nil,
          at: DateTime.t()
        }

  @doc "Topic for a given brain id."
  @spec topic(integer()) :: String.t()
  def topic(harness_id) when is_integer(harness_id), do: "brain_admin:#{harness_id}"

  @doc """
  Subscribe the calling process to a brain's admin bus. Returns `:ok`.
  """
  @spec subscribe(integer()) :: :ok | {:error, term()}
  def subscribe(harness_id) when is_integer(harness_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(harness_id))
  end

  @doc """
  Broadcast an event onto a brain's admin bus.

  Pass an `event` map with `:kind`, `:source`, `:summary`, and
  optional `:detail`. `:at` is filled in by this function so callers
  don't have to thread it through.

  Safe to call from any process; if there are no subscribers, this
  is effectively a no-op.
  """
  @spec broadcast(integer(), map()) :: :ok | {:error, term()}
  def broadcast(harness_id, event) when is_integer(harness_id) and is_map(event) do
    full =
      event
      |> Map.put_new(:detail, nil)
      |> Map.put_new(:at, DateTime.utc_now())

    Phoenix.PubSub.broadcast(@pubsub, topic(harness_id), {:admin_event, full})
  end
end
