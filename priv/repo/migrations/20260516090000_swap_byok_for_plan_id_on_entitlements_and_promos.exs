defmodule GBrain.Repo.Migrations.SwapByokForPlanIdOnEntitlementsAndPromos do
  @moduledoc """
  Replaces the short-lived `byok` boolean on `harness_entitlements` and
  `promo_links` with a `plan_id` string that points at a `priv/plans/<id>/plan.md`
  tier. BYOK-ness now lives on the plan file
  (`inference.byok: true|false`), so adding a new tier with different
  inference semantics is a folder PR, not a schema change.

  Both `byok` columns were added in the same session (20260516081000,
  20260516081500); nothing references them in customer state yet, so
  dropping them is safe.
  """
  use Ecto.Migration

  def change do
    alter table(:harness_entitlements) do
      remove :byok, :boolean, null: false, default: false
      add :plan_id, :string
    end

    alter table(:promo_links) do
      remove :byok, :boolean, null: false, default: false
    end
  end
end
