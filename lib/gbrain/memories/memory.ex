defmodule GBrain.Memories.Memory do
  @moduledoc """
  A hosted gbrain instance — customer label "Brain". Owned by an org;
  paired 1:1 with a Stripe subscription (`Memories.Entitlement`) and a
  compute machine (`Memories.Machine`).

  The `runtime` field exists for symmetry with `Harness.agent` so the
  same shape ("which software runs in the box") works on both sides.
  Today the only legal value is `:gbrain` (upstream
  github.com/garrytan/gbrain).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @runtimes ~w(gbrain)a

  schema "memories" do
    field :name, :string
    field :runtime, Ecto.Enum, values: @runtimes, default: :gbrain

    belongs_to :org, GBrain.Orgs.Org
    has_one :entitlement, GBrain.Memories.Entitlement
    has_one :machine, GBrain.Memories.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def runtimes, do: @runtimes

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name, :runtime])
    |> validate_required([:org_id, :name])
    |> validate_inclusion(:runtime, @runtimes)
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = memory, attrs) do
    memory
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end
end
