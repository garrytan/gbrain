defmodule GBrain.Repo.Migrations.CascadeMeteringFks do
  @moduledoc """
  Flip every metering-tier FK from `ON DELETE RESTRICT` to
  `ON DELETE CASCADE`. The original `:restrict` choice was a
  defensive default ("don't let billing audit data evaporate
  silently"), but it had a worse failure mode: paying customers
  ended up stuck on "Tearing down" because `Repo.delete(harness)`
  hit a constraint error 5 retries deep before Oban gave up.

  Stripe is the authoritative ledger; our `credit_transactions`
  table is a cache of what Stripe already recorded. Per-call
  detail in `inference_usage` is orphan-shaped once its parent
  is gone (operator analytics use the daily rollup, which itself
  hangs off the entitlement). A user clicking "delete my org"
  should mean exactly that.

  Each FK is a DROP + ADD pair — Postgres has no `ALTER ... ON
  DELETE` in place. Done inside the migration's implicit
  transaction so there's no window where the constraint is missing.
  """
  use Ecto.Migration

  # {table, column, ref_table} — drop/recreate FKs for each.
  @cascades [
    {:inference_usage, :harness_id, :harnesses},
    {:inference_usage, :paid_by_org_id, :orgs},
    {:inference_usage, :allowance_period_id, :allowance_periods},
    {:allowance_periods, :entitlement_id, :harness_entitlements},
    {:inference_daily, :entitlement_id, :harness_entitlements},
    {:inference_daily, :allowance_period_id, :allowance_periods},
    {:credit_transactions, :org_id, :orgs},
    {:anthropic_keys, :owner_org_id, :orgs},
    {:openai_keys, :owner_org_id, :orgs}
  ]

  def up do
    for {table, column, ref} <- @cascades do
      flip_to(table, column, ref, "CASCADE")
    end
  end

  def down do
    for {table, column, ref} <- @cascades do
      flip_to(table, column, ref, "RESTRICT")
    end
  end

  defp flip_to(table, column, ref, action) do
    constraint = "#{table}_#{column}_fkey"

    execute("ALTER TABLE #{table} DROP CONSTRAINT #{constraint}")

    execute("""
    ALTER TABLE #{table}
      ADD CONSTRAINT #{constraint}
      FOREIGN KEY (#{column})
      REFERENCES #{ref}(id)
      ON DELETE #{action}
    """)
  end
end
