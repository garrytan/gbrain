defmodule GBrain.Brains.Brain do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  # Which agent runtime this brain runs. Lives on the brain (not the
  # machine) because the agent persists across machine recreates: same
  # volume + new container = same agent. See docs/architecture.md →
  # "Two axes" for the full split between adapter (compute) and agent
  # (software).
  @agents ~w(openclaw)a

  schema "brains" do
    field :name, :string
    field :agent, Ecto.Enum, values: @agents, default: :openclaw

    belongs_to :org, GBrain.Orgs.Org
    has_one :entitlement, GBrain.Brains.Entitlement
    has_one :machine, GBrain.Brains.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def agents, do: @agents

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name, :agent])
    |> validate_required([:org_id, :name])
    |> validate_inclusion(:agent, @agents)
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = brain, attrs) do
    brain
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end
end
