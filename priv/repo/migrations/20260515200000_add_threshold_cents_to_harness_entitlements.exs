defmodule GBrain.Repo.Migrations.AddThresholdCentsToHarnessEntitlements do
  @moduledoc """
  Stamps the per-plan inference threshold onto each entitlement row so
  the proxy can read it without crossing back into the plan catalog on
  every request. Nullable: existing rows (pre-launch) read nil and fall
  through to the system-wide floor at `:gbrain, :inference,
  :max_threshold_cents`.

  Source of truth is the plan's frontmatter
  (`priv/plans/<id>/plan.md` → `inference.threshold_cents`); the value
  is copied here at checkout-success. Editing plan-md mid-cycle does
  not retroactively change an existing customer's threshold — they
  keep what they signed up with until plan change (which we don't
  ship yet). That's the correct semantics: a markdown edit shouldn't
  silently raise someone's spend cap.
  """
  use Ecto.Migration

  def change do
    alter table(:harness_entitlements) do
      add :threshold_cents, :integer
    end
  end
end
