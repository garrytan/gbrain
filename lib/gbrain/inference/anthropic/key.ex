defmodule GBrain.Inference.Anthropic.Key do
  @moduledoc """
  A customer-provided Anthropic API key, owned by an org.

  System (platform) keys live in env, not in this table. Every row here
  belongs to a customer.

  Rotation = soft-delete + insert new. Hard-delete is allowed for
  compliance asks but not the normal path; `inference_usage` rows
  attribute to the org via `paid_by_org_id` (not to a specific key
  row) so deletions don't corrupt historical attribution.
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Accounts.User
  alias GBrain.Orgs.Org

  @type t :: %__MODULE__{}

  schema "anthropic_keys" do
    field :encrypted_key, GBrain.Encrypted.Binary
    field :key_hint, :string
    field :label, :string
    field :key_hash, :binary
    field :deleted_at, :utc_datetime_usec

    # Stamped by the inference proxy on a 4xx from Anthropic; cleared
    # on the next 2xx. Surfaced on the workspace BYOK settings page so
    # a customer whose key ran out of provider credit sees the real
    # reason instead of "Couldn't reach this brain."
    field :last_upstream_error_at, :utc_datetime_usec
    field :last_upstream_error_msg, :string

    belongs_to :owner_org, Org, foreign_key: :owner_org_id
    belongs_to :added_by, User, foreign_key: :added_by_user_id

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(encrypted_key owner_org_id key_hint key_hash)a
  @optional ~w(added_by_user_id label deleted_at last_upstream_error_at last_upstream_error_msg)a

  def changeset(key, attrs) do
    key
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> unique_constraint([:owner_org_id, :key_hash],
      name: :anthropic_keys_one_active_key_per_org
    )
    |> foreign_key_constraint(:owner_org_id)
    |> foreign_key_constraint(:added_by_user_id)
  end

  def soft_delete_changeset(%__MODULE__{} = key) do
    change(key, deleted_at: DateTime.utc_now())
  end
end
