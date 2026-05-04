defmodule GBrain.Waitlist.Entry do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @statuses ~w(pending approved declined)a
  @sources ~w(post_signin provision_throttle)a

  schema "waitlist_entries" do
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :source, Ecto.Enum, values: @sources
    field :approved_at, :utc_datetime_usec
    field :notified_at, :utc_datetime_usec
    field :notes, :string

    belongs_to :user, GBrain.Accounts.User
    belongs_to :approved_by, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec)
  end

  def statuses, do: @statuses
  def sources, do: @sources

  def insert_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:user_id, :source, :status, :notes])
    |> validate_required([:user_id, :source])
    |> validate_inclusion(:status, @statuses)
    |> validate_inclusion(:source, @sources)
    |> unique_constraint(:user_id)
    |> foreign_key_constraint(:user_id)
  end

  def approve_changeset(%__MODULE__{} = entry, %{approved_by_id: by_id}) do
    entry
    |> cast(%{approved_by_id: by_id}, [:approved_by_id])
    |> put_change(:status, :approved)
    |> put_change(:approved_at, DateTime.utc_now())
    |> foreign_key_constraint(:approved_by_id)
  end
end
