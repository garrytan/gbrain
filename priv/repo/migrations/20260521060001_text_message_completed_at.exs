defmodule GBrain.Repo.Migrations.TextMessageCompletedAt do
  use Ecto.Migration

  # Replace the free-floating `streaming :: boolean` flag with
  # `completed_at :: utc_datetime_usec`. The new column models the
  # monotonic transition "in-flight → done" and lets a sweeper find
  # rows stuck mid-stream (`completed_at IS NULL AND inserted_at <
  # NOW() - <ttl>`).
  #
  # Existing rows: every row in main today has `streaming = false` —
  # nothing has fired the streaming write path yet — so we backfill
  # completed_at = inserted_at uniformly.

  def up do
    alter table(:timeline_text_messages) do
      add :completed_at, :utc_datetime_usec
    end

    execute """
    UPDATE timeline_text_messages
    SET completed_at = inserted_at
    WHERE streaming = false
    """

    alter table(:timeline_text_messages) do
      remove :streaming
    end

    create index(:timeline_text_messages, [:completed_at],
             where: "completed_at IS NULL",
             name: :timeline_text_messages_in_flight_idx
           )
  end

  def down do
    drop index(:timeline_text_messages, [:completed_at],
           name: :timeline_text_messages_in_flight_idx
         )

    alter table(:timeline_text_messages) do
      add :streaming, :boolean, null: false, default: false
    end

    execute """
    UPDATE timeline_text_messages
    SET streaming = (completed_at IS NULL)
    """

    alter table(:timeline_text_messages) do
      remove :completed_at
    end
  end
end
