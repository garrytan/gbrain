defmodule GBrain.Memories.MachineFlyDetail do
  @moduledoc """
  Fly-specific metadata for a Memory's machine. Only present when the
  machine's `adapter` is `:fly`. Docker dev volumes are derived from
  `memory.id` and need no companion row.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "memory_machine_fly_details" do
    field :app_name, :string
    field :fly_machine_id, :string
    field :volume_id, :string
    field :fly_region, :string
    field :private_host, :string

    belongs_to :machine, GBrain.Memories.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :machine_id,
      :app_name,
      :fly_machine_id,
      :volume_id,
      :fly_region,
      :private_host
    ])
    |> validate_required([:machine_id, :app_name])
    |> unique_constraint(:machine_id)
    |> unique_constraint(:fly_machine_id)
    |> foreign_key_constraint(:machine_id)
  end

  def update_changeset(%__MODULE__{} = detail, attrs) do
    detail
    |> cast(attrs, [:fly_machine_id, :volume_id, :fly_region, :private_host])
    |> unique_constraint(:fly_machine_id)
  end
end
