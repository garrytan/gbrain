defmodule GStack.Orgs.Org do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @slug_regex ~r/^[a-z0-9][a-z0-9-]{1,62}$/

  schema "orgs" do
    field :name, :string
    field :slug, :string

    belongs_to :payor_user, GStack.Accounts.User, foreign_key: :payor_user_id
    has_many :memberships, GStack.Orgs.Membership

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:name, :slug, :payor_user_id])
    |> validate_required([:name, :slug])
    |> validate_format(:slug, @slug_regex,
      message: "must be lowercase alphanumeric with dashes, 2-63 chars"
    )
    |> unique_constraint(:slug)
    |> foreign_key_constraint(:payor_user_id)
  end

  def update_changeset(%__MODULE__{} = org, attrs) do
    org
    |> cast(attrs, [:name, :payor_user_id])
    |> validate_required([:name])
    |> foreign_key_constraint(:payor_user_id)
  end
end
