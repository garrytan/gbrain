defmodule GStack.Repo.Migrations.AddSubToOauthIdentities do
  use Ecto.Migration

  # Switches the identity primary key from email (`uid`) to Google's stable
  # `sub` claim. Enables multi-Gmail linking on one user (e.g., overton.xyz
  # + garryslist.org), and makes Google email renames a no-op.
  #
  # SAFE: no prod users yet — we drop existing rows. If prod ever exists
  # before this ships, backfill via: for each row, token refresh → /userinfo → fill sub.
  def change do
    # Dev reset — no prod data. Remove when this ships if prod users exist.
    execute("DELETE FROM oauth_identities", "")

    alter table(:oauth_identities) do
      add :sub, :string, null: false
      modify :uid, :string, null: true, from: {:string, null: false}
    end

    drop unique_index(:oauth_identities, [:provider, :uid])
    create unique_index(:oauth_identities, [:provider, :sub])
  end
end
