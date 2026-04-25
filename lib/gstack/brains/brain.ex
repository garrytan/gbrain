defmodule GStack.Brains.Brain do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @slug_regex ~r/^[a-z0-9][a-z0-9-]{1,62}$/

  schema "brains" do
    field :name, :string
    field :slug, :string

    belongs_to :org, GStack.Orgs.Org
    has_one :entitlement, GStack.Brains.Entitlement
    has_one :machine, GStack.Brains.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name, :slug])
    |> validate_required([:org_id, :name, :slug])
    |> validate_format(:slug, @slug_regex,
      message: "must be lowercase alphanumeric with dashes, 2-63 chars"
    )
    |> unique_constraint([:org_id, :slug])
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = brain, attrs) do
    brain
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end
end
