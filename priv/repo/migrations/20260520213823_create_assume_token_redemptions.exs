defmodule GBrain.Repo.Migrations.CreateAssumeTokenRedemptions do
  use Ecto.Migration

  # Single-use enforcement for `/dev/assume/:token/visit/*` tokens.
  # When an operator mints an assume-token, the payload includes a
  # random `jti`; on first claim we INSERT that jti here. Subsequent
  # claims with the same jti hit the unique constraint and fail.
  #
  # See `GBrain.Accounts.AssumeToken` and
  # `GBrainWeb.Dev.AssumeController`.

  def change do
    create table(:assume_token_redemptions, primary_key: false) do
      add :jti, :string, primary_key: true
      add :assumed_user_id, references(:users, on_delete: :nilify_all)
      add :redeemed_at, :utc_datetime_usec, null: false, default: fragment("now()")
    end
  end
end
