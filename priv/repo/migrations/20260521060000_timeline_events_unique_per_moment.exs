defmodule GBrain.Repo.Migrations.TimelineEventsUniquePerMoment do
  use Ecto.Migration

  # Race-safe backfill + dual-write: enforce at most one timeline event
  # per (brain, thread, occurred_at, event_type). Two concurrent
  # backfill runs (or a dual-write + lazy-backfill collision on
  # simultaneous LV mounts) would otherwise both pass the Repo.exists?
  # check and insert duplicates.
  #
  # thread_id NULL is allowed because non-chat events can lack a thread;
  # Postgres treats NULL as distinct in unique indexes pre-15, which is
  # acceptable here — non-threaded events don't race against each other
  # in practice.

  def up do
    create unique_index(
             :timeline_events,
             [:harness_id, :thread_id, :occurred_at, :event_type],
             name: :timeline_events_unique_per_moment
           )
  end

  def down do
    drop index(:timeline_events, [:harness_id, :thread_id, :occurred_at, :event_type],
           name: :timeline_events_unique_per_moment
         )
  end
end
