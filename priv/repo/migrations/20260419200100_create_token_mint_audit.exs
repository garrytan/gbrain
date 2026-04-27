defmodule GBrain.Repo.Migrations.CreateTokenMintAudit do
  use Ecto.Migration

  def change do
    create table(:token_mint_audit) do
      add :tenant_id, references(:tenants, on_delete: :nilify_all), null: false
      add :account_email, :string, null: false
      add :scope, :string
      add :outcome, :string, null: false
      add :error_reason, :string
      add :caller_ip, :string

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:token_mint_audit, [:tenant_id, :inserted_at])
    create index(:token_mint_audit, [:inserted_at])
  end
end
