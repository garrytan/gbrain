defmodule GBrain.Repo.Migrations.CreateTimelineChangeSets do
  use Ecto.Migration

  # Body table for `event_type: :change_set` — a Garry's List edit the
  # brain proposed over MCP. The shell row lives in `timeline_events`;
  # this holds only the GL change-set id (the card fetches live status,
  # preview, and severity straight from GL — GL is the source of truth)
  # plus a cached summary so the timeline still reads when GL is down.
  #
  # `change_set_id` is unique: one card per GL change set, ever. The
  # detection hook relies on this to stay idempotent if the brain
  # mentions the same change set in more than one message.

  def up do
    create table(:timeline_change_sets) do
      add :change_set_id, :string, null: false
      add :summary, :text, null: true
      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:timeline_change_sets, [:change_set_id])
  end

  def down do
    drop table(:timeline_change_sets)
  end
end
