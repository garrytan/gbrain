defmodule GBrain.Repo.Migrations.OneIdentityPerProviderPerUser do
  use Ecto.Migration

  # Enforces "a user has at most one identity per provider type" — see
  # docs/identity-model.md. The (provider, sub) UNIQUE was already there
  # (a Google account belongs to exactly one user); this adds the dual
  # constraint that a user can't accumulate multiple Google identities
  # via the old link flow.
  #
  # Data-wise this should be a no-op today — every user has exactly one
  # identity in practice. If the migration fails because some user has
  # two Google identities, that's a data anomaly worth investigating
  # before continuing (don't auto-resolve by deleting).

  def change do
    create unique_index(:oauth_identities, [:user_id, :provider])
  end
end
