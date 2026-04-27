defmodule GBrain.Repo.Migrations.CreateUsers do
  use Ecto.Migration

  def change do
    execute "CREATE EXTENSION IF NOT EXISTS citext", "DROP EXTENSION IF EXISTS citext"

    create table(:users) do
      add :email, :citext, null: false
      add :name, :string
      add :picture, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:users, [:email])
  end
end
