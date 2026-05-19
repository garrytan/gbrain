defmodule GBrain.Credits.StripeWebhookEvent do
  @moduledoc """
  Idempotency record for Stripe webhook delivery. Every webhook handler
  first attempts `Repo.insert/1` of a row keyed on Stripe's `event.id`
  — the unique primary key gates duplicate processing. If the insert
  conflicts (Stripe redelivered), the handler bails without re-running
  its side effects.

  See `GBrainWeb.Billing.WebhookController` and the webhook idempotency
  section of `docs/plans/stripe-metering.md`.
  """
  use Ecto.Schema
  import Ecto.Changeset

  @primary_key {:stripe_event_id, :string, autogenerate: false}

  @type t :: %__MODULE__{}

  schema "stripe_webhook_events" do
    field :event_type, :string
    field :processed_at, :utc_datetime_usec
    field :raw_event, :map
  end

  @required ~w(stripe_event_id event_type processed_at raw_event)a

  def changeset(event, attrs) do
    event
    |> cast(attrs, @required)
    |> validate_required(@required)
    |> unique_constraint(:stripe_event_id, name: "stripe_webhook_events_pkey")
  end
end
