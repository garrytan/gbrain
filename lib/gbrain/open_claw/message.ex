defmodule GBrain.OpenClaw.Message do
  @moduledoc """
  A row in a brain's chat stream. The OpenClaw gateway keeps the
  authoritative transcript on disk inside the container; this table
  is a fast-render cache + multi-player attribution + agent-activity
  log layered on top.

    role :user        — `user_id` set; that human sent this message
    role :assistant   — `user_id` null; the agent's reply
    role :system      — `user_id` null; chat-stream metadata (errors,
                         lifecycle events, "X joined", etc.) — Slack-style
                         inline system messages, owned by us not by the
                         agent. Rendered distinctly so it never looks like
                         the brain is talking.
    role :agent_event — `user_id` null; one reasoning step emitted by the
                         agent during a run (tool call, partial thought,
                         status transition). `content` is the user-facing
                         verb ("Reading taxcolp.ccctcc.us"); `run_id`
                         groups events from the same run; `meta` carries
                         the AgentEvent kind + agent-specific payload.
                         Rendered inside a collapsible details block in
                         the chat thread so casual users get magic-helper
                         feel, power users see the trail.

  Terminology mirrors openclaw's (`user`/`assistant`); UI copy can
  still call it "the brain" — only the database speaks the agent's
  language.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @roles ~w(user assistant system agent_event)a

  schema "openclaw_messages" do
    field :role, Ecto.Enum, values: @roles
    field :content, :string
    field :run_id, :string
    field :meta, :map, default: %{}

    belongs_to :brain, GBrain.Brains.Brain
    belongs_to :user, GBrain.Accounts.User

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

  def system_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :content])
    |> put_change(:role, :system)
    |> validate_required([:brain_id, :content])
    |> validate_length(:content, min: 1, max: 4_000)
    |> foreign_key_constraint(:brain_id)
  end

  def agent_event_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :content, :run_id, :meta])
    |> put_change(:role, :agent_event)
    |> validate_required([:brain_id, :content])
    |> validate_length(:content, min: 1, max: 16_000)
    |> foreign_key_constraint(:brain_id)
  end
end
