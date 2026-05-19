defmodule GBrain.Repo.Migrations.CreateMeteringTables do
  @moduledoc """
  Schema for credit metering. See `docs/plans/stripe-metering.md`.

  Two buckets, two behaviors:

  - **Allowance** lives per-entitlement in `allowance_periods`. One row
    per (entitlement, billing cycle). `consumed_cents` is the only
    mutable column; updated via atomic UPDATE on each inference call.
    `allowance_cents` is snapshotted from the entitlement at period mint
    time so historical periods stay accurate even if the entitlement
    config changes.

  - **Customer credits** live per-org on `orgs.customer_credits_cents`
    as a running cache. Deposits (purchases, auto-recharges, admin
    grants, refunds) are recorded in `credit_transactions` as the audit
    ledger. Consumption rows live in `inference_usage` with
    `paid_from = 'customer_credits'` — never duplicated to a separate
    ledger.

  Aggregation:

  - `inference_daily(date, entitlement_id)` is the per-day rollup of
    `inference_usage.cost_cents`. Atomic UPSERT on insert. Enables
    revenue recognition + non-30-day billing cycles + analytics.
  - `allowance_periods.consumed_cents` is the per-period rollup.
    Maintained alongside `inference_usage` writes via Ecto.Multi.

  `stripe_webhook_events` provides idempotency for Stripe webhook
  delivery — unique constraint on `stripe_event_id` is the dedup key.

  Additive only: no existing data touched. Sibling migration handles
  the `harness_entitlements.threshold_cents` → `allowance_cents`
  rename.
  """
  use Ecto.Migration

  def change do
    create table(:allowance_periods) do
      add :entitlement_id, references(:harness_entitlements, on_delete: :restrict), null: false
      add :period_start_at, :utc_datetime_usec, null: false
      add :period_end_at, :utc_datetime_usec, null: false
      add :allowance_cents, :integer, null: false
      add :consumed_cents, :integer, null: false, default: 0
      add :stripe_invoice_id, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:allowance_periods, [:entitlement_id, :period_start_at])
    create index(:allowance_periods, [:entitlement_id, :period_end_at])

    create table(:inference_daily) do
      add :date, :date, null: false
      add :entitlement_id, references(:harness_entitlements, on_delete: :restrict), null: false
      add :allowance_period_id, references(:allowance_periods, on_delete: :restrict)
      add :cost_cents, :integer, null: false, default: 0
      add :call_count, :integer, null: false, default: 0

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:inference_daily, [:date, :entitlement_id])
    create index(:inference_daily, [:allowance_period_id])

    create table(:credit_transactions) do
      add :org_id, references(:orgs, on_delete: :restrict), null: false
      add :kind, :string, null: false
      add :amount_cents, :integer, null: false
      add :source, :string, null: false
      add :stripe_payment_intent_id, :string
      add :stripe_charge_id, :string
      add :idempotency_key, :string, null: false
      add :metadata, :map, null: false, default: %{}

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create unique_index(:credit_transactions, [:idempotency_key])
    create index(:credit_transactions, [:org_id, :inserted_at])

    create table(:stripe_webhook_events, primary_key: false) do
      add :stripe_event_id, :string, primary_key: true
      add :event_type, :string, null: false
      add :processed_at, :utc_datetime_usec, null: false
      add :raw_event, :map, null: false
    end

    create index(:stripe_webhook_events, [:event_type, :processed_at])

    alter table(:orgs) do
      add :customer_credits_cents, :integer, null: false, default: 0
      add :auto_recharge_enabled, :boolean, null: false, default: true
      add :auto_recharge_below_cents, :integer, null: false, default: 2000
      add :fraud_hold_until, :utc_datetime_usec
      add :credit_frozen, :boolean, null: false, default: false
      add :credit_frozen_reason, :string
    end

    alter table(:inference_usage) do
      add :allowance_period_id, references(:allowance_periods, on_delete: :restrict)
      add :paid_from, :string
      add :cost_cents, :integer
    end

    create index(:inference_usage, [:allowance_period_id])
  end
end
