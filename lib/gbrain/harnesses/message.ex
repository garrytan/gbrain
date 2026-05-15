defmodule GBrain.Harnesses.Message do
  @moduledoc """
  A row in a brain's chat stream. The OpenClaw gateway keeps the
  authoritative transcript on disk inside the container; this table
  is a fast-render cache + multi-player attribution layered on top.

    role :user      — `user_id` set; that human sent this message
    role :assistant — `user_id` null; the agent's reply
    role :system    — `user_id` null; chat-stream metadata (errors,
                       lifecycle events, "X joined", etc.) — Slack-style
                       inline system messages, owned by us not by the
                       agent. Rendered distinctly so it never looks like
                       the brain is talking.

  Terminology mirrors openclaw's (`user`/`assistant`); UI copy can
  still call it "the brain" — only the database speaks the agent's
  language.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @roles ~w(user assistant system)a

  schema "openclaw_messages" do
    field :role, Ecto.Enum, values: @roles
    field :content, :string

    belongs_to :harness, GBrain.Harnesses.Harness
    belongs_to :chat, GBrain.Harnesses.Chat
    belongs_to :user, GBrain.Accounts.User

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def roles, do: @roles

  def user_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :chat_id, :user_id, :content])
    |> put_change(:role, :user)
    |> validate_required([:harness_id, :chat_id, :user_id, :content])
    |> validate_length(:content, min: 1, max: 32_000)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:chat_id)
    |> foreign_key_constraint(:user_id)
  end

  def assistant_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :chat_id, :content])
    |> put_change(:role, :assistant)
    |> validate_required([:harness_id, :chat_id, :content])
    |> validate_length(:content, min: 1, max: 64_000)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:chat_id)
  end

  def system_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :chat_id, :content])
    |> put_change(:role, :system)
    |> validate_required([:harness_id, :chat_id, :content])
    |> validate_length(:content, min: 1, max: 4_000)
    |> foreign_key_constraint(:harness_id)
    |> foreign_key_constraint(:chat_id)
  end
end
