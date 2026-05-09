defmodule GBrain.Memories.Health do
  @moduledoc """
  Current observed health of a Memory's machine. 1:1 with
  `memory_machines`. The `HealthMonitor` writes here on every tick
  (the cheap fields: `last_probed_at`, `consecutive_failures`,
  `last_l1`, `last_l2`); status fields (`status`, `reason`, `layer`)
  flip only on transitions.

  See `docs/healthcheck.md` for the four-status-fields explanation
  and how this differs from `memory_machines.status` (lifecycle/intent).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @statuses ~w(healthy degraded starting unreachable unknown)a
  @layers ~w(machine app both)a

  schema "memory_health" do
    field :status, Ecto.Enum, values: @statuses, default: :unknown
    field :reason, :string
    field :layer, Ecto.Enum, values: @layers
    field :consecutive_failures, :integer, default: 0
    field :last_probed_at, :utc_datetime_usec
    field :last_l1, :string
    field :last_l2, :string

    belongs_to :machine, GBrain.Memories.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def statuses, do: @statuses
  def layers, do: @layers

  def upsert_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :machine_id,
      :status,
      :reason,
      :layer,
      :consecutive_failures,
      :last_probed_at,
      :last_l1,
      :last_l2
    ])
    |> validate_required([:machine_id])
    |> validate_inclusion(:status, @statuses)
    |> unique_constraint(:machine_id)
    |> foreign_key_constraint(:machine_id)
  end

  def update_changeset(%__MODULE__{} = health, attrs) do
    health
    |> cast(attrs, [
      :status,
      :reason,
      :layer,
      :consecutive_failures,
      :last_probed_at,
      :last_l1,
      :last_l2
    ])
    |> validate_inclusion(:status, @statuses)
  end
end
