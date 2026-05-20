defmodule GBrain.Inference.Anthropic.Key do
  @moduledoc """
  An Anthropic key row. Two flavors discriminated by `custodian_org_id`:

    * **Platform key** — `custodian_org_id` is `NULL`. The platform
      (gbrain) holds custody; the key bytes live in env
      (`config :gbrain, anthropic_api_key: ...`), not in `encrypted_key`.
      Exactly one platform row per provider, seeded by the migration.

    * **Customer key** — `custodian_org_id` references the org that
      holds custody. The org's payor pasted the credential; we hold
      it on their behalf (Cloak-encrypted in `encrypted_key`).

  Use `platform?/1`, `customer?/1`, and `type/1` to discriminate in
  code rather than checking `custodian_org_id` directly — the helpers
  make the intent obvious at every call site.

  Rotation of customer keys = soft-delete + insert new. Platform rows
  are never deleted.
  """

  use Ecto.Schema
  import Ecto.Changeset
  import Ecto.Query

  alias GBrain.Accounts.User
  alias GBrain.Orgs.Org
  alias GBrain.Repo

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

    belongs_to :custodian_org, Org, foreign_key: :custodian_org_id
    belongs_to :added_by, User, foreign_key: :added_by_user_id

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required_for_customer ~w(encrypted_key custodian_org_id key_hint key_hash)a
  @optional ~w(added_by_user_id label deleted_at last_upstream_error_at last_upstream_error_msg)a

  @doc """
  Changeset for inserting/updating a CUSTOMER key. Platform rows
  are seeded by the migration and never modified through the
  changeset path.
  """
  def changeset(key, attrs) do
    key
    |> cast(attrs, @required_for_customer ++ @optional)
    |> validate_required(@required_for_customer)
    |> unique_constraint([:custodian_org_id, :key_hash],
      name: :anthropic_keys_one_active_key_per_org
    )
    |> foreign_key_constraint(:custodian_org_id)
    |> foreign_key_constraint(:added_by_user_id)
  end

  def soft_delete_changeset(%__MODULE__{} = key) do
    change(key, deleted_at: DateTime.utc_now())
  end

  # ── Custodian discriminators ───────────────────────────────────────

  @doc "True when this key is the platform's (custodian held by gbrain)."
  @spec platform?(t()) :: boolean()
  def platform?(%__MODULE__{custodian_org_id: nil}), do: true
  def platform?(%__MODULE__{}), do: false

  @doc "True when this key is a customer-supplied credential."
  @spec customer?(t()) :: boolean()
  def customer?(%__MODULE__{} = key), do: not platform?(key)

  @doc """
  Discriminator atom for `case` statements:

      case Key.type(key) do
        :platform -> use_env_key()
        :customer -> use_decrypted(key)
      end
  """
  @spec type(t()) :: :platform | :customer
  def type(%__MODULE__{} = key), do: if(platform?(key), do: :platform, else: :customer)

  @doc """
  The single platform row for this provider, fetched from the DB.
  Seeded by the migration; this assumes it exists. Used by the
  provisioner / backfill to find the row to point at.
  """
  @spec platform() :: t()
  def platform do
    case Repo.one(from(k in __MODULE__, where: is_nil(k.custodian_org_id), limit: 1)) do
      %__MODULE__{} = row ->
        row

      nil ->
        raise "anthropic platform key row missing — seed migration didn't run? " <>
                "Run `mix ecto.migrate` and re-check."
    end
  end

  @doc """
  Customer keys only — used by account/ministry views that should
  never show the platform row. Filters out `custodian_org_id IS NULL`.
  """
  @spec customers_query() :: Ecto.Query.t()
  def customers_query, do: from(k in __MODULE__, where: not is_nil(k.custodian_org_id))
end
