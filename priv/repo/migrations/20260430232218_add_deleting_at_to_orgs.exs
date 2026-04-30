defmodule GBrain.Repo.Migrations.AddDeletingAtToOrgs do
  use Ecto.Migration

  def change do
    alter table(:orgs) do
      add :deleting_at, :utc_datetime_usec
    end
  end
end
