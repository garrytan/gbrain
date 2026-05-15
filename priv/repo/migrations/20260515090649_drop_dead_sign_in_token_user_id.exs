defmodule GBrain.Repo.Migrations.DropDeadSignInTokenUserId do
  use Ecto.Migration

  @moduledoc """
  `sign_in_tokens.user_id` was a forward-compat hook for a "link a
  second email to an existing user" intent that we never built. Every
  row has had `user_id = NULL` since the intent was wired, and the
  column has no consumers in code anymore — dropping it removes a
  permanent source of confusion.
  """

  def up do
    drop constraint(:sign_in_tokens, "sign_in_tokens_user_id_fkey")

    alter table(:sign_in_tokens) do
      remove :user_id
    end
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: dropped sign_in_tokens.user_id — column held only nulls in production " <>
          "use, restoring it is bookkeeping with no data to recover"
  end
end
