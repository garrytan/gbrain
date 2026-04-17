defmodule GStack.Repo.Migrations.CreateSetupSessions do
  use Ecto.Migration

  def change do
    create table(:setup_sessions) do
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :ability_id, :string, null: false
      add :status, :string, null: false, default: "in_progress"

      timestamps(type: :utc_datetime_usec)
    end

    create index(:setup_sessions, [:user_id])

    # Link tenants to the user who paid for them.
    alter table(:tenants) do
      add :user_id, references(:users, on_delete: :nilify_all)
    end

    create index(:tenants, [:user_id])
  end
end
