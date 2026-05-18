defmodule GBrain.Customers.Customer do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "customers" do
    field :stripe_customer_id, :string

    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:user_id, :stripe_customer_id])
    |> validate_required([:user_id, :stripe_customer_id])
    |> unique_constraint(:user_id)
    |> unique_constraint(:stripe_customer_id)
    |> foreign_key_constraint(:user_id)
  end
end
