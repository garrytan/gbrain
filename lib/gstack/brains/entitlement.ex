defmodule GStack.Brains.Entitlement do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "brain_entitlements" do
    field :stripe_subscription_id, :string

    belongs_to :brain, GStack.Brains.Brain

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :stripe_subscription_id])
    |> validate_required([:brain_id])
    |> unique_constraint(:brain_id)
    |> unique_constraint(:stripe_subscription_id)
    |> foreign_key_constraint(:brain_id)
  end

  def update_changeset(%__MODULE__{} = entitlement, attrs) do
    entitlement
    |> cast(attrs, [:stripe_subscription_id])
    |> unique_constraint(:stripe_subscription_id)
  end
end
