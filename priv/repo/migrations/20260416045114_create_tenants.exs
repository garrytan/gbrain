defmodule GBrain.Repo.Migrations.CreateTenants do
  use Ecto.Migration

  def change do
    create table(:tenants) do
      add :slug, :string, null: false
      add :status, :string, null: false, default: "pending"
      add :plan_id, :string
      add :region, :string

      add :machine_id, :string
      add :volume_id, :string
      add :host, :string
      add :port, :integer

      add :gbrain_ref, :string
      add :mcp_token_encrypted, :binary

      add :connected_channels, :map, default: %{}

      add :last_healthy_at, :utc_datetime_usec
      add :last_active_at, :utc_datetime_usec
      add :suspended_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:tenants, [:slug])
    create index(:tenants, [:status])
    create unique_index(:tenants, [:machine_id])
  end
end
