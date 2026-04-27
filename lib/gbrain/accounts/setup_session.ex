defmodule GBrain.Accounts.SetupSession do
  use Ecto.Schema
  import Ecto.Changeset

  schema "setup_sessions" do
    field :ability_id, :string
    field :status, :string, default: "in_progress"

    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(session, attrs) do
    session
    |> cast(attrs, [:ability_id, :status, :user_id])
    |> validate_required([:ability_id, :user_id])
    |> validate_inclusion(:status, ~w(in_progress completed))
  end
end
