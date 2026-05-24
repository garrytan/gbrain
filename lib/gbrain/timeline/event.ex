defmodule GBrain.Timeline.Event do
  @moduledoc """
  Shell row for a single thing that happened on a brain's timeline.

  Each event has a `body` row in one of the per-type body tables
  (chosen by `event_type` → `body_id`). See
  docs/decisions/0001-brain-timeline-model.md for the model.

    actor_kind :user      — a human did this; `actor_user_id` set
    actor_kind :agent     — the brain did this; no user FK
    actor_kind :system    — mothership/lifecycle/billing emitted this

  `thread_id` is the chat-style grouping handle. Today it maps onto
  `openclaw_chats.openclaw_session_id` for the LiveView at
  `/workspace/harnesses/:id/chats/:chat_id`; nothing else has to know.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @actor_kinds ~w(user agent system)a
  @event_types ~w(text_message approval credit_alert agent_lifecycle change_set)a

  schema "timeline_events" do
    belongs_to :harness, GBrain.Harnesses.Harness
    belongs_to :actor_user, GBrain.Accounts.User
    belongs_to :parent_event, __MODULE__

    field :actor_kind, Ecto.Enum, values: @actor_kinds
    field :event_type, Ecto.Enum, values: @event_types
    field :thread_id, :string

    # FK into the per-type body table named by event_type. Not a
    # belongs_to because the target table varies; resolution lives
    # in `GBrain.Timeline`.
    field :body_id, :integer

    field :occurred_at, :utc_datetime_usec
    field :edited_at, :utc_datetime_usec
    field :deleted_at, :utc_datetime_usec

    # Populated by `GBrain.Timeline.list_for_display/2` and friends.
    # The concrete type depends on `event_type`; see body schemas under
    # `GBrain.Timeline.*`.
    field :body, :any, virtual: true

    timestamps(type: :utc_datetime_usec)
  end

  def actor_kinds, do: @actor_kinds
  def event_types, do: @event_types

  @required_fields ~w(harness_id actor_kind event_type body_id occurred_at)a
  @optional_fields ~w(actor_user_id thread_id parent_event_id edited_at deleted_at)a

  def changeset(event \\ %__MODULE__{}, attrs) do
    event
    |> cast(attrs, @required_fields ++ @optional_fields)
    |> validate_required(@required_fields)
    |> validate_actor_consistency()
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:actor_user_id)
    |> foreign_key_constraint(:parent_event_id)
  end

  # :agent and :system never carry an actor_user_id (no human is the
  # actor). :user normally carries one, but `users` rows can be
  # deleted with ON DELETE nilify_all on the FK — historic rows then
  # render as ghost-attribution ("Someone") rather than crash, so we
  # don't reject :user with nil actor_user_id at the changeset.
  defp validate_actor_consistency(changeset) do
    case {get_field(changeset, :actor_kind), get_field(changeset, :actor_user_id)} do
      {kind, uid} when kind in [:agent, :system] and not is_nil(uid) ->
        add_error(changeset, :actor_user_id, "must be nil when actor_kind is :#{kind}")

      _ ->
        changeset
    end
  end
end
