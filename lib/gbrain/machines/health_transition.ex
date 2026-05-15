defmodule GBrain.Machines.HealthTransition do
  @moduledoc """
  Append-only history of `machine_health.status` changes. One row per
  transition, never per probe. Used during incident retrospectives
  ("when did this machine last go bad?") and in
  `mix gbrain.harness.info` to show recent state churn.

  Per-tick probe details go to logs, not this table — see
  `docs/healthcheck.md` for why.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "machine_health_transitions" do
    field :from_status, :string
    field :to_status, :string
    field :reason, :string
    field :layer, :string
    field :payload, :map
    field :at, :utc_datetime_usec

    belongs_to :machine, GBrain.Machines.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:machine_id, :from_status, :to_status, :reason, :layer, :payload, :at])
    |> validate_required([:machine_id, :to_status, :at])
    |> foreign_key_constraint(:machine_id)
  end
end
