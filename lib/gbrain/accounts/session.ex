defmodule GBrain.Accounts.Session do
  @moduledoc """
  A signed-in instance — one row per "this user is signed in here right
  now." See `docs/identity-model.md` for the model.

  Cardinality:
    * One user has many sessions (one per device they're signed in on).
    * A device-cookie holds many session ids (one per account on the
      browser). The cookie owns the list; this table owns the user
      binding + revocation + audit metadata.

  A session is "alive" when `revoked_at` is `nil`. Revocation is a
  soft-delete: we keep the row so the "your devices" history is
  preserved and revoked rows can't be re-used by stuffing the id into
  another cookie.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "sessions" do
    field :user_agent, :string
    field :signed_in_from_ip, :string
    field :revoked_at, :utc_datetime_usec
    field :last_seen_at, :utc_datetime_usec

    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    now = DateTime.utc_now()

    %__MODULE__{}
    |> cast(attrs, [:user_id, :user_agent, :signed_in_from_ip])
    |> validate_required([:user_id])
    |> put_change(:last_seen_at, now)
    |> foreign_key_constraint(:user_id)
  end

  @doc "True when the session is alive (not revoked)."
  @spec active?(t()) :: boolean()
  def active?(%__MODULE__{revoked_at: nil}), do: true
  def active?(%__MODULE__{}), do: false
end
