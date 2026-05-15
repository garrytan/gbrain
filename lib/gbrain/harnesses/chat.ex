defmodule GBrain.Harnesses.Chat do
  @moduledoc """
  A named chat thread inside a harness. Backed by an arbitrary
  OpenClaw `sessionId` string that the gateway uses as the key for
  its persistent transcript file on disk.

  `name` stays nil until human-renamed or auto-titled — the UI shows
  "New chat" as the placeholder.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "harness_chats" do
    field :name, :string
    field :openclaw_session_id, :string
    field :last_active_at, :utc_datetime

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps()
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :name, :openclaw_session_id, :last_active_at])
    |> validate_required([:harness_id, :openclaw_session_id, :last_active_at])
    |> validate_length(:name, max: 200)
    |> unique_constraint(:openclaw_session_id)
    |> foreign_key_constraint(:harness_id)
  end

  def rename_changeset(chat, name) do
    chat
    |> cast(%{name: name}, [:name])
    |> update_change(:name, fn
      nil -> nil
      str -> str |> String.trim() |> blank_to_nil()
    end)
    |> validate_length(:name, max: 200)
  end

  def touch_changeset(chat) do
    chat
    |> change(%{last_active_at: DateTime.utc_now() |> DateTime.truncate(:second)})
  end

  defp blank_to_nil(""), do: nil
  defp blank_to_nil(s), do: s
end
