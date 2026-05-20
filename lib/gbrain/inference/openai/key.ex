defmodule GBrain.Inference.OpenAI.Key do
  @moduledoc """
  An OpenAI key row. See `GBrain.Inference.Anthropic.Key` for the
  full custodian model — same shape over here.

    * Platform row: `custodian_org_id` IS NULL; bytes live in env.
    * Customer row: `custodian_org_id` set; bytes Cloak-encrypted.
  """

  use Ecto.Schema
  import Ecto.Changeset
  import Ecto.Query

  alias GBrain.Accounts.User
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  @type t :: %__MODULE__{}

  schema "openai_keys" do
    field :encrypted_key, GBrain.Encrypted.Binary
    field :key_hint, :string
    field :label, :string
    field :key_hash, :binary
    field :deleted_at, :utc_datetime_usec

    field :last_upstream_error_at, :utc_datetime_usec
    field :last_upstream_error_msg, :string

    belongs_to :custodian_org, Org, foreign_key: :custodian_org_id
    belongs_to :added_by, User, foreign_key: :added_by_user_id

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required_for_customer ~w(encrypted_key custodian_org_id key_hint key_hash)a
  @optional ~w(added_by_user_id label deleted_at last_upstream_error_at last_upstream_error_msg)a

  def changeset(key, attrs) do
    key
    |> cast(attrs, @required_for_customer ++ @optional)
    |> validate_required(@required_for_customer)
    |> unique_constraint([:custodian_org_id, :key_hash],
      name: :openai_keys_one_active_key_per_org
    )
    |> foreign_key_constraint(:custodian_org_id)
    |> foreign_key_constraint(:added_by_user_id)
  end

  def soft_delete_changeset(%__MODULE__{} = key) do
    change(key, deleted_at: DateTime.utc_now())
  end

  @spec platform?(t()) :: boolean()
  def platform?(%__MODULE__{custodian_org_id: nil}), do: true
  def platform?(%__MODULE__{}), do: false

  @spec customer?(t()) :: boolean()
  def customer?(%__MODULE__{} = key), do: not platform?(key)

  @spec type(t()) :: :platform | :customer
  def type(%__MODULE__{} = key), do: if(platform?(key), do: :platform, else: :customer)

  @spec platform() :: t()
  def platform do
    case Repo.one(from(k in __MODULE__, where: is_nil(k.custodian_org_id), limit: 1)) do
      %__MODULE__{} = row ->
        row

      nil ->
        raise "openai platform key row missing — seed migration didn't run? " <>
                "Run `mix ecto.migrate` and re-check."
    end
  end

  @spec customers_query() :: Ecto.Query.t()
  def customers_query, do: from(k in __MODULE__, where: not is_nil(k.custodian_org_id))
end
