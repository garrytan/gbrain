defmodule GBrain.Repo.Migrations.AddInferenceCapsToEntitlements do
  @moduledoc """
  Per-entitlement monthly dollar cap + a hard kill-switch.

  v1 ships a single window (monthly). Hourly + daily are a one-column
  alter away if anyone trips a single-call abuse spike — deferred until
  there's demonstrated need. See feedback_aggressive_v1_minimalism.md.

  `inference_shutoff_at` is set by an operator via
  `mix gbrain.<kind>.inference.shutoff` (or `clear_shutoff`); when
  non-null the proxy returns 429 regardless of caps.
  """
  use Ecto.Migration

  def change do
    for table <- [:memory_entitlements, :harness_entitlements] do
      alter table(table) do
        add :inference_cap_cents_monthly, :integer
        add :inference_shutoff_at, :utc_datetime_usec
        add :inference_shutoff_reason, :string
      end

      create index(table, [:inference_shutoff_at], where: "inference_shutoff_at IS NOT NULL")
    end
  end
end
