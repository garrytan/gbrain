defmodule GBrain.Repo.Migrations.HarnessesTimelineBackfilledAt do
  use Ecto.Migration

  # Per-brain stamp set the first time `mix gbrain.timeline.backfill`
  # finishes for a given brain. The LV's last-resort lazy backfill
  # gates on this column being NULL — once stamped, never runs again.
  # Production deploys run the backfill task explicitly; the lazy
  # path is a self-healing fallback for brains the deploy missed.

  def up do
    alter table(:harnesses) do
      add :timeline_backfilled_at, :utc_datetime_usec
    end
  end

  def down do
    alter table(:harnesses) do
      remove :timeline_backfilled_at
    end
  end
end
