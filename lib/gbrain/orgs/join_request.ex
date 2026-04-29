defmodule GBrain.Orgs.JoinRequest do
  @moduledoc """
  A user's request to join an org via the org's invite link.

  Lifecycle: `:pending` → `:approved` (membership created) or `:denied`.
  Pending rows expire at `expires_at`; approved/denied rows stay
  indefinitely as the audit trail of who decided what, when.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @statuses ~w(pending approved denied)a

  schema "org_join_requests" do
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :expires_at, :utc_datetime_usec
    field :decided_at, :utc_datetime_usec

    belongs_to :org, GBrain.Orgs.Org
    belongs_to :user, GBrain.Accounts.User
    belongs_to :decided_by, GBrain.Accounts.User, foreign_key: :decided_by_user_id

    timestamps(type: :utc_datetime_usec)
  end

  def statuses, do: @statuses

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :user_id, :expires_at])
    |> put_change(:status, :pending)
    |> validate_required([:org_id, :user_id, :expires_at])
    |> unique_constraint([:org_id, :user_id], name: :org_join_requests_pending_idx)
    |> foreign_key_constraint(:org_id)
    |> foreign_key_constraint(:user_id)
  end

  def renew_changeset(%__MODULE__{} = request, expires_at) do
    request
    |> cast(%{expires_at: expires_at}, [:expires_at])
    |> validate_required([:expires_at])
  end

  def decide_changeset(%__MODULE__{} = request, status, decided_by_user_id, decided_at)
      when status in [:approved, :denied] do
    request
    |> cast(
      %{status: status, decided_by_user_id: decided_by_user_id, decided_at: decided_at},
      [:status, :decided_by_user_id, :decided_at]
    )
    |> validate_required([:status, :decided_at])
    |> validate_inclusion(:status, [:approved, :denied])
  end
end
