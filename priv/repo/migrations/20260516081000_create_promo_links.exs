defmodule GBrain.Repo.Migrations.CreatePromoLinks do
  @moduledoc """
  Per-person comp / trial redemption tokens. One row per unique URL
  we hand out. Single-use: once `redeemed_by_user_id` is set, the
  URL provisions nothing further and just redirects the original
  redeemer back to their harness.

    * `token` — random URL-safe id baked into the URL
    * `label` — optional human note ("hackathon-2026 row 17") for
      ops; not shown to the redeemer
    * `plan_id` — which `priv/plans/<id>/plan.md` tier the comp
      harness gets sized as
    * `trial_days` — set `harness_entitlements.trial_ends_at` to
      `now + trial_days` on redemption
    * `byok` — when true, the resulting harness is flagged BYOK so
      the inference proxy uses the customer's own API key
    * `redeemed_by_user_id` / `redeemed_at` — set on first
      redemption. Subsequent visits to the same URL are no-ops
      (the redeemer is redirected to the harness they already got)
  """
  use Ecto.Migration

  def change do
    create table(:promo_links) do
      add :token, :string, null: false
      add :label, :string
      add :plan_id, :string, null: false
      add :trial_days, :integer, null: false
      add :byok, :boolean, null: false, default: false

      add :redeemed_by_user_id, references(:users, on_delete: :nilify_all)
      add :redeemed_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:promo_links, [:token])
    create index(:promo_links, [:redeemed_by_user_id])
  end
end
