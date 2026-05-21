defmodule GBrain.Timeline.CreditAlert do
  @moduledoc """
  Body for `event_type: :credit_alert` — the brain's billing context
  posted a credit-running-low or credit-exhausted event into the
  timeline. State flips from `:open` to `:resolved` once the customer
  tops up (billing webhook hook).

  Replaces the literal-string `:system` rows we'd been writing
  ("you're low on credits", "credits exhausted"). The renderer pairs
  this body with an inline topup CTA pointing at existing Stripe
  Checkout.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @levels ~w(nudge exhausted)a
  @states ~w(open resolved)a

  schema "timeline_credit_alerts" do
    field :level, Ecto.Enum, values: @levels
    # Frozen snapshot of the credit balance at event time; billing
    # context decides the unit (today: cents).
    field :credit_balance_at_event, :integer
    field :state, Ecto.Enum, values: @states, default: :open
    field :resolved_at, :utc_datetime_usec

    timestamps(type: :utc_datetime_usec)
  end

  def levels, do: @levels
  def states, do: @states

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:level, :credit_balance_at_event])
    |> validate_required([:level])
  end

  def resolve_changeset(body) do
    body
    |> change(%{state: :resolved, resolved_at: DateTime.utc_now()})
  end
end
