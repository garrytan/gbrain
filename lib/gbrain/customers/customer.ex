defmodule GBrain.Customers.Customer do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "customers" do
    field :stripe_customer_id, :string

    # BYOK — see docs/plans/byok.md. Nil provider = no key on file.
    field :inference_provider, :string
    field :inference_key_enc, GBrain.Encrypted.Binary
    field :inference_key_hint, :string
    field :inference_key_added_at, :utc_datetime_usec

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

  @doc """
  Update the BYOK key fields on an existing customer. The proxy reads
  these on every inbound inference request, so the four columns move
  together — never partially. Pass nil values for all four to clear.
  """
  def set_inference_key_changeset(%__MODULE__{} = customer, attrs) do
    customer
    |> cast(attrs, [
      :inference_provider,
      :inference_key_enc,
      :inference_key_hint,
      :inference_key_added_at
    ])
  end
end
