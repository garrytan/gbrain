defmodule GBrain.Repo.Migrations.WidenUserNameAndPicture do
  use Ecto.Migration

  # Sentry-caught Postgrex 22001 on /auth/google/callback: a user
  # signed in with Google whose profile picture URL was longer than
  # 255 chars (Google's avatar URLs frequently are — they embed
  # sizing tokens like `=s96-c-rg-br100` plus opaque cache keys).
  # `:string` defaults to varchar(255) in Postgres; `:text` is
  # unbounded and has no perf or storage difference. Bump both name
  # and picture since either can exceed.
  def up do
    alter table(:users) do
      modify :name, :text, from: :string
      modify :picture, :text, from: :string
    end
  end

  # Once a deployed env has stored values longer than 255 chars,
  # `modify ... :string` would raise on the existing rows. Refusing
  # to silently truncate user data on rollback.
  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: users.name and users.picture may contain values longer than varchar(255); " <>
          "rolling back would either truncate or fail. Restore from backup or write a manual " <>
          "down with explicit truncation if a rollback is required."
  end
end
