defmodule GBrain.Repo.Migrations.DropSignInTokens do
  use Ecto.Migration

  @moduledoc """
  Email sign-in is now stateless — the link itself is a signed token
  (`Phoenix.Token`) and validation is signature + expiry + session-id
  binding. Nothing else writes to this table; dropping it removes the
  sweeper job, the schema module, and the only DB round-trip on the
  sign-in path.
  """

  def up do
    drop table(:sign_in_tokens)
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: sign_in_tokens dropped when sign-in switched to stateless " <>
          "Phoenix.Token. Rows held only in-flight tokens that expired in 15 min — " <>
          "recreating the table would yield an empty one anyway."
  end
end
