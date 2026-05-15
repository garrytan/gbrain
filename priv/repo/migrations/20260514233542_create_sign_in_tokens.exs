defmodule GBrain.Repo.Migrations.CreateSignInTokens do
  use Ecto.Migration

  def change do
    create table(:sign_in_tokens) do
      add :token_hash, :binary, null: false
      add :email, :string, null: false
      add :requesting_session_id, :string, null: false
      add :intent, :string, null: false
      add :user_id, references(:users, on_delete: :delete_all)
      add :ability, :string
      add :return_to, :string
      add :expires_at, :utc_datetime_usec, null: false
      add :consumed_at, :utc_datetime_usec
      add :requesting_ip, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:sign_in_tokens, [:token_hash])
    create index(:sign_in_tokens, [:email])
    create index(:sign_in_tokens, [:expires_at])
  end
end
