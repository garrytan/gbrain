defmodule GBrain.Repo.Migrations.DropOrgAndBrainSlugs do
  use Ecto.Migration

  @moduledoc """
  Drops the `slug` column from `orgs` and `brains`. URLs use the integer
  primary key (`/orgs/42`, `/orgs/42/brains/17`) — slugs were friction
  for user-created entities in a logged-in app. Catalog content
  (priv/abilities, priv/plans) keeps folder-name-as-id because those
  are file system paths.

  Reversible — re-adding nullable columns restores the schema even
  though the original derived slug values are unrecoverable. Code at
  the time this rolls back wouldn't expect slugs anyway.
  """

  def up do
    drop_if_exists index(:orgs, [:slug])
    alter table(:orgs), do: remove(:slug)

    drop_if_exists index(:brains, [:org_id, :slug])
    alter table(:brains), do: remove(:slug)
  end

  def down do
    alter table(:orgs), do: add(:slug, :string)
    create unique_index(:orgs, [:slug])

    alter table(:brains), do: add(:slug, :string)
    create unique_index(:brains, [:org_id, :slug])
  end
end
