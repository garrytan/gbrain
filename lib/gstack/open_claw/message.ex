defmodule GStack.OpenClaw.Message do
  @moduledoc """
  A row in a brain's chat transcript. The OpenClaw gateway keeps the
  authoritative transcript on disk inside the container; this table
  is a fast-render cache + multi-player attribution layer.

    role :user      — `user_id` set; that human sent this message
    role :assistant — `user_id` null; the agent's reply

  Terminology mirrors openclaw's (`user`/`assistant`); UI copy can
  still call it "the brain" — only the database speaks the agent's
  language.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @roles ~w(user assistant)a

  schema "openclaw_messages" do
    field :role, Ecto.Enum, values: @roles
    field :content, :string

    belongs_to :brain, GStack.Brains.Brain
    belongs_to :user, GStack.Accounts.User

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def roles, do: @roles

  def user_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :user_id, :content])
    |> put_change(:role, :user)
    |> validate_required([:brain_id, :user_id, :content])
    |> validate_length(:content, min: 1, max: 32_000)
    |> foreign_key_constraint(:brain_id)
    |> foreign_key_constraint(:user_id)
  end

  def assistant_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :content])
    |> put_change(:role, :assistant)
    |> validate_required([:brain_id, :content])
    |> validate_length(:content, min: 1, max: 64_000)
    |> foreign_key_constraint(:brain_id)
  end
end
