defmodule GBrain.Memories.Entitlement do
  @moduledoc """
  Stripe subscription pointer for a Memory. 1:1 with `memories`.
  Created on Stripe checkout success; updated when the subscription
  changes (cancel, plan swap).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "memory_entitlements" do
    field :stripe_subscription_id, :string

    field :inference_cap_cents_monthly, :integer
    field :inference_shutoff_at, :utc_datetime_usec
    field :inference_shutoff_reason, :string

    belongs_to :memory, GBrain.Memories.Memory

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:memory_id, :stripe_subscription_id])
    |> validate_required([:memory_id])
    |> unique_constraint(:memory_id)
    |> unique_constraint(:stripe_subscription_id)
    |> foreign_key_constraint(:memory_id)
  end

  def update_changeset(%__MODULE__{} = entitlement, attrs) do
    entitlement
    |> cast(attrs, [:stripe_subscription_id])
    |> unique_constraint(:stripe_subscription_id)
  end
end
