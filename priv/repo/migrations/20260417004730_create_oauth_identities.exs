defmodule GBrain.Repo.Migrations.CreateOauthIdentities do
  use Ecto.Migration

  def change do
    create table(:oauth_identities) do
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :provider, :string, null: false
      add :uid, :string, null: false
      add :email, :string

      add :access_token, :binary
      add :refresh_token, :binary
      add :token_expires_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:oauth_identities, [:provider, :uid])
    create index(:oauth_identities, [:user_id])
  end
end
