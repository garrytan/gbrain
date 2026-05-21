defmodule GBrain.Timeline.Approval do
  @moduledoc """
  Body for `event_type: :approval` — the agent has paused mid-turn and
  is asking a human to approve or deny a pending tool call. The
  `action_id` is the agent-side handle that lets resolution flow back
  through `GBrain.Agent.resolve_action/3` to the right tool call.

  State machine:

      :pending → :approved | :denied | :expired

  `resolved_at` + `resolved_by_user_id` are set when state ≠ pending.
  Expiry is enforced by a separate sweeper, not by reads (so a stale
  pending row still renders as pending until the sweeper flips it).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @states ~w(pending approved denied expired)a

  schema "timeline_approvals" do
    field :action_id, :string
    field :prompt, :string
    field :state, Ecto.Enum, values: @states, default: :pending
    belongs_to :resolved_by_user, GBrain.Accounts.User
    field :resolved_at, :utc_datetime_usec
    field :expires_at, :utc_datetime_usec

    timestamps(type: :utc_datetime_usec)
  end

  def states, do: @states

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:action_id, :prompt, :expires_at])
    |> validate_required([:action_id, :prompt, :expires_at])
    |> unique_constraint(:action_id)
  end

  @doc """
  Build a changeset that flips a pending approval to `:approved` or
  `:denied`, attributing the resolution to `user_id` at `now`.

  Guard-enforced choice keeps callers honest — `:pending` and
  `:expired` can't be expressed here at all. The sweeper uses
  `expire_changeset/2` for `:expired`.
  """
  def resolve_changeset(body, choice, user_id, now \\ DateTime.utc_now())
      when choice in [:approved, :denied] do
    body
    |> change(state: choice, resolved_by_user_id: user_id, resolved_at: now)
    |> foreign_key_constraint(:resolved_by_user_id)
  end

  def expire_changeset(body, now \\ DateTime.utc_now()) do
    change(body, state: :expired, resolved_at: now)
  end
end
