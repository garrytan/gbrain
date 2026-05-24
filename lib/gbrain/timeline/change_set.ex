defmodule GBrain.Timeline.ChangeSet do
  @moduledoc """
  Body for `event_type: :change_set` — a Garry's List edit the brain
  proposed (over its MCP connection to GL). The inline card rendered by
  `GBrainWeb.Workspace.TimelineChangeSetLive` lets an operator confirm
  or reject it.

  Deliberately thin: only the GL `change_set_id` and a cached `summary`.
  The card fetches live status, op preview, severity, and image fields
  from `GET /api/change_sets/:id` on every render — GL is the single
  source of truth for whether a change set is proposed/applied/reverted.
  Caching state here would just reintroduce the stale-card bug.

  `change_set_id` is unique-indexed: one card per GL change set, so the
  detection hook is idempotent if the brain mentions it twice.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "timeline_change_sets" do
    field :change_set_id, :string
    field :summary, :string
    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:change_set_id, :summary])
    |> validate_required([:change_set_id])
    |> unique_constraint(:change_set_id)
  end
end
