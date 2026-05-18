defmodule GBrain.Inference.Key do
  @moduledoc """
  An upstream provider credential. Immutable; rotation = new row,
  soft-delete the prior. Hard-delete is never allowed — `inference_usage`
  rows FK reference here via `ON DELETE RESTRICT`.

    * **system** rows: `encrypted_key` is NULL, `owner_user_id` is NULL.
      The real key lives in env via Application config; this row exists
      so usage can carry an authoritative FK. The `key_hint` is set to
      the last-4 of the env key at boot (see `Inference.Keys.ensure_system_rows/0`).

    * **customer** rows: `encrypted_key` is the Cloak-encrypted BYOK
      credential; `owner_user_id` is the user who pasted it. Same
      vault as `harnesses.proxy_token_enc`.

  Rotation flow: `Inference.Keys.set_byok/3` soft-deletes the current
  active customer row for `(user, provider)` and inserts a new active
  row carrying the new key.
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Accounts.User

  @type t :: %__MODULE__{}

  @sources ~w(system customer)
  @providers ~w(anthropic openai)

  schema "inference_keys" do
    field :provider, :string
    field :key_source, :string
    field :encrypted_key, GBrain.Encrypted.Binary
    field :key_hint, :string
    field :label, :string

    field :deleted_at, :utc_datetime_usec

    belongs_to :owner, User, foreign_key: :owner_user_id

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(provider key_source key_hint)a
  @optional ~w(encrypted_key owner_user_id label)a

  def changeset(key, attrs) do
    key
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> validate_inclusion(:provider, @providers)
    |> validate_inclusion(:key_source, @sources)
    |> check_source_owner_consistency()
  end

  def soft_delete_changeset(key) do
    change(key, deleted_at: DateTime.utc_now())
  end

  def sources, do: @sources
  def providers, do: @providers

  defp check_source_owner_consistency(changeset) do
    src = get_field(changeset, :key_source)
    owner = get_field(changeset, :owner_user_id)

    case {src, owner} do
      {"system", nil} ->
        changeset

      {"system", _} ->
        add_error(changeset, :owner_user_id, "must be nil for system keys")

      {"customer", nil} ->
        add_error(changeset, :owner_user_id, "is required for customer keys")

      {"customer", _} ->
        changeset

      _ ->
        changeset
    end
  end
end
