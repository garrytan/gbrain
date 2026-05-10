defmodule GBrain.Machines.Health do
  @moduledoc """
  Current observed health of a machine. 1:1 with `machines`. The
  `HealthMonitor` writes here on every tick (cheap fields:
  `last_probed_at`, `consecutive_failures`, `last_l1`, `last_l2`);
  the status-shaped fields (`status`, `reason`, `layer`) flip only on
  transitions.

  See `docs/healthcheck.md` for the four-status-fields explanation
  and how this differs from `machines.status` (lifecycle/intent).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @statuses ~w(healthy degraded starting unreachable unknown)a
  @layers ~w(machine app both)a

  schema "machine_health" do
    field :status, Ecto.Enum, values: @statuses, default: :unknown
    field :reason, :string
    field :layer, Ecto.Enum, values: @layers
    field :consecutive_failures, :integer, default: 0
    field :consecutive_successes, :integer, default: 0
    field :last_probed_at, :utc_datetime_usec
    field :last_l1, :string
    field :last_l2, :string

    belongs_to :machine, GBrain.Machines.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def statuses, do: @statuses
  def layers, do: @layers

  @cast_fields ~w(machine_id status reason layer consecutive_failures consecutive_successes last_probed_at last_l1 last_l2)a

  def upsert_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, @cast_fields)
    |> validate_required([:machine_id])
    |> validate_inclusion(:status, @statuses)
    |> unique_constraint(:machine_id)
    |> foreign_key_constraint(:machine_id)
  end

  def update_changeset(%__MODULE__{} = health, attrs) do
    health
    |> cast(attrs, @cast_fields -- [:machine_id])
    |> validate_inclusion(:status, @statuses)
  end
end
