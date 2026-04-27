defmodule GBrain.Brains.Brain do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "brains" do
    field :name, :string

    belongs_to :org, GBrain.Orgs.Org
    has_one :entitlement, GBrain.Brains.Entitlement
    has_one :machine, GBrain.Brains.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name])
    |> validate_required([:org_id, :name])
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = brain, attrs) do
    brain
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end
end
