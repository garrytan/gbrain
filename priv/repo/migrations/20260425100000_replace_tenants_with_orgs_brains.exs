defmodule GBrain.Repo.Migrations.ReplaceTenantsWithOrgsBrains do
  use Ecto.Migration

  @moduledoc """
  Replaces the single `tenants` table (which mashed business identity,
  billing state, and compute state into one row) with a normalized
  schema:

    customers          — Stripe customer per user (created on first payment)
    orgs               — billing + membership unit; payor_user_id is responsible
    org_memberships    — user ↔ org with role (admin | member)
    brains             — runtime instance owned by an org
    brain_entitlements — per-brain Stripe subscription link
    machines           — compute layer (1:1 with brain at any moment)
    machine_fly_details — Fly-adapter-specific metadata

  Plus drops `token_mint_audit` (mcp_token concept retired — runtimes will
  not call back to mothership in V1; if a future feature needs that, the
  token will be named for what it does, not for a protocol).

  Drops `tenants` (no production data).
  """

  def up do
    drop_if_exists table(:enrichment_audit)
    drop_if_exists table(:token_mint_audit)
    drop table(:tenants)

    create table(:customers) do
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :stripe_customer_id, :string, null: false

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:customers, [:user_id])
    create unique_index(:customers, [:stripe_customer_id])

    create table(:orgs) do
      add :name, :string, null: false
      add :slug, :string, null: false

      add :payor_user_id, references(:users, on_delete: :nilify_all)

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:orgs, [:slug])
    create index(:orgs, [:payor_user_id])

    create table(:org_memberships) do
      add :org_id, references(:orgs, on_delete: :delete_all), null: false
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :role, :string, null: false, default: "member"

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:org_memberships, [:org_id, :user_id])
    create index(:org_memberships, [:user_id])

    create table(:brains) do
      add :org_id, references(:orgs, on_delete: :delete_all), null: false
      add :name, :string, null: false
      add :slug, :string, null: false

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:brains, [:org_id, :slug])

    create table(:brain_entitlements) do
      add :brain_id, references(:brains, on_delete: :delete_all), null: false
      add :stripe_subscription_id, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:brain_entitlements, [:brain_id])
    create unique_index(:brain_entitlements, [:stripe_subscription_id])

    create table(:machines) do
      add :brain_id, references(:brains, on_delete: :delete_all), null: false
      add :adapter, :string, null: false
      add :status, :string, null: false, default: "pending"
      add :last_healthy_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:machines, [:brain_id])
    create index(:machines, [:status])

    create table(:machine_fly_details) do
      add :machine_id, references(:machines, on_delete: :delete_all), null: false
      add :app_name, :string, null: false
      add :fly_machine_id, :string
      add :volume_id, :string
      add :fly_region, :string
      add :private_host, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:machine_fly_details, [:machine_id])

    create unique_index(:machine_fly_details, [:fly_machine_id],
             where: "fly_machine_id IS NOT NULL"
           )
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: replaced tenants schema with orgs/brains/customers/machines layout. " <>
          "Original `tenants` table held business + billing + compute state mashed together; " <>
          "rolling back would require splitting cached data we don't preserve."
  end
end
