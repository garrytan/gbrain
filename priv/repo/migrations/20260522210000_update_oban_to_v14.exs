defmodule GBrain.Repo.Migrations.UpdateObanToV14 do
  use Ecto.Migration

  # Oban 2.22 requires schema v14. The library's own migration helper
  # owns the DDL — we just bump the version.
  #
  # Marked irreversible on purpose. Oban's v14 schema can't cleanly
  # partial-roll-back to v12 because the older AddOban migration's
  # `down(version: 1)` doesn't compose with selective rollbacks of
  # later versions — running them in sequence leaves the table at an
  # intermediate version that Oban refuses to boot against. If you
  # need to undo this, drop the DB and re-migrate up from a fresh
  # state.

  def up, do: Oban.Migration.up(version: 14)

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: Oban schema upgrade. Drop the DB and re-migrate up if you need to undo."
  end
end
