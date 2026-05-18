defmodule GBrain.Inference.Anthropic.HarnessKey do
  @moduledoc """
  Junction row: a harness is currently using a specific Anthropic key.
  `harness_id` is the PK so at most one Anthropic key is attached per
  harness. The same `anthropic_key_id` can appear in many rows
  (one org key auto-attached to many harnesses in V1).
  """

  use Ecto.Schema
  import Ecto.Changeset

  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness
  alias GBrain.Inference.Anthropic.Key

  @type t :: %__MODULE__{}

  @primary_key false
  schema "harness_anthropic_keys" do
    belongs_to :harness, Harness, primary_key: true
    belongs_to :anthropic_key, Key, foreign_key: :anthropic_key_id
    belongs_to :attached_by, User, foreign_key: :attached_by_user_id

    field :attached_at, :utc_datetime_usec
  end

  @required ~w(harness_id anthropic_key_id)a
  @optional ~w(attached_by_user_id attached_at)a

  def changeset(attachment, attrs) do
    attachment
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:anthropic_key_id)
    |> foreign_key_constraint(:attached_by_user_id)
  end
end
