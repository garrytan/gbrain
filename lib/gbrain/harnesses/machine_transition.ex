defmodule GBrain.Harnesses.MachineTransition do
  @moduledoc """
  One row per Machine.status transition. Append-only history,
  written by `GBrain.Harnesses.Lifecycle` and never updated.

  Use this row when you need to answer "how did this Agent get into
  its current state?" — the Machine row only carries the current
  status. The transition log carries the timeline.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "machine_transitions" do
    belongs_to :machine, GBrain.Harnesses.Machine

    field :from_status, :string
    field :to_status, :string
    field :source, :string
    field :reason, :string
    field :metadata, :map
    field :occurred_at, :utc_datetime_usec
  end

  @doc """
  Build a changeset for a new transition. Lifecycle is the only
  caller. `from_status` may be nil (first transition on a fresh row).
  """
  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :machine_id,
      :from_status,
      :to_status,
      :source,
      :reason,
      :metadata,
      :occurred_at
    ])
    |> validate_required([:machine_id, :to_status, :source, :occurred_at])
    |> foreign_key_constraint(:machine_id)
  end
end
