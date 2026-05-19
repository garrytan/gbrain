defmodule GBrain.Repo.Migrations.RenameThresholdToAllowance do
  @moduledoc """
  `harness_entitlements.threshold_cents` was the previous-shape attempt
  at metering — a "ceiling beyond which we pause this brain." The
  semantics have shifted to allowance: "this much is granted per cycle,
  resets each period, falls through to customer_credits when exhausted."
  See `docs/plans/stripe-metering.md`.

  The values already stored are semantically equivalent to the new
  meaning (per-cycle dollar amount per brain), so a rename preserves
  data. Plan loader + schema + every code reference flip in the same
  PR.

  Pure rename — reversible by inverting the same statement.
  """
  use Ecto.Migration

  def change do
    rename table(:harness_entitlements), :threshold_cents, to: :allowance_cents
  end
end
