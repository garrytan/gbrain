defmodule GBrain.Harnesses.HealthTransition do
  @moduledoc """
  Append-only history of `harness_health.status` changes. Mirror of
  `GBrain.Memories.HealthTransition` for the Harness side.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "harness_health_transitions" do
    field :from_status, :string
    field :to_status, :string
    field :reason, :string
    field :layer, :string
    field :payload, :map
    field :at, :utc_datetime_usec

    belongs_to :machine, GBrain.Harnesses.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:machine_id, :from_status, :to_status, :reason, :layer, :payload, :at])
    |> validate_required([:machine_id, :to_status, :at])
    |> foreign_key_constraint(:machine_id)
  end
end
