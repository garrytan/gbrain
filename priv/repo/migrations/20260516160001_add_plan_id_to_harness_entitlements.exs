defmodule GBrain.Repo.Migrations.AddPlanIdToHarnessEntitlements do
  use Ecto.Migration

  # Which plan the harness was provisioned under. Read by
  # `Harnesses.plan_for/1` to resolve docker.image, fly.size, the
  # inference.byok flag, etc. Until this column existed, plan_for/1
  # hardcoded "explorer", which made any plan-selection at checkout
  # cosmetic. See docs/plans/byok.md.
  #
  # Nullable for legacy rows provisioned before this column existed —
  # plan_for/1 falls back to "explorer" when nil to keep them working.
  def change do
    alter table(:harness_entitlements) do
      add :plan_id, :string
    end
  end
end
