defmodule GBrain.Repo.Migrations.AddExternalClientEnabled do
  use Ecto.Migration

  def change do
    alter table(:memory_external_clients) do
      add :enabled, :boolean, null: false, default: true
    end
  end
end
