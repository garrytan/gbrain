defmodule GBrain.Repo.Migrations.UpdateObanToV14 do
  use Ecto.Migration

  # Oban 2.22 requires schema v14. The library's own migration helper
  # owns the DDL — we just bump the version.

  def up, do: Oban.Migrations.up(version: 14)
  def down, do: Oban.Migrations.down(version: 12)
end
