defmodule GBrain.Repo.Migrations.AddTrialEndsAtToHarnessEntitlements do
  @moduledoc """
  Tracks when a comp / trial entitlement is supposed to expire. Set
  by the promo-link redemption flow (`GBrainWeb.Promo.PromoController`)
  and by `mix gbrain.harness.provision TRIAL_DAYS=N`. Cleanup of
  expired trials happens via a separate mix task / Oban job — the
  column is the timestamp, not the enforcement.

  Nullable: regular paid entitlements have no trial.
  """
  use Ecto.Migration

  def change do
    alter table(:harness_entitlements) do
      add :trial_ends_at, :utc_datetime_usec
    end
  end
end
