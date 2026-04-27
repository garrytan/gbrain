defmodule GBrain.Repo.Migrations.AddBillingFieldsToTenants do
  use Ecto.Migration

  def change do
    alter table(:tenants) do
      add :ability, :string
      add :stripe_subscription_id, :string
      add :stripe_customer_id, :string
    end

    create unique_index(:tenants, [:stripe_subscription_id])
  end
end
