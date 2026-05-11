defmodule GBrain.Repo.Migrations.DropInferenceCaps do
  @moduledoc """
  Drops the never-used monthly cap column from both entitlement
  tables. The kill switch (`inference_shutoff_at` + `_reason`) stays
  — that's the actual operator surface for "this brain is burning a
  shitload, cut it off." A cost-based auto-cap was speculative
  infrastructure we never needed.
  """
  use Ecto.Migration

  def change do
    for table <- [:memory_entitlements, :harness_entitlements] do
      alter table(table) do
        remove :inference_cap_cents_monthly, :integer
      end
    end
  end
end
